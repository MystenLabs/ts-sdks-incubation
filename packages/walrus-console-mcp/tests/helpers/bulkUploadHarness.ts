import * as fs from "node:fs/promises";
import * as path from "node:path";
import { HttpClientError, HttpClientRequest } from "@effect/platform";
import { Effect, Layer, Redacted } from "effect";
import { type ConsoleConfig, ConsoleConfigTag } from "../../src/config";
import { ConsoleApiClient } from "../../src/console/ConsoleApiClient";
import { ConsoleStorageService, RosterChainDepsTag } from "../../src/console/ConsoleStorageService";
import { BULK_START_BUDGET_MS, type BulkDeps } from "../../src/console/bulkUpload";
import { ConsoleApiError } from "../../src/console/errors";
import type { RosterChainDeps } from "../../src/console/rosterVerification";
import { SealCryptoService } from "../../src/console/SealCryptoService";
import { BucketId, FileId, FolderId } from "../../src/console/types";
import { FIXTURE_OWNER, verifiedBucket } from "../verifiedBucket";

/**
 * Test harness: the real `ConsoleStorageService` over a stub Console,
 * and a Seal stub that passes bytes through.
 *
 * The stub applies Console's naming rules as they are on `main` today
 * (`files.repository.ts`, "release A"): a file name is unique across the whole
 * bucket and also against the subfolders of the folder it lands in, case
 * insensitively, with the next free ` (n)` on a clash. `fileNames: "folder"`
 * switches to the per-folder rule Console moves to in release B. A subfolder
 * name is unique among the files and subfolders of its parent.
 */

export const STUB_CONFIG: ConsoleConfig = {
  apiKey: Redacted.make("hbr_working_key_value"),
  servicePrivateKey: Redacted.make("suiprivkey1working"),
  adminKey: Redacted.make(""),
  adminServicePrivateKey: Redacted.make(""),
  baseUrl: "https://api.testnet.console.walrus.xyz",
  webAccountAddress: FIXTURE_OWNER,
  keyAdminAddress: "",
};

export const BUCKET = BucketId.make("bucket-1");
export const ROOT = "root-folder";

interface StubFolder {
  readonly id: string;
  readonly parent: string;
  readonly name: string;
}

type StubStatus =
  | { readonly state: "queued" | "active" | "completed" }
  | {
      readonly state: "failed";
      readonly error: {
        readonly code: string;
        readonly message: string;
        readonly retry_at?: string;
        readonly retry_after_seconds?: number;
      };
    };

export interface StubOptions {
  /** `null` models a bucket created before folders existed, until its first upload. */
  rootFolderId?: string | null;
  /** Console's file-name rule: bucket-wide today, per folder in release B. */
  fileNames?: "bucket" | "folder";
  /** Fail the upload of a file with this name, once per name. */
  failUpload?: Record<string, () => unknown>;
  /** Die (a defect, not a failure) on the upload of a file with this name, once per name. */
  dieUpload?: Record<string, unknown>;
  /** Bytes the space may hold; an upload past it is refused with quota_exceeded (422). */
  storageCap?: number;
  /** Fail every folder create after this many. */
  folderCapAfter?: number;
  /** Fail every folder create with this code. */
  folderCreateCode?: string;
  /** Fail every child-folder list with this error. */
  failList?: () => unknown;
  /** Die (a defect, not a failure) on the first child-folder list. */
  dieList?: unknown;
  /** Answer the first such request with a 429 carrying this Retry-After, in seconds. */
  rateLimitOnce?: { list?: number; create?: number; bucketRead?: number; relist?: number };
  /** Page size the child-folder list answers with. */
  pageSize?: number;
  /** Answer the bucket read with a 503 after this many reads. */
  failBucketReadAfter?: number;
  /** What the bucket read fails with past failBucketReadAfter; default a 503. */
  bucketReadFailure?: () => unknown;
  /** Another writer makes a subfolder of this name just before this create of it. */
  raceFolder?: string;
  /**
   * The status a file reads as; `nth` counts uploads from 1, `read` counts this
   * file's status reads from 1. Default: queued.
   */
  statusOf?: (nth: number, read: number) => StubStatus;
  /** Runs on every accepted upload, e.g. to move a test clock. */
  onUpload?: () => void;
  /** Runs on every folder list and create. */
  onFolderRequest?: () => void;
  /** Runs on every bucket read. */
  onBucketRead?: () => void;
}

