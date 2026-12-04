import * as fs from "node:fs/promises";
import * as path from "node:path";
import { HttpClientError } from "@effect/platform";
import { Duration, Effect } from "effect";
import { fileIdentity, isWithinRoots } from "../pathSandbox";
import { UNSAFE_DISPLAY_CHARS } from "../redaction";
import { checkSensitiveDownloadPath } from "../sensitiveFileNames";
import { ConsoleApiClient } from "./ConsoleApiClient";
import { ConsoleStorageService, type FileStatusWithGuidance } from "./ConsoleStorageService";
import {
  ConsoleApiError,
  ConsoleAuthError,
  LocalFsError,
  MirrorGrantMissingError,
  PayloadTooLargeError,
  SealCryptoError,
  UnsupportedFileTypeError,
  UploadBindingStoredUnreadableError,
  type UploadFailureCondition,
  UploadPolicyError,
  UploadsPausedError,
} from "./errors";
import { rootFolderIdOf } from "./folderOps";
import { folderNameProblem } from "./folderSchemas";
import { type BucketId, FileId, FolderId } from "./types";

/**
 * `upload_files` (a list of paths into one folder) and `upload_dir`
 * (a directory, optionally mirrored into subfolders), one tool call each.
 *
 * Every file still goes through `uploadFileToBucket`, so each keeps the single
 * upload's guards: the verified Seal policy, the size cap read from the open
 * descriptor, the daily-limit block, the transfer permit, the binding check on
 * the stored row. This module adds what a batch needs on top of that:
 *
 * - one row per file sent or refused;
 * - a stop on a refusal every later file would get too;
 * - a time budget, so the call returns inside a client's request timeout, with
 *   the calls that send what is left.
 *
 * Uploads run one at a time. The transfer permit already serialises the
 * payload phase, and a batch that stops on an account-wide refusal has to know
 * that refusal before it starts the next file.
 */

/** Paths one `upload_files` call takes. More is refused before any request. */
export const MAX_UPLOAD_FILES_PATHS = 100;
/**
 * Files one `upload_dir` call walks to; a larger tree is refused before any
 * request. One call starts a few dozen uploads inside its time budget, and the
 * rest come back in `next`, one path each, so this also bounds that list.
 */
export const MAX_DIR_FILES = 500;
/**
 * Subdirectories one recursive `upload_dir` call walks to; a larger tree is
 * refused before any request. A subtree not reached comes back in `next` as
 * one call, so this bounds those calls the way MAX_DIR_FILES bounds the paths,
 * empty directories included.
 */
export const MAX_DIR_FOLDERS = 500;
/** Directory entries one `upload_dir` call reads, hidden and skipped ones included. */
export const MAX_DIR_ENTRIES = 10_000;
/**
 * No upload, folder list or folder create starts after this long. MCP clients
 * commonly time a call out at 60 s (the TypeScript SDK's default), and an agent
 * that retries a call it saw time out uploads every accepted file twice. A
 * request already started still runs to its end, so this bounds when work
 * starts, not the call. The first operation of a call always starts, so every
 * call makes progress.
 */
export const BULK_START_BUDGET_MS = 45_000;
/**
 * Console learns of a daily cap or a funding pause only while it processes a
 * file, after the upload was accepted. So between uploads the batch reads the
 * status of a file it queued that has not settled (the newest and the oldest in
 * turn, see `probe`), at most this often, and stops when Console failed it for
 * either. 45 s of uploads cost at most 16 such reads.
 */
export const STATUS_PROBE_INTERVAL_MS = 3_000;

/**
 * Operating-system metadata a directory listing carries that is not the user's
 * content. Lowercase: matching ignores case. Node cannot see a Windows hidden
 * or system attribute, so names are what is matched.
 */
const SYSTEM_ENTRY_NAMES: ReadonlySet<string> = new Set([
  "desktop.ini",
  "thumbs.db",
  "ehthumbs.db",
  "$recycle.bin",
  "system volume information",
]);

export interface BulkRowError {
  readonly code: string;
  readonly message: string;
  /** What to do about it, for the upload-failure conditions. */
  readonly condition?: UploadFailureCondition;
  readonly retryAt?: string;
  /** The sentence get_file_status gives for the same failure. */
  readonly guidance?: string;
}

export interface BulkFileRow {
  /** As given to upload_files; relative to the directory for upload_dir. */
  readonly path: string;
  readonly state: "queued" | "failed" | "skipped";
  readonly fileId?: string;
  /** Only when Console stored it under another name: the stored one. */
  readonly name?: string;
  /** Only with `name`: the name asked for. */
  readonly renamedFrom?: string;
  readonly error?: BulkRowError;
}

export interface BulkFolderRow {
  /** Relative to the directory. */
  readonly path: string;
  readonly state: "created" | "existing" | "failed" | "skipped";
  readonly folderId?: string;
  /** Files below that were not uploaded because this subfolder was not made. */
  readonly filesNotUploaded?: number;
  readonly error?: BulkRowError;
}

export interface BulkSkippedEntry {
  readonly path: string;
  readonly reason:
    | "hidden"
    | "sensitive"
    | "system"
    | "not_recursive"
    | "symlinked_directory"
    | "not_a_regular_file"
    | "unreadable";
}

/** upload_files' `names`: a file stored under another name than its own. */
export interface BulkStoredName {
  /** Exactly as written in localPaths. */
  readonly localPath: string;
  readonly name: string;
}

/** A complete tool call that sends what this call did not. */
export type BulkNextCall =
  | {
      readonly tool: "upload_files";
      readonly arguments: {
        readonly bucketId: string;
        readonly localPaths: readonly string[];
        /** upload_dir's linked files, which keep the link's name. */
        readonly names?: readonly BulkStoredName[];
        readonly folderId?: string;
        readonly sealPolicyId?: string;
      };
    }
  | {
      readonly tool: "upload_dir";
      readonly arguments: {
        readonly bucketId: string;
        readonly localPath: string;
        readonly folderId?: string;
        /** As the call that handed it back had it. */
        readonly recursive: boolean;
        readonly asSubfolder: true;
        readonly sealPolicyId?: string;
      };
    };

export interface BulkUploadResult {
  readonly bucketId: string;
  /** The destination folder; null for the bucket's root. */
  readonly folderId: string | null;
  /** upload_dir: the directory, as resolved. Row paths are relative to it. */
  readonly localPath?: string;
  readonly summary: {
    readonly queued: number;
    readonly failed: number;
    readonly skipped: number;
    /** Files this call did not send; the calls in `next` send them. */
    readonly notSent: number;
  };
  /** Files this call sent or refused. Files it did not send are only in `next`. */
  readonly files: readonly BulkFileRow[];
  readonly folders?: readonly BulkFolderRow[];
  readonly skippedEntries?: readonly BulkSkippedEntry[];
  /** Why the batch stopped early. */
  readonly stopped?: BulkRowError;
  /** The calls that send every file this call did not, as given. */
  readonly next?: readonly BulkNextCall[];
  readonly note: string;
}

export interface BulkDeps {
  /**
   * Canonicalises a local path inside the folders this server may read, or
   * fails with the refusal. The tools pass the path sandbox's resolver.
   */
  readonly resolvePath: (localPath: string) => Effect.Effect<string, Error>;
  /**
   * The same resolver for a relative path set aside for `next`, which is only
   * compared with the files already seen, never read or sent, and for placing
   * the folder of each file sent. The tools answer every such call in a batch
   * from one roots/list. Defaults to `resolvePath`.
   */
  readonly resolveSetAside?: (localPath: string) => Effect.Effect<string, Error>;
  /** Milliseconds, for the time budget and the status reads. */
  readonly now?: () => number;
  /** Waits that many milliseconds; a rate limit's Retry-After uses it. */
  readonly sleep?: (ms: number) => Effect.Effect<void>;
}

// Refusals about the key, the bucket or Console itself: every later file in the
// batch would get the same answer, so the batch stops.
const BATCH_CODES = new Set([
  "bucket_not_finalized",
  "bucket_deleting",
  "bucket_gone",
  "bucket_policy_unresolvable",
  "feature_not_enabled",
]);

// A subfolder create refused for its own branch: the next sibling may succeed.
const BRANCH_FOLDER_CODES = new Set(["folder_name_conflict", "folder_depth_cap", "bad_request"]);
// Refused for every subfolder, but not for uploads into folders that exist.
const FOLDER_ONLY_CODES = new Set(["folder_cap", "feature_not_enabled"]);
// Of those, the refusals of a new subfolder only: one already there is still
// found by a list and still takes files. The gate refuses the list too.
const CREATE_ONLY_CODES = new Set(["folder_cap"]);

/**
 * Waits one request makes on Console's rate limit (a 429 with Retry-After), as
 * long as each wait ends inside the budget. More than this and the call stops
 * and hands the rest back.
 */
const MAX_RATE_LIMIT_WAITS = 3;

/** Console's code for a full space at accept (PlanLimitError, HTTP 422). */
const QUOTA_CODE = "quota_exceeded";
/** Console's code for this account's daily cap, on a failed status. */
const DAILY_LIMIT_CODE = "upload_daily_funding_limit";

// A Map, not an object literal: the key is Console's code, and a lookup for one like
// `constructor` would resolve through Object.prototype (see uploadFailure.ts).
const CONDITION_BY_CODE = new Map<string, UploadFailureCondition>([
  [QUOTA_CODE, "storage_cap"],
  [DAILY_LIMIT_CODE, "daily_limit"],
  ["rate_limited", "transient"],
]);

export interface Classified {
  /**
   * `file`: this file only. `quota`: files this size or larger. `batch`: every
   * later file.
   */
  readonly scope: "file" | "quota" | "batch";
  /** A batch stop that waiting can lift: Console busy, down, or not answering. */
  readonly transient?: boolean;
  /** No answer came back, so the file may have been stored all the same. */
  readonly unanswered?: boolean;
  readonly error: BulkRowError;
}

const withCondition = (code: string, message: string, retryAt?: string): BulkRowError => {
  const condition = CONDITION_BY_CODE.get(code);
  return {
    code,
    message,
    ...(condition !== undefined ? { condition } : {}),
    ...(retryAt !== undefined ? { retryAt } : {}),
  };
};

/** `seconds` after `now`, or undefined when that is not a time a Date can hold. */
const isoAfter = (now: number, seconds: number): string | undefined => {
  const at = new Date(now + seconds * 1000);
  return Number.isNaN(at.getTime()) ? undefined : at.toISOString();
};

/**
 * A defect (a bug, not a refusal), as a row error and a stop. It is logged in
 * full, stack included, the way `safeTool` logs a tool that fails: the batch
 * now returns instead of failing, so that log would otherwise never be written.
 */
const internalError = (defect: unknown): BulkRowError => {
  console.error("[console-mcp ERROR] A bulk upload stopped at an unexpected error:");
  console.error(defect);
  return {
    code: "internal_error",
    message:
      "This MCP server hit an unexpected error: " +
      (defect instanceof Error ? defect.message : String(defect)) +
      ".",
  };
};

/**
 * What a failed upload means for the rest of the batch. `now` (milliseconds)
 * turns a 429's Retry-After into `retryAt`.
 */
export function classifyUploadFailure(error: unknown, now: number = Date.now()): Classified {
  if (error instanceof UploadsPausedError) {
    // The block upload_file applies once get_file_status has read a daily limit.
    return {
      scope: "batch",
      error: withCondition(DAILY_LIMIT_CODE, error.message, error.retryAt),
    };
  }
  if (error instanceof ConsoleAuthError) {
    return { scope: "batch", error: { code: error.code, message: error.message } };
  }
  if (error instanceof UploadPolicyError) {
    return {
      scope: "batch",
      error: { code: `upload_policy_${error.reason}`, message: error.message },
    };
  }
  if (error instanceof MirrorGrantMissingError) {
    return {
      scope: "batch",
      transient: true,
      error: {
        code: "mirror_missing_grant",
        message:
          `This API key's grant on bucket ${error.bucketId} had not reached Console after ` +
          `${error.attempt} attempts.`,
      },
    };
  }
  if (error instanceof SealCryptoError) {
    // The key or the key servers, not this file.
    return { scope: "batch", error: { code: `seal_${error.step}`, message: error.message } };
  }
  if (error instanceof PayloadTooLargeError) {
    return { scope: "file", error: { code: "payload_too_large", message: error.message } };
  }
  if (error instanceof UnsupportedFileTypeError) {
    return { scope: "file", error: { code: "unsupported_file_type", message: error.message } };
  }
  if (error instanceof LocalFsError) {
    return { scope: "file", error: { code: "local_file", message: error.message } };
  }
  if (error instanceof ConsoleApiError) {
    const status = error.status;
    // Console's limiters answer 429 under several codes (rate_limited,
    // TooManyRequestsError, none at all); to the agent they are one rate limit.
    const code =
      status === 429
        ? "rate_limited"
        : (error.code ?? (status !== undefined ? `http_${status}` : "upload_failed"));
    const rowError = withCondition(code, error.message);
    // Console compares the space's use plus this upload with the cap, so a
    // smaller file may still fit.
    if (code === QUOTA_CODE) return { scope: "quota", error: rowError };
    if (error.noAnswer === true) {
      // The upload's transport failure or the accept timeout: nothing says the
      // file was not stored.
      return { scope: "batch", transient: true, unanswered: true, error: rowError };
    }
    if (status === 202) {
      // Accepted, but the answer named no file: it is probably stored. Console
      // did answer, so the batch goes on.
      return { scope: "file", error: { code: "upload_unconfirmed", message: error.message } };
    }
    if (status === undefined) {
      // Refused here without Console storing anything: an id the path builder
      // refuses, or a redirect off Console. Every later file meets it too.
      return { scope: "batch", error: rowError };
    }
    if (
      status === 429 ||
      status >= 500 ||
      code === "rate_limited" ||
      code === "mirror_missing_grant"
    ) {
      const seconds = error.retryAfterSeconds;
      const retryAt = status === 429 && seconds !== undefined ? isoAfter(now, seconds) : undefined;
      return {
        scope: "batch",
        transient: true,
        error: retryAt !== undefined ? { ...rowError, retryAt } : rowError,
      };
    }
    if (BATCH_CODES.has(code) || status === 401 || status === 403 || status === 404) {
      return { scope: "batch", error: rowError };
    }
    return { scope: "file", error: rowError };
  }
  if (error instanceof UploadBindingStoredUnreadableError) {
    // Stored, but unreadable to binding clients; the row keeps its fileId.
    return { scope: "file", error: { code: "stored_unreadable", message: error.message } };
  }
  if (HttpClientError.isHttpClientError(error) && error.reason === "Transport") {
    // Console could not be reached: down, or the network is. Every later file
    // and folder request would fail the same way. The upload itself goes through
    // fetch and comes back as a ConsoleApiError above, so this is a read (the
    // bucket, a folder list) or a folder create, and no file was stored by it.
    return {
      scope: "batch",
      transient: true,
      error: { code: "console_unreachable", message: error.message },
    };
  }
  return {
    scope: "file",
    error: {
      code: "upload_failed",
      message: error instanceof Error ? error.message : String(error),
    },
  };
}

interface Stop extends BulkRowError {
  readonly transient: boolean;
}