const key = (name: string) => name.trim().normalize("NFC").toLowerCase();

export const DAILY_LIMIT_STATUS: StubStatus = {
  state: "failed",
  error: {
    code: "upload_daily_funding_limit",
    message: "Daily funding limit reached.",
    retry_at: "2099-01-01T00:00:00.000Z",
    retry_after_seconds: 3600,
  },
};

export const STORAGE_CAP_STATUS: StubStatus = {
  state: "failed",
  error: { code: "upload_cap_exceeded", message: "Storage cap reached." },
};

export const FUNDING_PAUSED_STATUS: StubStatus = {
  state: "failed",
  error: {
    code: "upload_funding_paused",
    message: "Upload funding is paused.",
    retry_at: "2099-01-02T00:00:00.000Z",
  },
};

/** What the platform HttpClient fails with when Console cannot be reached at all. */
export const transportError = () =>
  new HttpClientError.RequestError({
    request: HttpClientRequest.get(`${STUB_CONFIG.baseUrl}/api/v1/buckets/${BUCKET}`),
    reason: "Transport",
    cause: new Error("connect ECONNREFUSED"),
  });

const tooMany = (retryAfterSeconds: number) =>
  new ConsoleApiError({
    message: "Rate limit exceeded.",
    code: "TooManyRequestsError",
    status: 429,
    retryAfterSeconds,
  });