/** State one call carries from file to file. */
interface Batch {
  readonly bucketId: BucketId;
  readonly sealPolicyId: string | undefined;
  readonly deps: BulkDeps;
  readonly now: () => number;
  readonly start: number;
  /** Uploads and folder requests begun. */
  work: number;
  stopped: Stop | undefined;
  /** The smallest size Console refused as over the space's cap. */
  quotaCeiling: number | undefined;
  /**
   * The smallest size Console failed for needing more funding than the
   * account's whole daily limit (a daily limit with no resume time).
   */
  fundingCeiling: number | undefined;
  /**
   * Keys of each file sent, refused or set aside in this call (its real path, its
   * file identity and its absolute path as written), to the row path of the first
   * file that had them.
   */
  readonly seen: Map<string, string>;
  /** Directories the sandbox placed inside the allowed folders in this call. */
  readonly insideDirs: Set<string>;
  /** Folders of sent files already given to the sandbox to place, placed or not. */
  readonly placedDirs: Set<string>;
  /**
   * The folders, as written, of absolute paths sent in this call, to the real path
   * each had then and the links met resolving it; null when it could not be read. A
   * path set aside below one is moved to that real path before it is judged, so a
   * linked prefix (macOS /tmp) is not followed again, but only while those links
   * still point where they did. Only a real folder in `insideDirs` makes it inside.
   */
  readonly writtenDirs: Map<string, WrittenDir | null>;
  readonly rows: BulkFileRow[];
  /** Files queued in this call, newest last, for the status reads. */
  readonly queued: { fileId: string; row: number; size: number; settled: boolean }[];
  lastProbe: number | undefined;
  /** Status reads made; even ones read the newest unsettled file, odd ones the oldest. */
  probes: number;
  /**
   * Not sent, by destination folder (undefined: the bucket's root); `name`
   * when `next` must store the file under a name other than its own.
   */
  readonly pendingFiles: Map<string | undefined, { localPath: string; name?: string }[]>;
  /** Not reached: directories to mirror under a folder (undefined: the bucket's root). */
  readonly pendingDirs: { localPath: string; folderId: string | undefined; recursive: boolean }[];
  /** Files below `pendingDirs`. */
  pendingDirFiles: number;
}

/** One file a call sends. */
interface Outgoing {
  readonly localPath: string;
  /** The row's path. */
  readonly shownAs: string;
  /** The name to store it under; undefined for its own (for a link, the target's). */
  readonly storeAs: string | undefined;
  /** Set when `next` must pass `storeAs` on: its own name would give another. */
  readonly keepName: boolean;
  /**
   * upload_dir's directory: the walk's name rules apply again to the file as
   * resolved for sending, below it.
   */
  readonly walkRoot?: string;
}

const newBatch = (bucketId: BucketId, sealPolicyId: string | undefined, deps: BulkDeps): Batch => {
  const now = deps.now ?? Date.now;
  return {
    bucketId,
    sealPolicyId,
    deps,
    now,
    start: now(),
    work: 0,
    stopped: undefined,
    quotaCeiling: undefined,
    fundingCeiling: undefined,
    seen: new Map(),
    insideDirs: new Set(),
    placedDirs: new Set(),
    writtenDirs: new Map(),
    rows: [],
    queued: [],
    lastProbe: undefined,
    probes: 0,
    pendingFiles: new Map(),
    pendingDirs: [],
    pendingDirFiles: 0,
  };
};

/** A link met while resolving a path: where it is, and the target it holds. */
interface LinkHop {
  readonly at: string;
  readonly to: string;
}

/** A folder name a file was sent through: its real path then, and the links met resolving it. */
interface WrittenDir {
  readonly real: string;
  readonly links: readonly LinkHop[];
}

/** As the operating system's loop limit for links in one path. */
const MAX_LINK_HOPS = 40;

/** Windows reads both slashes as separators; elsewhere a backslash is part of a name. */
const PATH_SEPARATORS = path.sep === "\\" ? /[\\/]/ : /\//;
const pathParts = (p: string) => p.split(PATH_SEPARATORS).filter((part) => part !== "");

/**
 * The links met resolving a path one part at a time, as realpath does, the
 * links inside a link's target included. With `expected`, a link is followed
 * only when it is the next one recorded, at the same place with the same
 * target, and the first difference gives undefined: nothing is read anywhere
 * the recorded resolution did not go. So a link re-pointed anywhere along the
 * way, even one reached only through another link's target, stops it there.
 */
const resolveLinks = (p: string, expected?: readonly LinkHop[]) =>
  Effect.tryPromise(async () => {
    const links: LinkHop[] = [];
    let at = path.parse(p).root;
    const rest = pathParts(p.slice(at.length));
    for (let part = rest.shift(); part !== undefined; part = rest.shift()) {
      if (part === ".") continue;
      if (part === "..") {
        at = path.dirname(at);
        continue;
      }
      const next = path.join(at, part);
      if (!(await fs.lstat(next)).isSymbolicLink()) {
        // A link was recorded here: the parts left belong to its target, so stop.
        if (expected?.[links.length]?.at === next) return undefined;
        at = next;
        continue;
      }
      const to = await fs.readlink(next);
      const want = expected?.[links.length];
      if (expected !== undefined && (want?.at !== next || want.to !== to)) return undefined;
      if (links.length === MAX_LINK_HOPS) return undefined;
      links.push({ at: next, to });
      if (path.isAbsolute(to)) at = path.parse(to).root;
      rest.unshift(...pathParts(path.isAbsolute(to) ? to.slice(at.length) : to));
    }
    if (expected !== undefined && links.length !== expected.length) return undefined;
    return links;
  }).pipe(Effect.orElseSucceed(() => undefined));

/**
 * The path below the longest folder name a file was sent through in this call,
 * moved to that folder's real path; otherwise the path itself. Undefined when a
 * link along that name now points elsewhere: the path is then not judged here.
 */
const throughWrittenDir = Effect.fn("bulkUpload.throughWrittenDir")(function* (
  b: Batch,
  absPath: string,
) {
  let best: { written: string; dir: WrittenDir } | undefined;
  for (const [written, dir] of b.writtenDirs) {
    if (dir === null || !isWithinRoots(absPath, [written])) continue;
    if (written.length > (best?.written.length ?? -1)) best = { written, dir };
  }
  if (best === undefined) return absPath;
  if ((yield* resolveLinks(best.written, best.dir.links)) === undefined) return undefined;
  return path.join(best.dir.real, path.relative(best.written, absPath));
});

/**
 * The real path of an absolute path, and whether it lies below a directory the
 * sandbox placed inside the allowed folders in this call. Undefined, without
 * reading it, when the path (moved through a folder name a file was sent
 * through) does not lie below one.
 */
const realPathInside = Effect.fn("bulkUpload.realPathInside")(function* (
  b: Batch,
  localPath: string,
) {
  const inside = (p: string) => isWithinRoots(p, [...b.insideDirs]);
  // `..` first, then links, as the sandbox resolves it: `link/../x` is the `x`
  // beside the link, which `next` would send, not the one beside its target.
  const absPath = yield* throughWrittenDir(b, path.resolve(localPath));
  if (absPath === undefined || !inside(absPath)) return undefined;
  const real = yield* Effect.either(Effect.tryPromise(() => fs.realpath(absPath)));
  return real._tag === "Right" ? { real: real.right, inside: inside(real.right) } : undefined;
});

const budgetSpent = (b: Batch) => b.work > 0 && b.now() - b.start > BULK_START_BUDGET_MS;

const pend = (b: Batch, file: Outgoing, folderId: string | undefined) => {
  const entry =
    file.keepName && file.storeAs !== undefined
      ? { localPath: file.localPath, name: file.storeAs }
      : { localPath: file.localPath };
  b.pendingFiles.set(folderId, [...(b.pendingFiles.get(folderId) ?? []), entry]);
};

/**
 * Reads the status of a queued file that has not settled, when one is due, and
 * stops the batch if Console failed it for a daily cap or a funding pause.
 * `getFileStatus` also records a daily cap, so upload_file refuses after it too.
 *
 * The reads alternate the newest unsettled file and the oldest. The newest
 * shows a cap that just closed when Console's processing keeps up with the
 * uploads; the oldest is the next to settle when it falls behind, which is when
 * a failure on an earlier file would otherwise never be read.
 */
const probe = Effect.fn("bulkUpload.probe")(function* (b: Batch) {
  const unsettled = b.queued.filter((q) => !q.settled);
  if (unsettled.length === 0) return;
  if (b.lastProbe !== undefined && b.now() - b.lastProbe < STATUS_PROBE_INTERVAL_MS) return;
  b.lastProbe = b.now();
  const target = b.probes % 2 === 0 ? unsettled[unsettled.length - 1]! : unsettled[0]!;
  b.probes += 1;
  const storage = yield* ConsoleStorageService;
  const read = yield* Effect.either(storage.getFileStatus(b.bucketId, FileId.make(target.fileId)));
  // A read that fails says nothing about the caps; the uploads go on.
  if (read._tag === "Left") return;
  const data: FileStatusWithGuidance["data"] = read.right.data;
  if (data.state === "queued" || data.state === "active") return;
  target.settled = true;
  if (data.state !== "failed") return;
  const { condition, guidance } =
    "condition" in data ? data : { condition: undefined, guidance: undefined };
  const failure: BulkRowError = {
    code: data.error?.code ?? "upload_failed",
    message: data.error?.message ?? "Console failed this file while processing it.",
    ...(condition !== undefined ? { condition } : {}),
    ...(typeof data.error?.retry_at === "string" ? { retryAt: data.error.retry_at } : {}),
    ...(guidance !== undefined ? { guidance } : {}),
  };
  const row = b.rows[target.row];
  if (row !== undefined) b.rows[target.row] = { ...row, state: "failed", error: failure };
  if (
    condition === "funding_paused" ||
    (condition === "daily_limit" && failure.retryAt !== undefined)
  ) {
    b.stopped = { ...failure, transient: false };
  } else if (condition === "daily_limit") {
    // No resume time: Console counted nothing against the cap, because this
    // file alone needs more than all of it (uploadFailure.ts). Funding grows
    // with size, so files as large go no better, and smaller ones may fit.
    b.fundingCeiling = Math.min(b.fundingCeiling ?? Infinity, target.size);
  } else if (condition === "storage_cap") {
    b.quotaCeiling = Math.min(b.quotaCeiling ?? Infinity, target.size);
  }
});

const defaultSleep = (ms: number) => Effect.sleep(Duration.millis(ms));

/** A 429's Retry-After, in seconds, or undefined for any other failure. */
const rateLimitSeconds = (error: unknown): number | undefined =>
  error instanceof ConsoleApiError && error.status === 429 ? error.retryAfterSeconds : undefined;

/**
 * Runs one request, waiting out Console's rate limit when it answers 429 with a
 * Retry-After that ends inside the budget. Console limits every request an API
 * key makes (100 a minute on the free plan) and uploads apart (60 a minute), so
 * a batch reaches both as a matter of course.
 */
const withRateLimitWaits = <A, E, R>(b: Batch, request: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    let outcome = yield* Effect.either(request);
    for (let waits = 0; outcome._tag === "Left" && waits < MAX_RATE_LIMIT_WAITS; waits++) {
      const seconds = rateLimitSeconds(outcome.left);
      if (seconds === undefined) break;
      if (b.now() + seconds * 1000 - b.start > BULK_START_BUDGET_MS) break;
      yield* (b.deps.sleep ?? defaultSleep)(seconds * 1000);
      outcome = yield* Effect.either(request);
    }
    return outcome;
  });

/**
 * A file sent without an answer back: Console may have stored it, so it is not
 * handed back in `next`, and its row says how to find out.
 */
const unconfirmed = (cause: string): BulkRowError => ({
  code: "upload_unconfirmed",
  message:
    `No answer came back for this upload (${cause}), so Console may have stored it. Check ` +
    "list_files (or get_file_status) before sending it again: a second upload stores a second " +
    "copy under a ` (n)` name.",
});

/**
 * Sends one file, or leaves it for `next`, and records its row. A defect (a
 * bug here, not a refusal) stops the batch like a refusal would: the call
 * still returns the rows, and the fileIds, of the files already accepted.
 * The file it hit gets a failed row rather than a place in `next`: a defect
 * tied to that file would meet every `next` call there, and an agent sending
 * `next` as told would loop.
 */
const sendFile = (b: Batch, file: Outgoing, folderId: FolderId | undefined) => {
  const progress = { sent: false };
  return sendFileOnce(b, file, folderId, progress).pipe(
    Effect.catchAllDefect((defect) =>
      Effect.sync(() => {
        const error = internalError(defect);
        b.stopped = { ...error, transient: false };
        b.rows.push({
          path: file.shownAs,
          state: "failed",
          error: {
            ...error,
            message: progress.sent
              ? `${error.message} The upload may have been stored: check list_files before ` +
                "sending this file again."
              : `${error.message} The file was not sent.`,
          },
        });
      }),
    ),
  );
};