export function makeConsole(opts: StubOptions = {}) {
  let root: string | null = opts.rootFolderId === undefined ? ROOT : opts.rootFolderId;
  const folders: StubFolder[] = [];
  /** Stored file names per folder id. */
  const files = new Map<string, string[]>();
  const uploads: { name: string; folderId: string | undefined; stored: string }[] = [];
  /** Every upload request, refused ones included. */
  const attempts: string[] = [];
  const creates: { parent: string; name: string }[] = [];
  const statusReads: string[] = [];
  let lists = 0;
  let used = 0;
  let ids = 0;
  let bucketReads = 0;

  const namesIn = (folderId: string) => files.get(folderId) ?? [];
  const allFileNames = () => [...files.values()].flat();
  const subfolderTaken = (folderId: string, name: string) =>
    folders.some((f) => f.parent === folderId && key(f.name) === key(name));
  const fileTaken = (folderId: string, name: string) =>
    (opts.fileNames === "folder" ? namesIn(folderId) : allFileNames()).some(
      (n) => key(n) === key(name),
    ) || subfolderTaken(folderId, name);
  const suffixed = (folderId: string, name: string) => {
    if (!fileTaken(folderId, name)) return name;
    const dot = name.lastIndexOf(".");
    const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
    for (let n = 1; ; n++) {
      const candidate = `${stem} (${n})${ext}`;
      if (!fileTaken(folderId, candidate)) return candidate;
    }
  };
  const folderRecord = (f: StubFolder) => ({
    id: FolderId.make(f.id),
    bucket_id: BUCKET,
    parent_folder_id: FolderId.make(f.parent),
    name: f.name,
    is_root: false,
    depth: 1,
    status: "active",
    description: null,
    created_at: "",
    updated_at: "",
  });

  const api = {
    getBucketById: (id: string) => {
      bucketReads += 1;
      opts.onBucketRead?.();
      if (opts.rateLimitOnce?.bucketRead !== undefined) {
        const seconds = opts.rateLimitOnce.bucketRead;
        delete opts.rateLimitOnce.bucketRead;
        return Effect.fail(tooMany(seconds));
      }
      if (opts.failBucketReadAfter !== undefined && bucketReads > opts.failBucketReadAfter) {
        return Effect.fail(
          opts.bucketReadFailure?.() ?? new ConsoleApiError({ message: "HTTP 503", status: 503 }),
        );
      }
      return Effect.succeed({ ...verifiedBucket(STUB_CONFIG.baseUrl, id), root_folder_id: root });
    },
    uploadBucketFile: (
      _bucketId: string,
      bytes: Uint8Array,
      fileName: string,
      _metadata?: unknown,
      contentSize?: number,
      declaredType?: string,
      folderId?: string,
    ) => {
      attempts.push(fileName);
      if (opts.dieUpload !== undefined && Object.hasOwn(opts.dieUpload, fileName)) {
        const defect = opts.dieUpload[fileName];
        delete opts.dieUpload[fileName];
        return Effect.die(defect);
      }
      const failure = opts.failUpload?.[fileName];
      if (failure) {
        delete opts.failUpload![fileName];
        return Effect.fail(failure());
      }
      if (opts.storageCap !== undefined && used + bytes.length > opts.storageCap) {
        return Effect.fail(
          new ConsoleApiError({
            message: "Storage cap reached. Upgrade or delete files to continue.",
            code: "quota_exceeded",
            status: 422,
          }),
        );
      }
      used += bytes.length;
      if (root === null) root = ROOT;
      const target = folderId ?? root;
      const stored = suffixed(target, fileName);
      files.set(target, [...namesIn(target), stored]);
      uploads.push({ name: fileName, folderId, stored });
      ids += 1;
      opts.onUpload?.();
      return Effect.succeed({
        data: {
          id: FileId.make(`file-${ids}`),
          name: stored,
          original_name: fileName.trim().normalize("NFC"),
          declared_mime_type: declaredType ?? null,
          content_size: contentSize ?? null,
        },
      });
    },
    listChildFolders: (_bucketId: string, folderId: string, _limit?: number, cursor?: string) => {
      lists += 1;
      opts.onFolderRequest?.();
      if (opts.dieList !== undefined) {
        const defect = opts.dieList;
        delete opts.dieList;
        return Effect.die(defect);
      }
      if (opts.failList) return Effect.fail(opts.failList());
      const limited = lists > 1 ? opts.rateLimitOnce?.relist : opts.rateLimitOnce?.list;
      if (limited !== undefined) {
        if (lists > 1) delete opts.rateLimitOnce!.relist;
        else delete opts.rateLimitOnce!.list;
        return Effect.fail(tooMany(limited));
      }
      const all = folders.filter((f) => f.parent === folderId);
      const size = opts.pageSize ?? 100;
      const start = cursor ? Number(cursor) : 0;
      const page = all.slice(start, start + size).map(folderRecord);
      const next = start + size < all.length ? String(start + size) : null;
      return Effect.succeed({ folders: page, next_cursor: next });
    },
    createFolder: (_bucketId: string, body: { parentFolderId: string; name: string }) => {
      opts.onFolderRequest?.();
      if (opts.rateLimitOnce?.create !== undefined) {
        const seconds = opts.rateLimitOnce.create;
        delete opts.rateLimitOnce.create;
        return Effect.fail(tooMany(seconds));
      }
      if (opts.folderCreateCode) {
        return Effect.fail(
          new ConsoleApiError({ message: "refused", code: opts.folderCreateCode, status: 403 }),
        );
      }
      if (opts.folderCapAfter !== undefined && creates.length >= opts.folderCapAfter) {
        return Effect.fail(
          new ConsoleApiError({
            message: "Folder limit reached.",
            code: "folder_cap",
            status: 409,
          }),
        );
      }
      if (opts.raceFolder !== undefined && key(opts.raceFolder) === key(body.name)) {
        folders.push({ id: "raced-1", parent: body.parentFolderId, name: opts.raceFolder });
        delete opts.raceFolder;
      }
      if (
        namesIn(body.parentFolderId).some((n) => key(n) === key(body.name)) ||
        subfolderTaken(body.parentFolderId, body.name)
      ) {
        return Effect.fail(
          new ConsoleApiError({
            message: "A file or folder with this name already exists.",
            code: "folder_name_conflict",
            status: 409,
          }),
        );
      }
      creates.push({ parent: body.parentFolderId, name: body.name });
      const folder = {
        id: `folder-${creates.length}`,
        parent: body.parentFolderId,
        name: body.name,
      };
      folders.push(folder);
      return Effect.succeed(folderRecord(folder));
    },
    getFileUploadStatus: (_bucketId: string, fileId: string) => {
      statusReads.push(fileId);
      const nth = Number(fileId.replace("file-", ""));
      const read = statusReads.filter((id) => id === fileId).length;
      const status = opts.statusOf?.(nth, read) ?? { state: "queued" as const };
      return Effect.succeed({ data: status });
    },
  };

  const seal = { encrypt: (plaintext: Uint8Array) => Effect.succeed(plaintext) };
  const layer = ConsoleStorageService.DefaultWithoutDependencies.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        Layer.succeed(ConsoleApiClient, api as unknown as typeof ConsoleApiClient.Service),
        Layer.succeed(SealCryptoService, seal as unknown as typeof SealCryptoService.Service),
        Layer.succeed(ConsoleConfigTag, STUB_CONFIG),
        Layer.succeed(RosterChainDepsTag, {} as RosterChainDeps),
      ),
    ),
  );

  return {
    layer,
    uploads,
    attempts,
    creates,
    folders,
    statusReads,
    lists: () => lists,
    bucketReads: () => bucketReads,
    storedIn: (folderId: string) => namesIn(folderId),
    folderNamed: (parent: string, name: string) =>
      folders.find((f) => f.parent === parent && f.name === name),
    addFolder: (parent: string, name: string) => {
      creates.push({ parent, name });
      const folder = { id: `pre-${folders.length + 1}`, parent, name };
      folders.push(folder);
      return folder.id;
    },
    addFile: (folderId: string, name: string) => files.set(folderId, [...namesIn(folderId), name]),
  };
}