const sendFileOnce = Effect.fn("bulkUpload.sendFile")(function* (
  b: Batch,
  file: Outgoing,
  folderId: FolderId | undefined,
  progress: { sent: boolean },
) {
  const { localPath, shownAs, storeAs } = file;
  // An absolute path as written, a key beside its real path: a later path written
  // the same way through a linked prefix is then the same file without reading it.
  // A relative one has none: the sandbox resolves it against the allowed folders as
  // they are at that moment (and `~/` against home), so the same text can name
  // another file later in the call.
  const writtenKey = path.isAbsolute(localPath) ? path.resolve(localPath) : undefined;
  const withWritten = (keys: readonly string[]) =>
    writtenKey === undefined ? keys : [...keys, writtenKey];
  const sending = b.stopped === undefined && !budgetSpent(b);
  if (sending && b.work > 0) yield* probe(b);
  /**
   * Skips the file when a key is taken, and returns the row path that took it;
   * otherwise takes them all for it.
   */
  const duplicateOf = (keys: readonly string[]) => {
    const first = keys.map((key) => b.seen.get(key)).find((p) => p !== undefined);
    if (first === undefined) {
      for (const key of keys) b.seen.set(key, shownAs);
      return undefined;
    }
    // Every other spelling of it now names the first too.
    for (const key of keys) if (!b.seen.has(key)) b.seen.set(key, first);
    // The first may have failed, or be set aside for `next`: its row or `next`
    // says what became of it.
    b.rows.push({
      path: shownAs,
      state: "skipped",
      error: {
        code: "duplicate_path",
        message: `The same file as ${first}, earlier in this call; not sent again.`,
      },
    });
    return first;
  };
  /**
   * Refuses on its row a walked file that now resolves under a name the walk
   * leaves out: neither its upload nor `next`, which only the sandbox checks,
   * may carry it.
   */
  const leftOut = (real: string) => {
    const reason = file.walkRoot !== undefined ? excludedTarget(file.walkRoot, real) : undefined;
    if (reason === undefined) return false;
    b.rows.push({ path: shownAs, state: "failed", error: leftOutError(real, reason) });
    return true;
  };
  if (!sending || b.stopped !== undefined) {
    if (writtenKey !== undefined && b.seen.has(writtenKey)) {
      duplicateOf([writtenKey]);
      return;
    }
    // A file this call already sent, refused or set aside is not set aside
    // again, so sending `next` does not store it twice. One that cannot be
    // resolved or read here goes to `next` as before, which refuses it there.
    // An absolute path skips the sandbox and its roots/list request, and is
    // resolved only below a directory the sandbox already placed inside the
    // allowed folders; any other goes to `next` unjudged. Resolved, a walked
    // file is judged by the walk's rules wherever it leads, but read only when
    // its real path stays below such a directory. A relative one resolves
    // against the allowed folders, so only the sandbox can resolve it.
    const resolved = path.isAbsolute(localPath)
      ? yield* realPathInside(b, localPath)
      : yield* (b.deps.resolveSetAside ?? b.deps.resolvePath)(localPath).pipe(
          Effect.map((real) => ({ real, inside: true })),
          Effect.orElseSucceed(() => undefined),
        );
    if (resolved !== undefined) {
      const { real, inside } = resolved;
      if (leftOut(real)) return;
      if (inside) {
        const stat = yield* Effect.either(Effect.tryPromise(() => fs.stat(real, { bigint: true })));
        const identity = stat._tag === "Right" ? fileIdentity(stat.right) : undefined;
        const keys = identity === undefined ? [real] : [real, identity];
        if (duplicateOf(withWritten(keys)) !== undefined) return;
      }
    }
    return pend(b, file, folderId);
  }
  b.work += 1;
  const fail = (error: BulkRowError) => {
    b.rows.push({ path: shownAs, state: "failed", error });
  };

  const resolved = yield* Effect.either(b.deps.resolvePath(localPath));
  if (resolved._tag === "Left") {
    return fail({ code: "local_path", message: resolved.left.message });
  }
  if (leftOut(resolved.right)) return;
  if (duplicateOf(withWritten([resolved.right])) !== undefined) return;
  // The sandbox resolves a path whose file does not exist yet (it serves the
  // download side too), so ask the filesystem before the upload spends a
  // request on the bucket's policy. The read itself still checks again.
  const stat = yield* Effect.either(
    Effect.tryPromise(() => fs.stat(resolved.right, { bigint: true })),
  );
  if (stat._tag === "Left") {
    return fail({ code: "local_path", message: `No file at ${resolved.right}. Not uploaded.` });
  }
  if (!stat.right.isFile()) {
    return fail({
      code: "local_path",
      message: `${resolved.right} is not a file. Not uploaded; use upload_dir for a directory.`,
    });
  }
  // Only once it is a file: a file lies strictly below an allowed folder, but the
  // sandbox also resolves an allowed folder itself, whose parent is outside. An
  // allowed folder swapped for a file after it was resolved passes that test, so
  // the folder is placed inside only when the sandbox resolves it there too. A real
  // folder below one already inside is inside; the parent of an allowed folder never is.
  const realDir = path.dirname(resolved.right);
  if (!isWithinRoots(realDir, [...b.insideDirs]) && !b.placedDirs.has(realDir)) {
    b.placedDirs.add(realDir);
    const placed = yield* Effect.either((b.deps.resolveSetAside ?? b.deps.resolvePath)(realDir));
    if (placed._tag === "Right") b.insideDirs.add(placed.right);
  }
  // Its folder as written, resolved once per folder, so a later path written the
  // same way (a linked prefix, as macOS /tmp is /private/tmp) is judged at the real
  // folder. For a file that is a link in from another folder, the folder as written
  // resolves elsewhere: that real path counts only if a file was sent from it.
  const writtenDir = writtenKey === undefined ? undefined : path.dirname(writtenKey);
  if (writtenDir !== undefined && writtenDir !== realDir && !b.writtenDirs.has(writtenDir)) {
    const links = yield* resolveLinks(writtenDir);
    const real = yield* Effect.either(Effect.tryPromise(() => fs.realpath(writtenDir)));
    b.writtenDirs.set(
      writtenDir,
      real._tag === "Right" && links !== undefined ? { real: real.right, links } : null,
    );
  }
  const identity = fileIdentity(stat.right);
  const owner = identity === undefined ? undefined : duplicateOf([identity]);
  if (owner !== undefined) {
    // This path's keys, just taken for this skipped row, name the copy that was sent.
    for (const key of withWritten([resolved.right])) b.seen.set(key, owner);
    return;
  }
  const size = Number(stat.right.size);
  if (b.quotaCeiling !== undefined && size >= b.quotaCeiling) {
    return fail(
      withCondition(
        QUOTA_CODE,
        `Not sent: the space is full for a file of ${b.quotaCeiling} bytes, and this one ` +
          `(${size} bytes) is not smaller.`,
      ),
    );
  }
  if (b.fundingCeiling !== undefined && size >= b.fundingCeiling) {
    return fail(
      withCondition(
        DAILY_LIMIT_CODE,
        `Not sent: a file of ${b.fundingCeiling} bytes needs more funding than this account's ` +
          `whole daily limit, and this one (${size} bytes) is not smaller.`,
      ),
    );
  }

  const storage = yield* ConsoleStorageService;
  progress.sent = true;
  const outcome = yield* withRateLimitWaits(
    b,
    storage.uploadFileToBucket(
      b.bucketId,
      b.sealPolicyId,
      resolved.right,
      storeAs,
      undefined,
      folderId,
    ),
  );
  if (outcome._tag === "Right") {
    const { fileId, name, renamedFrom } = outcome.right;
    b.queued.push({ fileId, row: b.rows.length, size, settled: false });
    b.rows.push({
      path: shownAs,
      state: "queued",
      fileId,
      ...(renamedFrom !== null && name !== null ? { name, renamedFrom } : {}),
    });
    return;
  }

  const classified = classifyUploadFailure(outcome.left, b.now());
  if (classified.scope === "quota") {
    b.quotaCeiling = Math.min(b.quotaCeiling ?? Infinity, size);
    return fail(classified.error);
  }
  if (classified.scope === "batch") {
    // With no answer at all the file may have been stored, so it gets a row
    // saying so instead of a place in `next`.
    if (classified.unanswered === true) {
      const error = unconfirmed(classified.error.message);
      b.stopped = { ...error, transient: true };
      return fail(error);
    }
    // Refused before anything was stored: this file goes with the rest.
    b.stopped = { ...classified.error, transient: classified.transient === true };
    return pend(b, file, folderId);
  }
  // Set when the file was stored even though the upload failed (a binding the
  // stored row does not carry): the agent needs the id to delete it.
  const storedId =
    typeof outcome.left === "object" && outcome.left !== null
      ? (outcome.left as { fileId?: unknown }).fileId
      : undefined;
  b.rows.push({
    path: shownAs,
    state: "failed",
    ...(typeof storedId === "string" ? { fileId: storedId } : {}),
    error: classified.error,
  });
});

const nextCalls = (b: Batch): BulkNextCall[] => {
  const policy = b.sealPolicyId ? { sealPolicyId: b.sealPolicyId } : {};
  const calls: BulkNextCall[] = [];
  for (const [folderId, files] of b.pendingFiles) {
    for (let i = 0; i < files.length; i += MAX_UPLOAD_FILES_PATHS) {
      const chunk = files.slice(i, i + MAX_UPLOAD_FILES_PATHS);
      const names = chunk.flatMap((f) =>
        f.name !== undefined ? [{ localPath: f.localPath, name: f.name }] : [],
      );
      calls.push({
        tool: "upload_files",
        arguments: {
          bucketId: b.bucketId,
          localPaths: chunk.map((f) => f.localPath),
          ...(names.length > 0 ? { names } : {}),
          ...(folderId !== undefined ? { folderId } : {}),
          ...policy,
        },
      });
    }
  }
  for (const dir of b.pendingDirs) {
    calls.push({
      tool: "upload_dir",
      arguments: {
        bucketId: b.bucketId,
        localPath: dir.localPath,
        ...(dir.folderId !== undefined ? { folderId: dir.folderId } : {}),
        recursive: dir.recursive,
        asSubfolder: true,
        ...policy,
      },
    });
  }
  return calls;
};

const ACCEPTED_NOTE =
  "Each `queued` row was accepted by Console and is still processing: poll get_file_status " +
  "with its fileId until it reports completed or failed. A queued file can still fail there, " +
  "for a daily limit or a funding pause that closed after it was accepted. Do not upload a " +
  "queued file again: a second upload stores a second copy under a ` (n)` name.";

const stopNote = (stop: Stop, hasNext: boolean): string => {
  const advise = (advice: string) => (hasNext ? ` ${advice}` : "");
  if (stop.code === "upload_unconfirmed") {
    return (
      "Console did not answer one upload, so that file may be stored: its row says so " +
      "(failed, upload_unconfirmed); check list_files for it before sending it again." +
      advise("`next` leaves it out. Wait a minute, then send `next` once.")
    );
  }
  if (stop.code === "internal_error" && !stop.transient) {
    return (
      "This MCP server hit an unexpected error and stopped the batch (internal_error; " +
      "`stopped.message` has it). Report it. The file or subfolder it hit is failed with " +
      "internal_error." +
      advise(
        "It is not in `next`, so sending `next` does not meet it again; `next` holds the rest.",
      )
    );
  }
  if (stop.condition === "daily_limit") {
    return stop.retryAt !== undefined
      ? `This account's daily funding limit is reached; uploads resume at ${stop.retryAt}.` +
          advise("Do not send `next` before then.")
      : "This account's daily funding limit is reached." +
          advise("Send `next` only after it resets.");
  }
  if (stop.condition === "funding_paused") {
    return (
      "Upload funding is paused service-wide, for every account" +
      (stop.retryAt !== undefined ? `, until ${stop.retryAt} or until an operator lifts it` : "") +
      "." +
      advise("Send `next` only after it lifts.")
    );
  }
  if (stop.transient && stop.retryAt !== undefined) {
    return (
      `Console asked to wait (${stop.code}) until ${stop.retryAt}.` +
      advise("Send `next` once then.")
    );
  }
  if (stop.transient) {
    return (
      `Console refused for now or did not answer (${stop.code}).` +
      advise(
        "After a busy or down answer (HTTP 5xx) to an upload, Console may have stored the " +
          "file it hit, which is in `next`: check list_files for it first. Wait a minute, then " +
          "send `next` once.",
      )
    );
  }
  return (
    `The batch stopped at a refusal every later file would get too (${stop.code}).` +
    advise("Fix that before sending `next`.")
  );
};

const finish = (
  b: Batch,
  extra: {
    readonly folderId: string | null;
    readonly localPath?: string;
    readonly folders?: readonly BulkFolderRow[];
    readonly skippedEntries?: readonly BulkSkippedEntry[];
  },
): BulkUploadResult => {
  const next = nextCalls(b);
  let notSent = b.pendingDirFiles;
  for (const files of b.pendingFiles.values()) notSent += files.length;
  const parts = [ACCEPTED_NOTE];
  if (b.quotaCeiling !== undefined) {
    parts.push(
      `The space is full for a file of ${b.quotaCeiling} bytes: files that size or larger ` +
        "were not sent (failed, quota_exceeded), and smaller ones were still tried. Free space " +
        "before sending those again.",
    );
  }
  if (b.fundingCeiling !== undefined) {
    parts.push(
      `A file of ${b.fundingCeiling} bytes needs more funding than this account's whole daily ` +
        "limit, so waiting does not help it: files that size or larger failed " +
        "(upload_daily_funding_limit) or were not sent, and smaller ones were still tried. Do " +
        "not retry those.",
    );
  }
  if (b.stopped !== undefined) {
    parts.push(stopNote(b.stopped, next.length > 0));
  } else if (next.length > 0) {
    parts.push(
      `No upload or folder request starts after ${BULK_START_BUDGET_MS / 1000} seconds, so ` +
        "the call returns soon after, normally inside a client's request timeout. Send the " +
        "calls in `next` as given: re-running this call would upload the queued files again.",
    );
  }
  const { transient: _transient, ...stopped } = b.stopped ?? { transient: false };
  return {
    bucketId: b.bucketId,
    folderId: extra.folderId,
    ...(extra.localPath !== undefined ? { localPath: extra.localPath } : {}),
    summary: {
      queued: b.rows.filter((r) => r.state === "queued").length,
      failed: b.rows.filter((r) => r.state === "failed").length,
      skipped: b.rows.filter((r) => r.state === "skipped").length,
      notSent,
    },
    files: b.rows,
    ...(extra.folders !== undefined && extra.folders.length > 0 ? { folders: extra.folders } : {}),
    ...(extra.skippedEntries !== undefined && extra.skippedEntries.length > 0
      ? { skippedEntries: extra.skippedEntries }
      : {}),
    ...(b.stopped !== undefined ? { stopped: stopped as BulkRowError } : {}),
    ...(next.length > 0 ? { next } : {}),
    note: parts.join(" "),
  };
};

/** `upload_files`: several local files into one folder (the bucket's root by default). */
export const uploadFilesInBulk = Effect.fn("bulkUpload.uploadFilesInBulk")(function* (
  input: {
    readonly bucketId: BucketId;
    readonly folderId?: FolderId | undefined;
    readonly sealPolicyId?: string | undefined;
    readonly localPaths: readonly string[];
    readonly names?: readonly BulkStoredName[] | undefined;
  },
  deps: BulkDeps,
) {
  if (input.localPaths.length === 0 || input.localPaths.length > MAX_UPLOAD_FILES_PATHS) {
    return yield* new LocalFsError({
      message:
        `upload_files takes 1 to ${MAX_UPLOAD_FILES_PATHS} paths; got ${input.localPaths.length}. ` +
        `Nothing was uploaded. Split the list into calls of at most ${MAX_UPLOAD_FILES_PATHS}.`,
      path: "",
      operation: "validate",
    });
  }
  const names = new Map<string, string>();
  for (const { localPath, name } of input.names ?? []) {
    const problem = !input.localPaths.includes(localPath)
      ? `${localPath} is not in localPaths`
      : names.has(localPath) && names.get(localPath) !== name
        ? `${localPath} is given two names`
        : undefined;
    if (problem !== undefined) {
      return yield* new LocalFsError({
        message:
          `names: ${problem}. Nothing was uploaded. Name each path once, exactly as written ` +
          "in localPaths.",
        path: localPath,
        operation: "validate",
      });
    }
    names.set(localPath, name);
  }
  const b = newBatch(input.bucketId, input.sealPolicyId, deps);
  for (const localPath of input.localPaths) {
    // Stored under the file's own name (for a link, the target's, as upload_file
    // does) unless `names` gives another.
    const storeAs = names.get(localPath);
    yield* sendFile(
      b,
      { localPath, shownAs: localPath, storeAs, keepName: storeAs !== undefined },
      input.folderId,
    );
  }
  return finish(b, { folderId: input.folderId ?? null });
});

interface WalkedFile {
  readonly localPath: string;
  /** The name it is stored under: the entry's own, for a link too. */
  readonly name: string;
  /** A link: its target's name may differ, so `next` passes `name` on. */
  readonly linked: boolean;
}

interface WalkedDir {
  readonly localPath: string;
  readonly name: string;
  readonly files: readonly WalkedFile[];
  readonly dirs: readonly WalkedDir[];
  /**
   * Set when Console would refuse the name; nothing below it is uploaded. Its
   * contents are still walked, so filesNotUploaded counts them.
   */
  readonly nameProblem?: string;
}

const UNSAFE_NAME_CHAR = new RegExp(UNSAFE_DISPLAY_CHARS, "u");

/**
 * Why a local directory's name is not mirrored as a Console folder: Console's
 * rules, and also no directional, control or invisible format character or line
 * separator (U+202E, U+0085, U+200B, U+2028, ...), which would let a folder name
 * read as something it is not.
 */
const mirrorNameProblem = (name: string): string | undefined =>
  folderNameProblem(name) ??
  (UNSAFE_NAME_CHAR.test(name)
    ? "Name contains a directional, control or invisible format character, or a line break."
    : undefined);

const compareNames = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

const tooLarge = (dir: string, what: string) =>
  new LocalFsError({
    message:
      `${dir} holds more than ${what}, over what one upload_dir call takes. Nothing was ` +
      "uploaded. Upload its subdirectories with separate calls, or name files with upload_files.",
    path: dir,
    operation: "validate",
  });

/** Why an entry is left out of a mirror, by its name alone. */
const excludedName = (name: string): BulkSkippedEntry["reason"] | undefined => {
  // Hidden entries (.env, .git, .ssh) and credential names (id_rsa, ...): the
  // set a download refuses to write. Mirroring a project must not carry its
  // secrets or its VCS store to the cloud unasked.
  const sensitive = checkSensitiveDownloadPath([name]);
  if (sensitive?.reason === "dotfile") return "hidden";
  if (sensitive?.reason === "sensitive_name") return "sensitive";
  if (SYSTEM_ENTRY_NAMES.has(name.toLowerCase())) return "system";
  return undefined;
};

/**
 * Why a link to a file is left out, by where it points: the rule for an entry
 * (`excludedName`), applied to each component of the target's path below the
 * walked directory (`..` skipped), so `notes.txt -> .env`, `k -> ../.ssh/config`
 * or a link into `$RECYCLE.BIN` do not carry what the mirror leaves out under
 * another name. The directories the walked one sits in are the user's choice,
 * and are not judged.
 */
const excludedTarget = (root: string, target: string): BulkSkippedEntry["reason"] | undefined => {
  for (const segment of path.relative(root, target).split(path.sep)) {
    if (segment === "" || segment === "." || segment === "..") continue;
    const reason = excludedName(segment);
    if (reason !== undefined) return reason;
  }
  return undefined;
};

/**
 * The row for a walked file or subdirectory that, swapped for a link after the
 * walk (to .git, say), now resolves under a name upload_dir leaves out.
 */
const leftOutError = (real: string, reason: BulkSkippedEntry["reason"]): BulkRowError => ({
  code: "local_path",
  message: `${real} lies under a name upload_dir leaves out (${reason}). Not uploaded.`,
});

/**
 * Reads the tree locally, before any request, so a refusal costs nothing.
 * `limited` as for `visit`, for the top directory.
 */