/** Writes `rel` under `dir`, creating parent directories. */
export async function writeIn(dir: string, rel: string, content = "x"): Promise<string> {
  const full = path.join(dir, rel);
  await fs.mkdir(path.dirname(full), { recursive: true });
  await fs.writeFile(full, content);
  return full;
}

/** Resolves inside `root` only, like the path sandbox's allowed folders. */
export const sandboxDeps = (root: string, over: Partial<BulkDeps> = {}): BulkDeps => ({
  resolvePath: (p) =>
    Effect.tryPromise({
      try: async () => {
        const real = await fs.realpath(path.resolve(root, p));
        if (!real.startsWith(root)) {
          throw new Error(`Source path ${p} is outside the allowed folders.`);
        }
        return real;
      },
      catch: (e) => (e instanceof Error ? e : new Error(String(e))),
    }),
  ...over,
});

/** A clock tests move by hand. */
export const testClock = () => {
  let t = 0;
  return { now: () => t, advance: (ms: number) => void (t += ms) };
};

/**
 * Spends the time budget on the nth upload (the first by default): every later
 * path in that call is set aside, and a `next` call made with the same clock
 * sends freely.
 */
export const budgetAfterUpload = (n = 1, onUpload?: (count: number) => void) => {
  const clock = testClock();
  let uploads = 0;
  const stub = makeConsole({
    onUpload: () => {
      uploads += 1;
      if (uploads === n) clock.advance(BULK_START_BUDGET_MS + 1);
      onUpload?.(uploads);
    },
  });
  return { clock, stub };
};

export const run = <A, E>(
  effect: Effect.Effect<A, E, ConsoleStorageService | ConsoleApiClient>,
  layer: Layer.Layer<ConsoleStorageService | ConsoleApiClient>,
) => Effect.runPromise(effect.pipe(Effect.provide(layer)));