const walk = Effect.fn("bulkUpload.walk")(function* (
  root: string,
  recursive: boolean,
  limited: boolean,
) {
  const skipped: { localPath: string; reason: BulkSkippedEntry["reason"] }[] = [];
  const counts = { files: 0, entries: 0, dirs: 0 };

  /**
   * `limited`: count toward the file and subdirectory limits, which bound what
   * a call sends and hands back. Below a name Console refuses nothing is sent,
   * so that subtree is walked for filesNotUploaded under the entry limit only.
   */
  const visit = (
    dir: string,
    name: string,
    limited: boolean,
  ): Effect.Effect<WalkedDir, LocalFsError> =>
    Effect.gen(function* () {
      const entries = yield* Effect.tryPromise({
        try: () => fs.readdir(dir, { withFileTypes: true }),
        catch: (e) =>
          new LocalFsError({
            message: `Could not read directory ${dir}: ${e instanceof Error ? e.message : String(e)}`,
            path: dir,
            operation: "read",
          }),
      });
      entries.sort((a, b) => compareNames(a.name, b.name));
      const files: WalkedFile[] = [];
      const dirs: WalkedDir[] = [];
      for (const entry of entries) {
        counts.entries += 1;
        if (counts.entries > MAX_DIR_ENTRIES) {
          return yield* tooLarge(root, `${MAX_DIR_ENTRIES} entries`);
        }
        const full = path.join(dir, entry.name);
        const excluded = excludedName(entry.name);
        if (excluded !== undefined) {
          skipped.push({ localPath: full, reason: excluded });
          continue;
        }
        let isDir = entry.isDirectory();
        let isFile = entry.isFile();
        const linked = entry.isSymbolicLink();
        if (linked) {
          // A linked file goes through the same containment check as any other
          // path, and is stored under the link's own name. A linked directory
          // is not followed: it can leave the allowed folders or loop back.
          const target = yield* Effect.either(
            Effect.tryPromise(async () => {
              const real = await fs.realpath(full);
              return { real, stat: await fs.stat(real) };
            }),
          );
          isDir = target._tag === "Right" && target.right.stat.isDirectory();
          isFile = target._tag === "Right" && target.right.stat.isFile();
          if (isDir) {
            skipped.push({ localPath: full, reason: "symlinked_directory" });
            continue;
          }
          const leftOut =
            target._tag === "Right" && isFile ? excludedTarget(root, target.right.real) : undefined;
          if (leftOut !== undefined) {
            skipped.push({ localPath: full, reason: leftOut });
            continue;
          }
        }
        if (isFile) {
          if (limited) {
            counts.files += 1;
            if (counts.files > MAX_DIR_FILES) {
              return yield* tooLarge(root, `${MAX_DIR_FILES} files`);
            }
          }
          files.push({ localPath: full, name: entry.name, linked });
        } else if (isDir) {
          if (!recursive) {
            skipped.push({ localPath: full, reason: "not_recursive" });
            continue;
          }
          // Walked even under a name Console refuses, for filesNotUploaded.
          const problem = mirrorNameProblem(entry.name);
          const counted = limited && problem === undefined;
          if (counted) {
            counts.dirs += 1;
            if (counts.dirs > MAX_DIR_FOLDERS) {
              return yield* tooLarge(root, `${MAX_DIR_FOLDERS} subdirectories`);
            }
          }
          // A subdirectory that cannot be listed is left out on its own; the
          // size limits still refuse the whole call.
          const sub = yield* Effect.either(visit(full, entry.name, counted));
          if (sub._tag === "Left") {
            if (sub.left.operation === "validate") return yield* sub.left;
            if (problem === undefined) {
              skipped.push({ localPath: full, reason: "unreadable" });
              continue;
            }
            dirs.push({
              localPath: full,
              name: entry.name,
              files: [],
              dirs: [],
              nameProblem: problem,
            });
            continue;
          }
          dirs.push(problem === undefined ? sub.right : { ...sub.right, nameProblem: problem });
        } else {
          skipped.push({ localPath: full, reason: "not_a_regular_file" });
        }
      }
      // A file reached twice is sent once, under the first name sent: links go
      // after the directory's own files, so a file beside its link keeps its name.
      const ordered = [...files.filter((f) => !f.linked), ...files.filter((f) => f.linked)];
      return { localPath: dir, name, files: ordered, dirs };
    });

  const tree = yield* visit(root, path.basename(root), limited);
  return { tree, skipped };
});

const filesBelow = (node: WalkedDir): number =>
  node.files.length + node.dirs.reduce((n, d) => n + filesBelow(d), 0);

/** Files below that a call can send: none below a name Console refuses. */
const sendableBelow = (node: WalkedDir): number =>
  node.nameProblem !== undefined
    ? 0
    : node.files.length + node.dirs.reduce((n, d) => n + sendableBelow(d), 0);

const folderKey = (name: string) => name.trim().normalize("NFC").toLowerCase();

/** Every subfolder directly in `parent`, across pages. */
const childFolders = Effect.fn("bulkUpload.childFolders")(function* (
  bucketId: BucketId,
  parent: FolderId,
) {
  const api = yield* ConsoleApiClient;
  const all: { id: string; name: string }[] = [];
  let cursor: string | undefined;
  do {
    const page = yield* api.listChildFolders(bucketId, parent, 1000, cursor);
    all.push(...page.folders.map((f) => ({ id: f.id, name: f.name })));
    cursor = page.next_cursor ?? undefined;
  } while (cursor !== undefined);
  return all;
});

/**
 * `upload_dir`: a directory's files into a folder, and with `recursive` its
 * subdirectories as subfolders. With `asSubfolder`, the directory itself
 * becomes a subfolder of the folder first; that is how `next` hands back a
 * subtree this call did not reach.
 *
 * Depth first: a folder's own files, then each subfolder, made just before its
 * files go. So when the budget runs out or the batch stops, every file left
 * belongs to a folder that exists (an upload_files call in `next`) or lies below
 * a subdirectory not reached whose parent folder exists (an upload_dir call
 * with asSubfolder).
 */
export const uploadDirectory = Effect.fn("bulkUpload.uploadDirectory")(function* (
  input: {
    readonly bucketId: BucketId;
    readonly folderId?: FolderId | undefined;
    readonly sealPolicyId?: string | undefined;
    readonly localPath: string;
    readonly recursive: boolean;
    readonly asSubfolder?: boolean | undefined;
  },
  deps: BulkDeps,
) {
  const api = yield* ConsoleApiClient;

  const dir = yield* deps.resolvePath(input.localPath);
  const stat = yield* Effect.tryPromise({
    try: () => fs.stat(dir),
    catch: (e) =>
      new LocalFsError({
        message: `Could not read ${dir}: ${e instanceof Error ? e.message : String(e)}`,
        path: dir,
        operation: "stat",
      }),
  });
  if (!stat.isDirectory()) {
    return yield* new LocalFsError({
      message: `${dir} is not a directory. Nothing was uploaded. Use upload_file or upload_files for files.`,
      path: dir,
      operation: "validate",
    });
  }

  // With asSubfolder the directory is the one child of the destination, and a
  // name Console refuses leaves nothing to send: walked to count, as below one.
  const selfProblem =
    input.asSubfolder === true ? mirrorNameProblem(path.basename(dir)) : undefined;
  const walked = yield* walk(dir, input.recursive, selfProblem === undefined);
  const base = input.asSubfolder === true ? path.dirname(dir) : dir;
  const shown = (p: string) => path.relative(base, p).split(path.sep).join("/");
  let tree = walked.tree;
  if (input.asSubfolder === true) {
    const self: WalkedDir =
      selfProblem === undefined ? walked.tree : { ...walked.tree, nameProblem: selfProblem };
    tree = { localPath: base, name: "", files: [], dirs: [self] };
  }

  const b = newBatch(input.bucketId, input.sealPolicyId, deps);
  b.insideDirs.add(dir);
  const folders: BulkFolderRow[] = [];
  /** Folder-wide refusals: once one says no, no later create is tried. */
  let folderStop: BulkRowError | undefined;
  /** The bucket's root, once read; null when it has none yet. */
  let rootId: FolderId | null | undefined;
  const listed = new Map<string, { id: string; name: string }[]>();

  const notMade = (child: WalkedDir, state: "failed" | "skipped", error: BulkRowError) => {
    const count = filesBelow(child);
    folders.push({
      path: shown(child.localPath),
      state,
      ...(count > 0 ? { filesNotUploaded: count } : {}),
      error,
    });
  };

  /** Subdirectories not reached; each is judged again before it goes in `next`. */
  const leftForNext: { child: WalkedDir; folderId: FolderId | undefined }[] = [];
  const leaveForNext = (child: WalkedDir, folderId: FolderId | undefined) => {
    leftForNext.push({ child, folderId });
  };

  const stopWith = (classified: Classified) => {
    b.stopped = { ...classified.error, transient: classified.transient === true };
  };

  /** The folder a subfolder goes under, or undefined after recording why there is none. */
  const parentFolder = Effect.fn("bulkUpload.parentFolder")(function* (
    folderId: FolderId | undefined,
  ) {
    if (folderId !== undefined) return folderId;
    if (rootId === undefined) {
      b.work += 1;
      // Wrapped: files above may already be accepted, and a failure here must
      // not take their rows (and fileIds) down with it.
      const root = yield* withRateLimitWaits(b, rootFolderIdOf(input.bucketId));
      if (root._tag === "Left") {
        const classified = classifyUploadFailure(root.left, b.now());
        if (classified.scope === "batch") stopWith(classified);
        else folderStop = classified.error;
        return undefined;
      }
      rootId = root.right;
      if (rootId === null) {
        folderStop = {
          code: "root_folder_missing",
          message:
            `Bucket ${input.bucketId} has no root folder yet: it was created before subfolders ` +
            "existed and gets one with its first upload. Upload a file to it, then retry.",
        };
      }
    }
    return rootId ?? undefined;
  });

  const processDir = (
    node: WalkedDir,
    folderId: FolderId | undefined,
  ): Effect.Effect<void, never, ConsoleStorageService | ConsoleApiClient> =>
    Effect.gen(function* () {
      for (const file of node.files) {
        yield* sendFile(
          b,
          {
            localPath: file.localPath,
            shownAs: shown(file.localPath),
            storeAs: file.name,
            keepName: file.linked,
            walkRoot: dir,
          },
          folderId,
        );
      }
      for (const child of node.dirs) yield* processChild(child, folderId);
    });

  /**
   * The subfolder a local subdirectory maps to, found or made; or undefined
   * after recording why there is none (a row in `folders`, or the subtree left
   * for `next`).
   */
  const childFolder = Effect.fn("bulkUpload.childFolder")(function* (
    child: WalkedDir,
    parentId: FolderId | undefined,
  ) {
    if (child.nameProblem !== undefined) {
      notMade(child, "failed", {
        code: "invalid_folder_name",
        message: `${child.nameProblem} Not renamed; not uploaded.`,
      });
      return undefined;
    }
    // After the folder limit a subfolder already there still takes files, so
    // it is still looked up; after any other folder-wide refusal nothing is.
    if (folderStop !== undefined && !CREATE_ONLY_CODES.has(folderStop.code)) {
      notMade(child, "skipped", folderStop);
      return undefined;
    }
    if (b.stopped !== undefined || budgetSpent(b)) {
      leaveForNext(child, parentId);
      return undefined;
    }

    const parent = yield* parentFolder(parentId);
    if (parent === undefined) {
      if (b.stopped !== undefined) leaveForNext(child, parentId);
      else notMade(child, "skipped", folderStop!);
      return undefined;
    }

    // The child's files only ever go to the child's own folder: whatever
    // stops it from being made, they are not sent to the parent instead.
    const fail = (classified: Classified) => {
      const code = classified.error.code;
      if (classified.scope === "batch" && !FOLDER_ONLY_CODES.has(code)) {
        // The key, the bucket or Console itself: nothing else will go either,
        // and this subtree is handed back with the rest.
        stopWith(classified);
        leaveForNext(child, parentId);
        return undefined;
      }
      notMade(child, "failed", classified.error);
      // A conflict or the depth limit is about this branch only. The count
      // limit or the gate stops every later create, but files bound for
      // folders that exist still go.
      if (!BRANCH_FOLDER_CODES.has(code)) folderStop = classified.error;
      return undefined;
    };

    let siblings = listed.get(parent);
    if (siblings === undefined) {
      if (budgetSpent(b)) {
        leaveForNext(child, parentId);
        return undefined;
      }
      b.work += 1;
      const read = yield* withRateLimitWaits(b, childFolders(input.bucketId, parent));
      // Without the list a create could duplicate a subfolder that exists,
      // and the files must not go to the parent instead.
      if (read._tag === "Left") return fail(classifyUploadFailure(read.left, b.now()));
      siblings = read.right;
      listed.set(parent, siblings);
    }

    const existing = siblings.find((f) => folderKey(f.name) === folderKey(child.name));
    if (existing !== undefined) return { id: existing.id, state: "existing" as const };
    if (folderStop !== undefined) {
      notMade(child, "skipped", folderStop);
      return undefined;
    }
    if (budgetSpent(b)) {
      leaveForNext(child, parentId);
      return undefined;
    }
    b.work += 1;
    // Suspended, so each retry after a rate-limit wait sends the request again.
    const created = yield* withRateLimitWaits(
      b,
      Effect.suspend(() =>
        api.createFolder(input.bucketId, { parentFolderId: parent, name: child.name }),
      ),
    );
    if (created._tag === "Right") {
      siblings.push({ id: created.right.id, name: created.right.name });
      // Just made, so it has no subfolders yet; one raced in is caught by the conflict re-read.
      listed.set(created.right.id, []);
      return { id: created.right.id, state: "created" as const };
    }
    // A conflict is either a file holding the name or a subfolder made since
    // the list was read (another upload_dir, the web app). Read the list
    // again: a subfolder now there is the one to reuse.
    if (created.left instanceof ConsoleApiError && created.left.code === "folder_name_conflict") {
      b.work += 1;
      const reread = yield* withRateLimitWaits(b, childFolders(input.bucketId, parent));
      if (reread._tag === "Right") {
        listed.set(parent, reread.right);
        const raced = reread.right.find((f) => folderKey(f.name) === folderKey(child.name));
        if (raced !== undefined) return { id: raced.id, state: "existing" as const };
      }
    }
    return fail(classifyUploadFailure(created.left, b.now()));
  });

  const processChild = (
    child: WalkedDir,
    parentId: FolderId | undefined,
  ): Effect.Effect<void, never, ConsoleStorageService | ConsoleApiClient> =>
    Effect.gen(function* () {
      // A defect while finding or making the subfolder stops the batch, and
      // the subtree is reported, not handed back: handed back, it would meet
      // the same defect on every `next`. The rows already recorded are kept.
      const made = yield* childFolder(child, parentId).pipe(
        Effect.catchAllDefect((defect) =>
          Effect.sync(() => {
            const error = internalError(defect);
            stopWith({ scope: "batch", error });
            notMade(child, "failed", error);
            return undefined;
          }),
        ),
      );
      if (made === undefined) return;
      folders.push({ path: shown(child.localPath), state: made.state, folderId: made.id });
      yield* processDir(child, FolderId.make(made.id));
    });

  yield* processDir(tree, input.folderId);

  // A subdirectory swapped for a link after the walk (to .git, say) is refused
  // here: `next` is checked by the sandbox only, not by the walk's name rules.
  for (const { child, folderId } of leftForNext) {
    const real = yield* Effect.either(Effect.tryPromise(() => fs.realpath(child.localPath)));
    const reason = real._tag === "Right" ? excludedTarget(dir, real.right) : undefined;
    if (real._tag === "Right" && reason !== undefined) {
      notMade(child, "failed", leftOutError(real.right, reason));
      continue;
    }
    // Without recursive only the directory itself (asSubfolder) can be left,
    // and its call must not mirror the subdirectories this one skipped.
    b.pendingDirs.push({ localPath: child.localPath, folderId, recursive: input.recursive });
    // notSent counts what `next` sends: a refused name below is only reported.
    b.pendingDirFiles += sendableBelow(child);
  }

  return finish(b, {
    folderId: input.folderId ?? null,
    localPath: dir,
    folders,
    skippedEntries: walked.skipped.map((s) => ({ path: shown(s.localPath), reason: s.reason })),
  });
});
