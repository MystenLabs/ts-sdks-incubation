import {
  HttpBody,
  HttpClient,
  HttpClientError,
  HttpClientRequest,
  type HttpClientResponse,
} from "@effect/platform";
import { normalizeSuiAddress } from "@mysten/sui/utils";
import { Effect, Stream } from "effect";
import { z } from "zod";
import { isAllowedUgcRedirectUrl } from "../baseUrl";
import { ConsoleConfigTag, getRawAdminKey, getRawApiKey } from "../config";
import { redactString } from "../redaction";
import { fetchWithRedirectGuard, UnapprovedRedirectError } from "../safeFetch";
import { MAX_TRANSFER_BYTES_ENV, maxTransferBytes } from "../transferLimits";
import { resolveSuiNetwork } from "./packageConfig";
import { isRevokedKeyCode, revokedKeyMessage } from "./revokedKey";
import {
  ConsoleApiError,
  ConsoleAuthError,
  PayloadTooLargeError,
  UnsupportedFileTypeError,
} from "./errors";
import type {
  Bucket,
  BucketId,
  BucketMetadata,
  FileId,
  FileSummary,
  Folder,
  FolderId,
  SpaceId,
  SpaceListItem,
  StorageUsage,
} from "./types";
import type { RosterMember } from "./txValidation";
import { pathSegment } from "./pathSegment";

export const LIST_SPACES_ENDPOINT = "/api/v1/spaces";

// Defined in a leaf module so the CLI can read the pair without importing this
// one; re-exported here because this is where every lane already looks for it.
export { CLIENT_HEADER, CLIENT_HEADER_VALUE } from "../consoleClientHeader.js";
import {
  CLIENT_HEADER,
  CLIENT_HEADER_VALUE,
  runtimeClientHeaders,
} from "../consoleClientHeader.js";

/**
 * Wrap a `fetch` so it carries the attribution header.
 *
 * For the lanes this client does not own: the Seal SDK builds its own `fetch_key`
 * requests and its only header slot is spent on `Authorization`, so `SealClientOptions.fetch`
 * (seal 1.4.0) is the one way in. Exported as a function rather than repeated inline so
 * the header name and value have a single definition.
 */
export const fetchWithClientHeader =
  (base?: typeof fetch): typeof fetch =>
  (input, init) => {
    // `init.headers` replaces a `Request`'s own header list wholesale, so read the
    // request's headers when the caller passed one and sent no init of its own.
    // No caller does today — seal calls with a string URL — but the signature
    // admits it, and silently dropping a caller's `Authorization` is not a trap
    // worth leaving for the next one.
    const headers = new Headers(
      init?.headers ??
        (typeof input === "object" && "headers" in input ? input.headers : undefined),
    );
    headers.set(CLIENT_HEADER, CLIENT_HEADER_VALUE);
    // The `fetch_key` requests go through Console's `/api/*` auth, so they are runtime use
    // like any other authenticated call.
    for (const [name, value] of Object.entries(runtimeClientHeaders())) headers.set(name, value);
    // `globalThis.fetch` is read per call, not captured as a default parameter: the
    // wrapper is built once when the Seal client is constructed, and binding the
    // global there would ignore any later replacement and make the wiring
    // untestable without a real network call.
    return (base ?? globalThis.fetch)(input, { ...init, headers });
  };

// Console stores a file's mime_type from the multipart part's content-type (it does NOT
// sniff the ciphertext or read the extension server-side). The UI keys preview/rendering
// off that stored mime, so an octet-stream type makes images/PDFs un-previewable even
// though they decrypt fine. Derive the real type from the file name.
const EXT_MIME: Record<string, string> = {
  apng: "image/apng",
  avif: "image/avif",
  bmp: "image/bmp",
  gif: "image/gif",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  svg: "image/svg+xml",
  webp: "image/webp",
  pdf: "application/pdf",
  csv: "text/csv",
  htm: "text/html",
  html: "text/html",
  md: "text/markdown",
  mdx: "text/markdown",
  txt: "text/plain",
  json: "application/json",
  mp4: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
};

export function contentTypeFromName(fileName: string): string {
  const ext = fileName.slice(fileName.lastIndexOf(".") + 1).toLowerCase();
  return (Object.hasOwn(EXT_MIME, ext) ? EXT_MIME[ext] : undefined) ?? "application/octet-stream";
}

export interface CreateBucketReserveResponse {
  readonly bucket_id: BucketId;
  readonly bytes: string; // base64 sponsored tx
  readonly digest: string;
  /**
   * Wire name is `provisioning_state`. There is no `state` key and never was —
   * the DB column behind it is called `state`, which is where that name leaks in
   * from on the server side, and reading it here silently yielded `undefined`.
   */
  readonly provisioning_state: "pending_policy";
  // Echoes of the request's `expectedOwnerAddress` / the space's admin signer,
  // for disclosure only — the validator (txValidation.ts) is what actually
  // checks the signed PTB against the caller's pins; these are not consulted.
  readonly owner_address?: string;
  readonly admin_signer_address?: string | null;
}

/** Response of GET /api/v1/api-keys/space-signers — Task 7's roster-candidate source. */
export interface SpaceSignersResponse {
  readonly signers: readonly {
    readonly api_key_id: string;
    readonly service_signer_address: string;
    readonly scope: "read" | "readwrite";
  }[];
}

export interface FinalizeBucketResponse {
  readonly bucket_id: BucketId;
  readonly seal_policy_id: string | null;
  /** See `CreateBucketReserveResponse` — the wire name is `provisioning_state`. */
  readonly provisioning_state: "active";
}
export interface FileUploadResponse {
  readonly data: {
    readonly id: FileId;
    /**
     * The name the row was stored under: a name already taken in the folder
     * gets a ` (n)` suffix, so this can differ from the one sent.
     */
    readonly name?: string;
    /** Bound columns on the created row — compared after upload (COMG-1061). */
    readonly original_name?: string | null;
    readonly declared_mime_type?: string | null;
    readonly content_size?: number | null;
  };
}

export type FileStatusErrorBody = {
  readonly code: string;
  readonly message: string;
  /**
   * Console's response serializer snake_cases every /api/v1 body, so the wire
   * key is `http_status` even though the domain object builds `httpStatus`.
   * Verified against the real middleware, not the domain type.
   */
  readonly http_status?: number;
  /**
   * When the cap that refused the upload can reopen, present for
   * `upload_daily_funding_limit` and for `upload_funding_paused` when a cap
   * window (not the kill switch) closed it. `retry_after_seconds` is
   * recomputed by the Console on every read.
   */
  readonly retry_at?: string;
  readonly retry_after_seconds?: number;
};

/**
 * What Console can actually answer with, across every deployment this client
 * may be pointed at. Deliberately permissive: an unpatched Console pairs
 * `completed` with a mid-flight checkpoint, pairs `failed` with a stale one,
 * and bounds `progress` only by documentation.
 */
export interface FileStatusWire {
  readonly data: {
    readonly state: "queued" | "active" | "completed" | "failed";
    readonly progress?: number;
    readonly error?: FileStatusErrorBody;
  };
}

/**
 * What this client guarantees after reconciliation, stated as a union so the
 * invariant is checked by `tsc` rather than by one unit test: a completed
 * upload always carries a numeric progress, a failed one never carries any.
 */
export type FileStatusData =
  | { readonly state: "completed"; readonly progress: number }
  | { readonly state: "failed"; readonly error?: FileStatusErrorBody }
  | { readonly state: "queued" | "active"; readonly progress?: number };

export interface FileStatusResponse {
  readonly data: FileStatusData;
}

/**
 * Reconcile a file status' `progress` with its `state`. Always returns a new
 * object and never mutates the response it is given, for every state.
 *
 * Console's upload worker never reports a final 1, so an older deployment
 * answers a finished upload with `completed` plus a mid-flight checkpoint.
 * Kept even though Console now fixes this at the source: this tool still
 * talks to deployments that have not picked that fix up.
 *
 * Non-terminal progress is reconciled too. It is the one field an unpatched
 * Console can get wrong that the terminal branches do not cover, and the tool
 * description promises callers a 0..1 fraction: a value outside that range, or
 * one that is not a finite number at all, is dropped rather than forwarded.
 */
export function reconcileFileStatusProgress(res: FileStatusWire): FileStatusResponse {
  const data = res.data;
  if (data.state === "completed") {
    return { ...res, data: { ...data, state: "completed", progress: 1 } };
  }
  if (data.state === "failed") {
    const { progress: _dropped, ...rest } = data;
    return { ...res, data: { ...rest, state: "failed" } };
  }
  const { progress } = data;
  if (progress === undefined) return { ...res, data: { ...data, state: data.state } };
  if (typeof progress !== "number" || !Number.isFinite(progress) || progress < 0) {
    const { progress: _dropped, ...rest } = data;
    return { ...res, data: { ...rest, state: data.state } };
  }
  return { ...res, data: { ...data, state: data.state, progress: Math.min(1, progress) } };
}

export interface FileListResponse {
  readonly data: readonly FileSummary[];
  readonly pagination: {
    readonly limit: number;
    readonly has_more: boolean;
    readonly next_cursor: string | null;
  };
}

/** Console wraps single-resource GETs as `{ data: <resource> }`. */
interface DataEnvelope<T> {
  readonly data: T;
}

// === Key-Admin mint flow (generate_api_key) ===

export type ApiKeyPermission = "read_only" | "read_write";

const privateBucketGrantSchema = z.object({
  bucket_id: z.string(),
  group_id: z.string(), // 0x… Sui object id of the bucket's access group
});
export type PrivateBucketGrant = z.infer<typeof privateBucketGrantSchema>;

/** Raw string Console echoed for `permissions`, when it isn't a usable one. */
const UNREPORTED_PERMISSION = "(not reported by Console)";

/**
 * Response of POST /api/v1/api-keys (mint child under key_admin scope).
 *
 * Narrow on purpose, but not uniformly strict — two tiers, split by what a
 * failure to parse actually costs:
 *
 *  - `id`, `key`, `space_id` are load-bearing and stay REQUIRED, non-empty
 *    strings (`.min(1)`, not just `z.string()`). Without `key` there are no
 *    secrets to persist at all; without `id`/`space_id` there is nothing to
 *    build a credential file path from, or to name in a recovery message. An
 *    EMPTY string passes `z.string()` but is exactly as unusable as a missing
 *    field — `{"id": "", "space_id": "", "key": "hbr_…"}` would otherwise
 *    parse successfully, persist to `minted-keys/<sha256 of "">.json`, and
 *    render `incomplete()`'s recovery as "The key  already exists in space "
 *    (naming nothing); a SECOND such response would then hit the `exclusive`
 *    EEXIST at that same fixed empty-string path and be misreported as a
 *    duplicate keyId, even though that second key's secrets are genuinely
 *    gone. A response missing (or emptying) any of these genuinely cannot be
 *    used, so `KeyAdminService.generateApiKey` treats a parse failure here as
 *    a `stage: "mint"` outcome (no credential, recovery via the pre-mint
 *    marker) — never a crash, and never silently trusted with `as`.
 *  - `permissions`, `status`, `private_buckets` are pass-through or seed a poll
 *    loop; loosened so that `id`/`key`/`space_id` are genuinely the ONLY
 *    fields that can fail this parse — a Console-side widening of any of the
 *    three below (a third permission tier, a new status string, an extra
 *    field on a bucket-grant element) must never discard a mint that
 *    otherwise succeeded (the createApiKey call is a point of no return — see
 *    its own message on a validation failure). Each is built on
 *    `z.unknown().optional().transform(...)`, not a typed Zod primitive,
 *    specifically so a WRONG-TYPED value (a number where a string was
 *    expected, a string where an array was expected) degrades the same way a
 *    missing one does, instead of failing `.safeParse` for the whole body.
 *    The `.optional()` is load-bearing under zod 4: without it, a MISSING key
 *    fails the parse before the transform runs (zod 3 accepted it). This closes a
 *    hazard class that surfaced three review rounds running (round 1 F1,
 *    round 3 M1, and this one): treating "optional" as `.nullish()` on an
 *    otherwise-typed field still lets any OTHER wrong type on that field nuke
 *    the parse.
 *
 *    `permissions` echoes Console's raw string as-is when it is a non-empty
 *    string, and otherwise falls back to `UNREPORTED_PERMISSION` — a string
 *    that reads as "we don't know" rather than as a real tier. This
 *    deliberately does NOT default to `"read_only"`/`"read_write"` or to the
 *    caller's requested permission: either would silently claim the minted
 *    key has a permission it may not actually have. `permissions` is
 *    pass-through display data (`GenerateApiKeyResult.permission`, itself now
 *    `string` rather than `ApiKeyPermission` for the same reason) — nothing
 *    in `KeyAdminService` branches on the parsed response value, only on the
 *    caller's own `args.permission` request, so loosening the type has no
 *    control-flow effect.
 *
 *    `status` falls back to `"registering"` (a real Console value meaning
 *    "poll me") for anything that isn't a non-empty string — missing, null,
 *    or wrong-typed alike. That is the honest assumption when the field
 *    can't be read: keep polling rather than guess "active".
 *
 *    `private_buckets` distinguishes "Console said this space has zero
 *    private buckets" from "we don't know" — the two mean OPPOSITE things to
 *    `KeyAdminService.generateApiKey`'s grant step (see its own comments): an
 *    explicit `[]` skips granting because there is nothing to grant; `null`
 *    means grants were skipped because Console's response didn't say. A
 *    non-array value (missing, `null`, or any other wrong type) parses to
 *    `null` for exactly this reason.
 *
 *    A real, non-empty array is Console making a POSITIVE assertion — "this
 *    space has private buckets" — and that assertion is trusted, but only
 *    once EVERY element in it parses via `privateBucketGrantSchema.safeParse`.
 *    If even one element fails, the whole array parses to `null`, not a
 *    filtered-down list of the elements that DID parse: a caller who reads a
 *    partial array as authoritative grants access to the buckets it could
 *    read and silently skips the rest, ending up with a key that has NO
 *    access to whichever buckets were behind the unparseable element(s) and
 *    nothing in the outcome saying so — an under-grant, not an over-grant,
 *    but a silent one either way. That is worse than not knowing at all,
 *    because it looks like success (`ok: true`) right up until someone hits a
 *    permission error on a bucket that was silently dropped. An unreadable
 *    element in an otherwise-real array is, if anything, a STRONGER signal of
 *    "unknown" than a missing field is: a missing field is merely ambiguous,
 *    while a non-empty-but-partially-unreadable array positively tells us
 *    there was real data here that this parse could not fully trust. An
 *    explicit `[]`, by contrast, has no elements to fail on and stays a real,
 *    trusted empty array — Console's word that there is nothing to grant.
 *
 *    So `null` has THREE distinct causes, all folded into one value on
 *    purpose (`KeyAdminService.generateApiKey` reacts identically to all
 *    three — see its own `"private-buckets-unknown"` stage): the field was
 *    missing or `null`; the field was present but not an array; or the field
 *    WAS a real, non-empty array and at least one of its elements failed
 *    `privateBucketGrantSchema.safeParse`.
 *
 * `name`, `service_signer_address`, `expected_permission`, and `created_at` are
 * real wire fields but nothing in this codebase reads them, so they are
 * deliberately left out entirely: an unread field changing shape upstream must
 * not break a mint.
 */
const createApiKeyResponseSchema = z.object({
  id: z.string().min(1),
  key: z.string().min(1), // hbr_… raw bearer, shown once
  space_id: z.string().min(1),
  permissions: z
    .unknown()
    .optional()
    .transform((v) => (typeof v === "string" && v.length > 0 ? v : UNREPORTED_PERMISSION)),
  status: z
    .unknown()
    .optional()
    .transform((v) => (typeof v === "string" && v.length > 0 ? v : "registering")),
  private_buckets: z
    .unknown()
    .optional()
    .transform((v): readonly PrivateBucketGrant[] | null => {
      if (!Array.isArray(v)) return null; // missing, null, or simply not an array
      if (v.length === 0) return []; // Console's own word: no private buckets
      // A non-empty array is Console asserting buckets EXIST — if any element
      // can't be read, the whole list is untrustworthy (not just that element):
      // granting only the elements that DID parse would silently under-grant.
      // See this schema's doc comment above.
      const grants: PrivateBucketGrant[] = [];
      for (const el of v) {
        const parsed = privateBucketGrantSchema.safeParse(el);
        if (!parsed.success) return null;
        grants.push(parsed.data);
      }
      return grants;
    }),
});
export type CreateApiKeyResponse = z.infer<typeof createApiKeyResponseSchema>;

/** Response of POST /api/v1/seal/sponsor (sponsored grant_bucket_access PTB). */
export interface SponsorResponse {
  readonly bytes: string; // base64 transaction kind bytes
  readonly digest: string; // 0x…
}

/**
 * Response of GET /api/v1/api-keys/:id while a mint is registering / once active.
 *
 * Narrow on purpose — only `data.status` and `data.registration_progress` are
 * read (by `pollUntilActive` in KeyAdminService.ts). `data.id` is a real wire
 * field nothing here reads, so it is left out.
 *
 * `data.status` is a plain string, not a closed enum, for the SAME reason
 * `createApiKeyResponseSchema.status` above is: `pollUntilActive` polls this
 * endpoint in a loop purely to compare against the literal `"active"`, so a
 * Console-side status this build has never seen (say `"pending"`) must not
 * turn every poll of an otherwise-healthy mint into an `invalid_response_shape`
 * failure — that would report a misleading `stage: "activation"` outcome for a
 * key that is registering completely normally. (The credential is still
 * preserved either way, since `KeyAdminService` treats this as a post-mint
 * failure — but a wrong "the key is stuck" reading is still wrong.)
 *
 * `registration_progress` is `.nullish()`, not `.optional()`: JSON APIs
 * routinely serialize an absent optional field as an explicit `null` rather
 * than omitting the key, and the old `as ApiKeyStatusResponse` cast tolerated
 * either (`pollUntilActive` just left `progress` falsy either way). `.optional()`
 * alone rejects `null` outright, which would fail every poll of a `registering`
 * key that had not yet accrued any grants — a regression `.nullish()` closes.
 */
const apiKeyStatusResponseSchema = z.object({
  data: z.object({
    status: z.string(),
    registration_progress: z.object({ granted: z.number(), total: z.number() }).nullish(),
  }),
});
export type ApiKeyStatusResponse = z.infer<typeof apiKeyStatusResponseSchema>;

/** Console error bodies arrive as `{ error: "msg" }` or `{ error: { code, message } }`. */
const consoleErrorFields = z.object({
  code: z.string().min(1).max(128).optional().catch(undefined),
  message: z.string().optional().catch(undefined),
});
const consoleErrorBody = consoleErrorFields.extend({
  error: z.union([z.string(), consoleErrorFields]).optional().catch(undefined),
  // Sent with plan_limit_exceeded: which cap was hit, and its value.
  limit: z.string().optional().catch(undefined),
  limit_value: z.number().int().nonnegative().optional().catch(undefined),
});

/**
 * Console's plan_limit_exceeded body carries no text, so without this the
 * agent sees only "HTTP 422". `limitValue` is in the unit of `limit` (bytes for
 * storage), so storage does not show it.
 */
function planLimitMessage(limit: string | undefined, limitValue: number | undefined): string {
  const cap = (unit: string) => (limitValue !== undefined ? ` of ${limitValue} ${unit}` : "");
  switch (limit) {
    case "buckets":
      return (
        `This plan's bucket limit${cap("buckets")} is reached. Delete a bucket or upgrade the ` +
        "plan in Console, then try again."
      );
    case "users":
      return (
        `This plan's member limit${cap("members")} is reached. Remove a member or upgrade the ` +
        "plan in Console, then try again."
      );
    case "storage":
      return (
        "This plan's storage limit is reached. Delete files or upgrade the plan in Console, " +
        "then try again."
      );
    default:
      return "A limit of this plan is reached. Upgrade the plan in Console, then try again.";
  }
}
const errorBucketId = z.object({ bucket_id: z.string().min(1).max(128) });
const optionalCount = z.number().int().optional().catch(undefined);
const folderErrorCounts = z.object({
  file_count: optionalCount,
  folder_count: optionalCount,
  fileCount: optionalCount,
  folderCount: optionalCount,
});

/** Longest server message that reaches a tool result. */
const MAX_ERROR_MESSAGE_CHARS = 500;

function clampErrorMessage(message: string | undefined): string | undefined {
  if (message === undefined) return undefined;
  const redacted = redactString(message);
  if (redacted.length <= MAX_ERROR_MESSAGE_CHARS) return redacted;
  return `${redacted.slice(0, MAX_ERROR_MESSAGE_CHARS)}…`;
}

/**
 * Pull `{ code, message }` out of a decoded Console error body.
 *
 * Shapes verified against the Console API source, not assumed. Its global
 * `errorHandler` serializes every 4xx domain error as
 * `{ error: message, ...(code ? { code } : {}) }` and the OpenAPI
 * `ErrorResponse` schema types `error` as a plain string, so production emits:
 *
 *   `{ error: "msg", code: "…" }`  the common 4xx (incl. mirror_missing_grant)
 *   `{ error: "msg" }`             errors carrying no code (e.g. NotFoundError)
 *   `{ code: "…", limit, … }`      PlanLimitExceeded (422) — no `error` key
 *
 * The nested `{ error: { code, message } }` branch is defensive: no Console
 * route emits it today, but a gateway could, and without it `String(message)`
 * on an object would yield "[object Object]" while the code vanished.
 *
 * Exported so the raw-`fetch` paths (multipart upload / download) can
 * reuse the exact parsing the HttpClient paths get, and so it is unit-testable.
 */
export function parseConsoleErrorBody(body: unknown): {
  code: string | undefined;
  message: string | undefined;
} {
  const parsed = consoleErrorBody.safeParse(body);
  if (!parsed.success) return { code: undefined, message: undefined };
  const { message, error, limit, limit_value } = parsed.data;
  const code = parsed.data.code ?? (error && typeof error === "object" ? error.code : undefined);
  const sent = (typeof error === "string" ? error : error?.message) ?? message;
  return {
    code,
    message: clampErrorMessage(
      sent ?? (code === "plan_limit_exceeded" ? planLimitMessage(limit, limit_value) : undefined),
    ),
  };
}

/**
 * Flatten a Zod validation failure into one readable line naming WHICH
 * field(s) were wrong, e.g.
 * `"id: Invalid input: expected string, received undefined; status: Invalid option: expected one of …"`.
 * Used at the `createApiKey` / `getApiKeyStatus` parse boundary so a
 * `ConsoleApiError.message` says more than "the response was malformed".
 */
function zodIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.length > 0 ? issue.path.join(".") : "(root)"}: ${issue.message}`)
    .join("; ");
}

/**
 * The `ConsoleApiError` `createApiKey` fails with when a definite 201 —
 * Console's own point of no return — turns out to carry a body this client
 * cannot use. Shared by BOTH ways that can happen: the body isn't valid JSON
 * at all (a proxy injecting an HTML error page, a truncated connection —
 * `res.json` itself fails, before `safeParse` ever runs), or it decodes fine
 * but fails schema validation. Both routes need the IDENTICAL shape
 * (`code: "invalid_response_shape"`, `status: 201`) because both are meant to
 * reach `KeyAdminService.generateApiKey`'s `createApiKey` `catchIf` and
 * convert into the same recoverable `stage: "mint"` outcome — not the
 * `isError: true` that would otherwise invite a second-orphan retry. Scoped
 * to `createApiKey` only: `getApiKeyStatus`'s identical `res.json` pattern is
 * NOT wrapped this way, because it runs inside `KeyAdminService`'s
 * `completion` pipeline, where `Effect.exit` already catches a decode failure
 * and preserves the credential — wrapping it here too would just be doing the
 * same job twice.
 */
function createApiKeyUnusableResponse(detail: string): ConsoleApiError {
  return new ConsoleApiError({
    message:
      `createApiKey received a 201 response that could not be used: ${detail} This does NOT ` +
      `mean nothing was created — the mint is a point of no return, so the key may already ` +
      `exist server-side despite this failure. Check the pre-mint marker breadcrumb logged to ` +
      `stderr before this call to find it by name in the Console UI.`,
    code: "invalid_response_shape",
    status: 201,
  });
}

/**
 * Thrown (inside `Effect.tryPromise`) when the download endpoint redirects
 * anywhere other than the network's UGC host. Carries a safe message: the
 * redirect target's token must never end up in an error string.
 */
class DisallowedRedirectError extends Error {}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * GET the download endpoint with the Bearer key, following at most ONE
 * redirect, and only to the network's pinned UGC host (COMG-817).
 *
 * Once Console activates `UGC_HOST`, the Bearer download endpoint stops
 * serving bytes and answers 307 to a short-lived token URL on
 * `files.walrususercontent.com` (testnet: `testnet-files.…`). Before that it
 * answers 200 directly — both shapes work here. The hop is followed WITHOUT
 * the Authorization header: the token in the URL is the whole grant, and the
 * key must never travel to the user-content host. Any other redirect target
 * is refused outright (`redirect: "manual"` on the first request,
 * `redirect: "error"` on the hop), so a compromised Console cannot bounce
 * this request — or the key — anywhere else.
 */
async function fetchDownloadFollowingUgcRedirect(
  url: string,
  bearerKey: string,
  network: "testnet" | "mainnet",
  signal: AbortSignal,
): Promise<Response> {
  const first = await fetch(url, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${bearerKey}`,
      [CLIENT_HEADER]: CLIENT_HEADER_VALUE,
      ...runtimeClientHeaders(),
    },
    redirect: "manual",
    signal,
  });
  if (!REDIRECT_STATUSES.has(first.status)) return first;

  // A redirect body is empty or boilerplate; release it so the socket returns
  // to the pool instead of idling under an abandoned stream.
  await (first.body?.cancel() ?? Promise.resolve()).catch(() => {});

  const location = first.headers.get("location");
  // Location may be relative per the HTTP spec; resolve it against the request
  // URL so a same-host relative redirect is judged by its real absolute target.
  let target: string | undefined;
  if (location !== null) {
    try {
      target = new URL(location, url).toString();
    } catch {
      target = undefined;
    }
  }
  if (target === undefined || !isAllowedUgcRedirectUrl(target, network)) {
    // Name only the host, for the error message — the full target carries the
    // download token. `target` already round-tripped through `new URL`, so
    // re-parsing it cannot throw.
    const host = target === undefined ? "<unparseable Location>" : new URL(target).host;
    throw new DisallowedRedirectError(
      `Download redirect refused: the Console answered ${first.status} pointing at ` +
        `"${host}", which is not this network's user-content host. Refusing to follow.`,
    );
  }
  // Single hop, credential-less: the token URL needs no Authorization, and a
  // second redirect is off-policy by definition.
  return fetch(target, { method: "GET", redirect: "error", signal });
}

/**
 * Fail with a `ConsoleApiError` built from a non-OK raw-`fetch` response,
 * preserving the Console error `code`.
 *
 * Always a `ConsoleApiError`, never a `ConsoleAuthError` — even on 403. Console
 * returns `mirror_missing_grant` (an ACL grant that has not propagated on-chain
 * yet) as a **403**, and `ConsoleStorageService`'s upload retry matches on
 * `ConsoleApiError.code`. Routing these through `handleError` instead would map
 * every 401/403 to a `ConsoleAuthError`, whose closed `code` union collapses
 * anything unmodeled to "invalid_api_key" — silently disabling that retry.
 */
function failFromFetchResponse(
  response: Response,
  action: string,
  credential: { rawKey: string; baseUrl: string },
): Effect.Effect<never, ConsoleApiError> {
  return Effect.gen(function* () {
    // Bounded: a non-OK response from a hostile-but-allowlisted endpoint could
    // carry a multi-megabyte body, and this text ends up on a long-lived error.
    // The body is still read in full (up to the cap) even though only its
    // parsed `message` is ever used below — an unread stream holds the
    // connection open, and a large unread body is exactly what the cap
    // above this comment exists to bound regardless of what happens to it
    // afterward.
    const text = yield* Effect.tryPromise(() => boundedResponseText(response)).pipe(
      Effect.catchAll(() => Effect.succeed("")),
    );
    let decoded: unknown;
    try {
      decoded = JSON.parse(text) as unknown;
    } catch {
      decoded = undefined; // non-JSON body (proxy HTML, empty)
    }
    const { code, message } = parseConsoleErrorBody(decoded);
    if (response.status === 401 && isRevokedKeyCode(code)) {
      return yield* Effect.fail(
        new ConsoleApiError({
          message: revokedKeyMessage(code, credential.rawKey, credential.baseUrl),
          code,
          status: response.status,
        }),
      );
    }
    return yield* Effect.fail(
      new ConsoleApiError({
        // Never the raw body: only Console's parsed message reaches the tool result.
        message: `${action} failed with status ${response.status}${message !== undefined ? `: ${message}` : ""}`,
        ...(code !== undefined ? { code } : {}),
        status: response.status,
      }),
    );
  });
}

/**
 * Typed Console REST API client as an Effect v3 Service.
 * Uses @effect/platform HttpClient (with bearer auth pre-processor).
 * Matches console/api service conventions (Effect.fn, annotate, TaggedError).
 *
 * Only the curated external surface (Bearer-only) is implemented.
 */

/** Internal marker so `readBounded`'s cap breach is distinguishable from an I/O error. */
class TransferTooLargeError extends Error {
  constructor(readonly bytesRead: number) {
    super(`download exceeded ${bytesRead} bytes`);
  }
}

const oversizedDownload = (fileId: FileId, bytes: number, limit: number) =>
  new PayloadTooLargeError({
    message:
      `Download is ${bytes} bytes, over the ${limit}-byte transfer limit. The server buffers ` +
      `the ciphertext and its decrypted plaintext at once, so an unbounded download can end ` +
      `the MCP session. Raise ${MAX_TRANSFER_BYTES_ENV} if this file really is meant to be ` +
      `this large.`,
    fileName: fileId,
    bytes,
  });

/**
 * Read a response body into one buffer, aborting as soon as the running total
 * passes `limit`.
 *
 * `arrayBuffer()` cannot be used here: it resolves only once the entire body is
 * already in memory, which is precisely the allocation being guarded against.
 */
async function readBounded(
  response: Response,
  limit: number,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array(await response.arrayBuffer());

  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      // Checked per chunk, not just at the fetch: by this point the response has
      // started and the body could still be many chunks long.
      if (signal?.aborted) {
        await reader.cancel();
        throw new Error("download aborted");
      }
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > limit) {
        await reader.cancel();
        throw new TransferTooLargeError(total);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

/**
 * Bytes of an ERROR body we are willing to buffer before giving up on it.
 *
 * An error body is a `{ code, message }` JSON a few hundred bytes long; anything
 * past this is a misbehaving or hostile endpoint (a multi-megabyte proxy HTML
 * page, or a stream that never ends). The failure path runs in a long-lived
 * process, so an unbounded read here is the same liveness hazard the transfer cap
 * guards against on the happy path — and it is deliberately far below that
 * 256 MiB cap, because an error is not a transfer. Large enough that no real
 * Console error body is ever truncated, so `parseConsoleErrorBody` keeps working.
 */
const MAX_ERROR_BODY_BYTES = 64 * 1024;

/**
 * Concatenate up to `MAX_ERROR_BODY_BYTES` of body chunks into UTF-8 text,
 * appending a marker when the body was cut short. Pure, so both the raw-`fetch`
 * and the HttpClient error paths share one truncation rule.
 */
function decodeBoundedBody(chunks: readonly Uint8Array[], truncated: boolean): string {
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const cap = Math.min(total, MAX_ERROR_BODY_BYTES);
  const buf = new Uint8Array(cap);
  let offset = 0;
  for (const chunk of chunks) {
    if (offset >= cap) break;
    const slice = chunk.subarray(0, cap - offset);
    buf.set(slice, offset);
    offset += slice.length;
  }
  const text = new TextDecoder().decode(buf);
  return truncated ? `${text}… (response body truncated)` : text;
}

/**
 * Read a non-OK raw-`fetch` body into bounded text, cancelling whatever is left
 * once the cap is reached rather than draining (and buffering) the whole thing.
 */
async function boundedResponseText(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return decodeBoundedBody([new Uint8Array(await response.arrayBuffer())], false);

  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  try {
    while (total < MAX_ERROR_BODY_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.length;
    }
    if (total >= MAX_ERROR_BODY_BYTES) {
      truncated = true;
      await reader.cancel();
    }
  } finally {
    reader.releaseLock();
  }
  return decodeBoundedBody(chunks, truncated);
}

export class ConsoleApiClient extends Effect.Service<ConsoleApiClient>()("ConsoleApiClient", {
  effect: Effect.gen(function* () {
    const config = yield* ConsoleConfigTag;
    const http = yield* HttpClient.HttpClient;

    // Authenticated client: prepend the API base URL + Bearer header for every request
    const authed = http.pipe(
      HttpClient.mapRequest(HttpClientRequest.prependUrl(config.baseUrl)),
      HttpClient.mapRequest((req) =>
        HttpClientRequest.setHeader(req, "Authorization", `Bearer ${getRawApiKey(config)}`),
      ),
      HttpClient.mapRequest((req) =>
        HttpClientRequest.setHeaders(req, {
          [CLIENT_HEADER]: CLIENT_HEADER_VALUE,
          ...runtimeClientHeaders(),
        }),
      ),
      HttpClient.mapRequest(HttpClientRequest.acceptJson),
    );

    // Admin-authed client: identical, but bears the isolated Key-Admin credential
    // (hbradm_…) instead of the working key. Used only by the mint flow — callers MUST
    // gate on hasAdminCredential() first, otherwise this sends an empty `Bearer ` header.
    // The admin key's calls carry the runtime marker and label too. They come from the same
    // running server, so they are its real use, and Console's key row records them the same way.
    const adminAuthed = http.pipe(
      HttpClient.mapRequest(HttpClientRequest.prependUrl(config.baseUrl)),
      HttpClient.mapRequest((req) =>
        HttpClientRequest.setHeader(req, "Authorization", `Bearer ${getRawAdminKey(config)}`),
      ),
      HttpClient.mapRequest((req) =>
        HttpClientRequest.setHeaders(req, {
          [CLIENT_HEADER]: CLIENT_HEADER_VALUE,
          ...runtimeClientHeaders(),
        }),
      ),
      HttpClient.mapRequest(HttpClientRequest.acceptJson),
    );

    /**
     * A 429's Retry-After, in whole seconds. Console's rate limits (per API key on
     * every request, and per key on uploads) send it. An absent or malformed
     * header stays absent: Number(null) is 0, which would read as "retry now".
     * So does one too long to be an exact integer, which no time can follow.
     */
    const retryAfterOf = (status: number, header: string | null | undefined) => {
      if (status !== 429 || typeof header !== "string" || !/^\d+$/.test(header.trim())) {
        return undefined;
      }
      const seconds = Number(header.trim());
      return Number.isSafeInteger(seconds) ? seconds : undefined;
    };

    const handleError = (res: HttpClientResponse.HttpClientResponse) =>
      Effect.gen(function* () {
        // Bound the body BEFORE decoding it: `res.json` buffers the whole thing,
        // so a hostile endpoint's oversized error body would be read in full. Read
        // the stream up to the cap, cancelling the rest, then parse what we got —
        // a real Console error is a small JSON well under the cap, so this is a
        // no-op for it; an over-cap body is truncated (and so fails to parse,
        // falling back to the status line) rather than buffered.
        const rawText = yield* res.stream.pipe(
          Stream.runFoldWhile(
            { chunks: [] as Uint8Array[], total: 0 },
            (acc) => acc.total < MAX_ERROR_BODY_BYTES,
            (acc, chunk: Uint8Array) => ({
              chunks: [...acc.chunks, chunk],
              total: acc.total + chunk.length,
            }),
          ),
          Effect.map(({ chunks, total }) =>
            decodeBoundedBody(chunks, total >= MAX_ERROR_BODY_BYTES),
          ),
          Effect.catchAll(() => Effect.succeed("")),
        );
        let body: unknown;
        try {
          body = JSON.parse(rawText);
        } catch {
          // Non-JSON or truncated body. Fall back to the HTTP status line.
        }
        const parsed = parseConsoleErrorBody(body);
        const code = parsed.code;
        const message = parsed.message ?? `HTTP ${res.status}`;
        // A 403 `mirror_missing_grant` is not an auth failure: the key is valid and
        // its grant on a just-created bucket has not propagated yet. Keep it a
        // ConsoleApiError with its code — the same shape the multipart upload
        // produces — so callers can retry it instead of reporting an invalid key.
        // Likewise `feature_not_enabled`: the key is fine, the account has not
        // been given the feature (nested folders, while that gate is off).
        if (
          res.status === 403 &&
          (code === "mirror_missing_grant" || code === "feature_not_enabled")
        ) {
          return yield* Effect.fail(
            new ConsoleApiError({ message: String(message), code, status: res.status }),
          );
        }
        // Name the key that was refused: the request's own bearer, so this holds
        // for the working key and the Key-Admin credential alike.
        if (res.status === 401 && isRevokedKeyCode(code)) {
          const bearer = (res.request.headers["authorization"] ?? "").replace(/^Bearer\s+/i, "");
          return yield* Effect.fail(
            new ConsoleAuthError({
              message: revokedKeyMessage(code, bearer, config.baseUrl),
              code,
            }),
          );
        }
        if (res.status === 401 || res.status === 403) {
          return yield* Effect.fail(
            new ConsoleAuthError({
              message: String(message),
              // Preserve the real code where Console gives us one we model (read_only /
              // scope violations from the mint endpoints); otherwise fall back.
              code:
                code === "read_only_api_key"
                  ? "read_only_api_key"
                  : code === "insufficient_scope"
                    ? "insufficient_scope"
                    : "invalid_api_key",
              status: res.status,
            }),
          );
        }
        const bucket = errorBucketId.safeParse(body);
        const counts = folderErrorCounts.safeParse(body).data;
        const fileCount = counts?.file_count ?? counts?.fileCount;
        const folderCount = counts?.folder_count ?? counts?.folderCount;
        const retryAfterSeconds = retryAfterOf(res.status, res.headers["retry-after"]);
        return yield* Effect.fail(
          new ConsoleApiError({
            message: String(message),
            ...(code !== undefined ? { code } : {}),
            status: res.status,
            ...(bucket.success ? { bucketId: bucket.data.bucket_id } : {}),
            ...(fileCount !== undefined ? { fileCount } : {}),
            ...(folderCount !== undefined ? { folderCount } : {}),
            ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
          }),
        );
      });

    // Multipart upload uses raw `fetch` (not the platform HttpClient) so it has
    // its own error mapping. Splits Console's 415 (deny list, COMG-590) and 413
    // (size cap) into dedicated tags so agents can branch on
    // "never going to work" vs "retry later".
    const handleUploadError = (response: Response, fileName: string, bytes: number) =>
      Effect.gen(function* () {
        // Bounded, like the download path: an oversized or endless error body must
        // not be buffered into an error message in this long-lived process.
        const rawText = yield* Effect.tryPromise(() => boundedResponseText(response)).pipe(
          Effect.catchAll(() => Effect.succeed("")),
        );
        let code: string | undefined;
        let message: string | undefined;
        if (rawText.length > 0) {
          try {
            ({ code, message } = parseConsoleErrorBody(JSON.parse(rawText)));
          } catch {
            // Non-JSON body (proxy HTML page): `message` stays undefined.
          }
        }
        if (response.status === 415 || code === "unsupported_file_type") {
          return yield* Effect.fail(
            new UnsupportedFileTypeError({
              message: message ?? "This file type is not accepted.",
              fileName,
              // Console emits the same code for both enforcement layers; without
              // an explicit hint we can't tell them apart, so record "server".
              layer: "server",
              ...(code !== undefined ? { code } : {}),
            }),
          );
        }
        if (response.status === 401 && isRevokedKeyCode(code)) {
          return yield* Effect.fail(
            new ConsoleApiError({
              message: revokedKeyMessage(code, getRawApiKey(config), config.baseUrl),
              code,
              status: response.status,
            }),
          );
        }
        if (response.status === 413 || code === "payload_too_large") {
          return yield* Effect.fail(
            new PayloadTooLargeError({
              message: message ?? "Payload too large.",
              fileName,
              bytes,
              ...(code !== undefined ? { code } : {}),
            }),
          );
        }
        const retryAfterSeconds = retryAfterOf(
          response.status,
          response.headers.get("retry-after"),
        );
        return yield* Effect.fail(
          new ConsoleApiError({
            // The parsed message, never the raw body.
            message: `Upload failed with status ${response.status}${message !== undefined ? `: ${message}` : ""}`,
            ...(code !== undefined ? { code } : {}),
            status: response.status,
            ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
          }),
        );
      });

    const listSpaces = Effect.fn("ConsoleApiClient.listSpaces")(function* (filter?: {
      type?: "personal" | "team" | undefined;
    }) {
      const url = filter?.type
        ? `${LIST_SPACES_ENDPOINT}?type=${filter.type}`
        : LIST_SPACES_ENDPOINT;
      const res = yield* authed.get(url);
      if (res.status !== 200) return yield* handleError(res);
      const json = (yield* res.json) as DataEnvelope<readonly SpaceListItem[]> | null;
      if (
        !Array.isArray(json?.data) ||
        !json.data.every((space) => typeof space?.id === "string" && space.id.length > 0)
      ) {
        return yield* Effect.fail(
          new ConsoleApiError({
            message: "listSpaces received a 200 response without a valid space list.",
            code: "invalid_response_shape",
            status: res.status,
          }),
        );
      }
      return json.data;
    });

    const getStorageUsage = Effect.fn("ConsoleApiClient.getStorageUsage")(function* () {
      const res = yield* authed.get("/api/v1/usage");
      if (res.status !== 200) return yield* handleError(res);
      const json = (yield* res.json) as DataEnvelope<StorageUsage>;
      return json.data;
    });

    const listBuckets = Effect.fn("ConsoleApiClient.listBuckets")(function* (args: {
      spaceId: SpaceId;
      limit?: number | undefined;
      cursor?: string | undefined;
      q?: string | undefined;
      visibility?: "public" | "private" | undefined;
    }) {
      const params = new URLSearchParams();
      if (args.limit !== undefined) params.set("limit", String(args.limit));
      if (args.cursor) params.set("cursor", args.cursor);
      if (args.q) params.set("q", args.q);
      if (args.visibility) params.set("visibility", args.visibility);

      const res = yield* authed.get(
        `/api/v1/spaces/${yield* pathSegment(args.spaceId)}/buckets?${params.toString()}`,
      );
      if (res.status !== 200) return yield* handleError(res);
      const json = (yield* res.json) as {
        buckets: readonly Bucket[];
        next_cursor: string | null;
      };
      return {
        buckets: json.buckets,
        next_cursor: json.next_cursor,
      };
    });

    // === Write flows support ===

    /**
     * Reserve a bucket-creation PTB. `members` is a REQUIRED parameter, not an
     * optional one with a default: the server treats `[]` (an authored EMPTY
     * roster) as semantically different from an ABSENT `members` key (fall
     * back to the server's own derived roster) — and this client's
     * `txValidation` refuses a server-derived roster it never asked for. So
     * every call site must decide its roster explicitly; there is no call
     * shape here that silently omits the key.
     *
     * `expectedOwnerAddress` is the caller's diagnostic cross-check against
     * the space's on-chain owner; a mismatch is a 409
     * (`bucket_create_owner_mismatch`) surfaced via `handleError`. Both it and
     * every member address are normalized here (`normalizeSuiAddress`)
     * because config pins are stored raw and `isValidSuiAddress` accepts
     * mixed-case / `0x`-less forms — this is the boundary where that gets
     * resolved before the address leaves the process.
     */
    const createBucket = Effect.fn("ConsoleApiClient.createBucket")(function* (
      spaceId: SpaceId,
      name: string,
      expectedOwnerAddress: string,
      members: readonly RosterMember[],
    ) {
      const body = {
        name,
        scope: "private",
        expectedOwnerAddress: normalizeSuiAddress(expectedOwnerAddress),
        members: members.map((member) => ({
          address: normalizeSuiAddress(member.address),
          role: member.role,
        })),
      };
      const res = yield* authed.post(`/api/v1/spaces/${yield* pathSegment(spaceId)}/buckets`, {
        body: HttpBody.text(JSON.stringify(body), "application/json"),
      });
      if (res.status !== 201) return yield* handleError(res);
      return (yield* res.json) as CreateBucketReserveResponse;
    });

    const finalizeBucket = Effect.fn("ConsoleApiClient.finalizeBucket")(function* (
      bucketId: BucketId,
      signature: string,
    ) {
      const res = yield* authed.post(`/api/v1/buckets/${yield* pathSegment(bucketId)}/finalize`, {
        body: HttpBody.text(JSON.stringify({ signature }), "application/json"),
      });
      if (res.status !== 200) return yield* handleError(res);
      const body: unknown = yield* res.json;
      if (
        typeof body !== "object" ||
        body === null ||
        !("bucket_id" in body) ||
        typeof body.bucket_id !== "string" ||
        body.bucket_id.length === 0 ||
        !("provisioning_state" in body) ||
        body.provisioning_state !== "active"
      ) {
        return yield* new HttpClientError.ResponseError({
          request: res.request,
          response: res,
          reason: "Decode",
          description:
            "Expected a bucket ID and active provisioning state in the bucket finalize response",
        });
      }
      return body as FinalizeBucketResponse;
    });

    const getBucketById = Effect.fn("ConsoleApiClient.getBucketById")(function* (
      bucketId: BucketId,
    ) {
      const endpoint = `/api/v1/buckets/${yield* pathSegment(bucketId)}`;
      const res = yield* authed.get(endpoint);
      if (res.status !== 200) return yield* handleError(res);
      const body = (yield* res.json) as Partial<DataEnvelope<Bucket>> | null;
      // A typed failure rather than a TypeError defect; same guard as getBucketFile.
      if (!body || typeof body.data !== "object" || body.data === null) {
        return yield* new ConsoleApiError({
          message: "Console returned a bucket record with no `data` object.",
          status: res.status,
          endpoint,
        });
      }
      return body.data;
    });

    const updateBucket = Effect.fn("ConsoleApiClient.updateBucket")(function* (
      bucketId: BucketId,
      body: {
        name: string;
        visibility?: "public" | "private";
        sealPolicyId?: string | null;
      },
    ) {
      const res = yield* authed.put(`/api/v1/buckets/${yield* pathSegment(bucketId)}`, {
        body: HttpBody.text(JSON.stringify(body), "application/json"),
      });
      if (res.status !== 200) return yield* handleError(res);
      const json = (yield* res.json) as Bucket & { data?: Bucket };
      return json.data ?? json;
    });

    const renameBucket = Effect.fn("ConsoleApiClient.renameBucket")(function* (
      bucketId: BucketId,
      newName: string,
    ) {
      // PUT /buckets/{id} is a partial update. visibility (and sealPolicyId) are immutable
      // server-side — sending visibility at all returns 403 "Visibility cannot be changed
      // after creation" — so a rename sends only the name.
      return yield* updateBucket(bucketId, { name: newName });
    });

    const deleteBucket = Effect.fn("ConsoleApiClient.deleteBucket")(function* (
      bucketId: BucketId,
      opts: { confirm: true; deleteContents: boolean },
    ) {
      // Two separate answers, and neither is defaulted here (COMG-1021).
      // `confirm` used to be hardcoded into this URL, which is why a beta user
      // lost a folder and the 8 files in it: Console's gate was satisfied by
      // this client rather than by the person. Both are parameters now, and
      // `confirm`'s type is the literal `true`, so the only value that compiles
      // is the one the tool schema produces after the model supplied it.
      //
      // Without `deleteContents`, Console answers 400 `bucket_not_empty` and
      // names the file count, which is what the agent can put to the user
      // before asking again.
      const query = new URLSearchParams({ confirm: String(opts.confirm) });
      if (opts.deleteContents) {
        query.set("deleteContents", "true");
      }
      const res = yield* authed.del(`/api/v1/buckets/${yield* pathSegment(bucketId)}?${query}`);
      // Console returns 204 No Content on success.
      if (res.status !== 200 && res.status !== 204) {
        return yield* handleError(res);
      }
      return { id: bucketId, deleted: true };
    });

    const uploadBucketFile = Effect.fn("ConsoleApiClient.uploadBucketFile")(function* (
      bucketId: BucketId,
      // `Uint8Array<ArrayBuffer>`, not a bare `Uint8Array`: @types/node widens the
      // latter to `Uint8Array<ArrayBufferLike>`, which BlobPart rejects because the
      // buffer could be a SharedArrayBuffer. Stating the requirement on the
      // parameter puts it where it is already satisfied — Seal's encrypt() returns
      // exactly this type — instead of erasing it here by copying every encrypted
      // file. A caller handing over `fs.readFile` output now fails to compile,
      // which is the honest answer: Buffer's `.slice()` is `subarray()` and would
      // not have produced the unshared buffer the old comment claimed anyway.
      fileBytes: Uint8Array<ArrayBuffer>,
      fileName: string,
      metadata?: Record<string, unknown>,
      contentSize?: number,
      declaredType?: string,
      folderId?: FolderId,
    ) {
      // Pragmatic multipart using native fetch (reliable for MCP use case)
      const form = new FormData();
      // `||`, not `??`: an empty declared type is a real value for the bound
      // FIELD below, but as a part header it would publish a typeless part, so the
      // header keeps its own derivation. The two differ on purpose.
      const blob = new Blob([fileBytes], { type: declaredType || contentTypeFromName(fileName) });
      form.append("file", blob, fileName);
      // Its own field, because the part filename is the multipart layer's to
      // escape: a name that literally contains `%22` comes back as `"`. The name
      // is bound into the ciphertext, so one changed character breaks download.
      form.append("name", fileName);
      if (metadata) {
        form.append("metadata", JSON.stringify(metadata));
      }
      // Same reason as `name`. `!== undefined`, not truthiness: `""` is a real
      // declared type, and dropping it would bind one string and store another.
      if (declaredType !== undefined) {
        form.append("contentType", declaredType);
      }
      // Private uploads carry ciphertext, so the server cannot infer the plaintext
      // length. Declare it or the file reports its encrypted size forever — there
      // is no backfill (COMG-264).
      if (contentSize !== undefined) {
        form.append("contentSize", String(contentSize));
      }
      // Absent means the bucket's root. Only sent when named: Console refuses the
      // field, not the upload, while nested folders are off for the account.
      if (folderId !== undefined) {
        form.append("folderId", folderId);
      }

      const url = `${config.baseUrl}/api/v1/buckets/${yield* pathSegment(bucketId)}/files`;
      // `Effect.tryPromise` hands its callback the RUNNING FIBER's AbortSignal, so
      // threading it into fetch is all it takes for a cancelled MCP request to
      // actually stop the transfer rather than just disconnect the caller.
      const response = yield* Effect.tryPromise({
        try: (signal) =>
          fetchWithRedirectGuard(url, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${getRawApiKey(config)}`,
              [CLIENT_HEADER]: CLIENT_HEADER_VALUE,
              ...runtimeClientHeaders(),
            },
            body: form,
            signal,
          }),
        // A refused redirect is an answer: nothing was accepted at this URL. Any
        // other rejection may come after the bytes reached Console.
        catch: (err) =>
          err instanceof UnapprovedRedirectError
            ? new ConsoleApiError({ message: err.message })
            : new ConsoleApiError({ message: "Multipart upload failed", noAnswer: true }),
      });

      if (response.status !== 202) {
        return yield* handleUploadError(response, fileName, fileBytes.byteLength);
      }

      // A 202 already accepted the bytes. Retrying because its receipt is unreadable
      // could duplicate the file, so retain that distinction for every invalid shape.
      const missingUploadReceipt = () =>
        new ConsoleApiError({
          message:
            "The upload was ACCEPTED (HTTP 202), but its response did not identify the file. " +
            "Do not upload again. Check list_files for a new entry, including a possible renamed file, " +
            "and track it with get_file_status once you have identified it.",
          status: response.status,
        });
      const json: unknown = yield* Effect.tryPromise({
        try: () => response.json(),
        catch: missingUploadReceipt,
      });
      const data = typeof json === "object" && json !== null && "data" in json ? json.data : null;
      if (
        !data ||
        typeof data !== "object" ||
        !("id" in data) ||
        typeof data.id !== "string" ||
        !data.id
      ) {
        return yield* missingUploadReceipt();
      }
      if (yield* pathSegment(data.id).pipe(Effect.isFailure)) return yield* missingUploadReceipt();
      return json as FileUploadResponse;
    });

    /**
     * One file's record — `GET /api/v1/buckets/:id/files/:fileId`.
     *
     * The download compares the AAD against `original_name`,
     * `declared_mime_type` and `content_size`; `/status` carries none of them.
     */
    const getBucketFile = Effect.fn("ConsoleApiClient.getBucketFile")(function* (
      bucketId: BucketId,
      fileId: FileId,
    ) {
      const endpoint = `/api/v1/buckets/${yield* pathSegment(bucketId)}/files/${yield* pathSegment(fileId)}`;
      const res = yield* authed.get(endpoint);
      if (res.status !== 200) return yield* handleError(res);
      const body = (yield* res.json) as Partial<DataEnvelope<FileSummary>> | null;
      // A typed failure rather than a TypeError defect; see `getFileUploadStatus`.
      if (!body || typeof body.data !== "object" || body.data === null) {
        return yield* new ConsoleApiError({
          message: "Console returned a file record with no `data` object.",
          status: res.status,
          endpoint,
        });
      }
      return body.data;
    });

    const getFileUploadStatus = Effect.fn("ConsoleApiClient.getFileUploadStatus")(function* (
      bucketId: BucketId,
      fileId: FileId,
    ) {
      const endpoint = `/api/v1/buckets/${yield* pathSegment(bucketId)}/files/${yield* pathSegment(fileId)}/status`;
      const res = yield* authed.get(endpoint);
      if (res.status !== 200) return yield* handleError(res);
      const body = (yield* res.json) as Partial<FileStatusWire> | null;
      // Dereferencing `data` on an unvalidated cast would throw a TypeError,
      // and a TypeError raised inside `Effect.gen` is a defect: it sails past
      // the `Effect.mapError` in `ConsoleStorageService.uploadFile` that exists
      // to keep the accepted fileId in the message (COMG-662), and
      // `formatToolError` would append a raw stack to the agent-visible text.
      // Fail in the typed channel instead, so both callers keep their handling.
      if (!body || typeof body.data !== "object" || body.data === null) {
        return yield* new ConsoleApiError({
          message: "Console returned a file status with no `data` object.",
          status: res.status,
          endpoint,
        });
      }
      return reconcileFileStatusProgress(body as FileStatusWire);
    });

    const downloadBucketFile = Effect.fn("ConsoleApiClient.downloadBucketFile")(function* (
      bucketId: BucketId,
      fileId: FileId,
    ) {
      const url = `${config.baseUrl}/api/v1/buckets/${yield* pathSegment(bucketId)}/files/${yield* pathSegment(fileId)}/download`;
      // Same as the upload above: the fiber's signal reaches fetch, so an aborted
      // request tears the connection down instead of streaming a file nobody wants.
      // Redirect policy lives in `fetchDownloadFollowingUgcRedirect`: at most one
      // hop, only to this network's UGC host, never carrying the key.
      const response = yield* Effect.tryPromise({
        try: (signal) =>
          fetchDownloadFollowingUgcRedirect(
            url,
            getRawApiKey(config),
            resolveSuiNetwork(config.baseUrl),
            signal,
          ),
        catch: (cause) =>
          cause instanceof DisallowedRedirectError
            ? new ConsoleApiError({ message: cause.message })
            : new ConsoleApiError({ message: "Download failed" }),
      });

      // Same parsing as upload: a private download can also 403 with
      // mirror_missing_grant, and callers need the code to say so usefully.
      if (response.status !== 200)
        return yield* failFromFetchResponse(response, "Download", {
          rawKey: getRawApiKey(config),
          baseUrl: config.baseUrl,
        });

      // The response body is buffered whole, and Seal then allocates the decrypted
      // plaintext beside it — so an unbounded download is two unbounded
      // allocations in a process that is meant to outlive the transfer.
      const limit = maxTransferBytes();

      // Trust `Content-Length` FIRST, because it is the only check that can reject
      // before anything is buffered. Cancel the body on the way out: an abandoned
      // stream holds the socket open and, in a long-lived process, leaks it.
      const declared = Number(response.headers.get("content-length"));
      if (Number.isFinite(declared) && declared > limit) {
        yield* Effect.promise(() => response.body?.cancel() ?? Promise.resolve());
        return yield* Effect.fail(oversizedDownload(fileId, declared, limit));
      }

      // Then enforce it again while reading. The header is a claim by the server,
      // not a guarantee — it can be absent, or wrong — so the running byte count is
      // what actually bounds memory.
      const body = yield* Effect.tryPromise({
        try: (signal) => readBounded(response, limit, signal),
        catch: (cause) =>
          cause instanceof TransferTooLargeError
            ? oversizedDownload(fileId, cause.bytesRead, limit)
            : new ConsoleApiError({
                message: "Failed to read download body",
                status: response.status,
              }),
      });
      return body;
    });

    const deleteBucketFile = Effect.fn("ConsoleApiClient.deleteBucketFile")(function* (
      bucketId: BucketId,
      fileId: FileId,
    ) {
      const res = yield* authed.del(
        `/api/v1/buckets/${yield* pathSegment(bucketId)}/files/${yield* pathSegment(fileId)}`,
      );
      // Console returns 204 No Content on success; tolerate 200 with a body too.
      if (res.status !== 200 && res.status !== 204) {
        return yield* handleError(res);
      }
      return { id: fileId, deleted: true };
    });

    /**
     * PATCH /api/v1/files/:id — rename and/or edit description and tags
     * (COMG-475). `null` on a metadata field clears it; a field left out is
     * untouched. Console rejects a body with none of the three, so callers
     * build it with `buildFilePatch`, which returns undefined for an empty
     * patch rather than sending one.
     */
    const updateFile = Effect.fn("ConsoleApiClient.updateFile")(function* (
      fileId: FileId,
      patch: Record<string, unknown>,
    ) {
      const res = yield* authed.patch(`/api/v1/files/${yield* pathSegment(fileId)}`, {
        body: HttpBody.text(JSON.stringify(patch), "application/json"),
      });
      if (res.status !== 200) return yield* handleError(res);
      return (yield* res.json) as {
        data: FileSummary & { readonly renamed_from?: string | null };
      };
    });

    /** GET /api/v1/buckets/:id/metadata — folder description + tags (COMG-489). */
    const getBucketMetadata = Effect.fn("ConsoleApiClient.getBucketMetadata")(function* (
      bucketId: BucketId,
    ) {
      const res = yield* authed.get(`/api/v1/buckets/${yield* pathSegment(bucketId)}/metadata`);
      if (res.status !== 200) return yield* handleError(res);
      return (yield* res.json) as { data: BucketMetadata };
    });

    /**
     * PATCH /api/v1/buckets/:id/metadata.
     *
     * Unlike the file patch above, the Console schema here is `.optional()`
     * without `.nullable()` — sending `null` is a 400, not a clear.
     */
    const updateBucketMetadata = Effect.fn("ConsoleApiClient.updateBucketMetadata")(function* (
      bucketId: BucketId,
      patch: Record<string, unknown>,
    ) {
      const res = yield* authed.patch(`/api/v1/buckets/${yield* pathSegment(bucketId)}/metadata`, {
        body: HttpBody.text(JSON.stringify(patch), "application/json"),
      });
      if (res.status !== 200) return yield* handleError(res);
      return (yield* res.json) as { data: BucketMetadata };
    });

    /**
     * `folderId` and `recursive` are sent only when given: Console reads an absent
     * `folderId` as the root and an absent `recursive` as true, so a bare call is
     * the whole bucket, as it was before folders existed.
     */
    const listBucketFiles = Effect.fn("ConsoleApiClient.listBucketFiles")(function* (
      bucketId: BucketId,
      limit?: number,
      cursor?: string,
      q?: string,
      folder?: {
        readonly folderId?: string | undefined;
        readonly recursive?: boolean | undefined;
      },
    ) {
      const params = new URLSearchParams();
      if (limit !== undefined) params.set("limit", String(limit));
      if (cursor) params.set("cursor", cursor);
      if (q) params.set("q", q);
      if (folder?.folderId !== undefined) params.set("folderId", folder.folderId);
      if (folder?.recursive !== undefined) params.set("recursive", String(folder.recursive));

      const res = yield* authed.get(
        `/api/v1/buckets/${yield* pathSegment(bucketId)}/files?${params.toString()}`,
      );
      if (res.status !== 200) return yield* handleError(res);
      return (yield* res.json) as FileListResponse;
    });

    // === Subfolders: /api/v1/buckets/:id/folders, behind the nested-folders gate ===

    const folderPath = (bucketId: BucketId, folderId?: FolderId) =>
      Effect.gen(function* () {
        const base = `/api/v1/buckets/${yield* pathSegment(bucketId)}/folders`;
        return folderId === undefined ? base : `${base}/${yield* pathSegment(folderId)}`;
      });

    // A typed failure rather than a TypeError defect; same guard as getBucketById.
    const folderRecord = Effect.fn("ConsoleApiClient.folderRecord")(function* (
      res: HttpClientResponse.HttpClientResponse,
      endpoint: string,
    ) {
      const body = (yield* res.json) as Partial<DataEnvelope<Folder>> | null;
      if (!body || typeof body.data !== "object" || body.data === null) {
        return yield* new ConsoleApiError({
          message: "Console returned a folder record with no `data` object.",
          status: res.status,
          endpoint,
        });
      }
      return body.data;
    });

    const createFolder = Effect.fn("ConsoleApiClient.createFolder")(function* (
      bucketId: BucketId,
      body: { parentFolderId: FolderId; name: string; description?: string | undefined },
    ) {
      const endpoint = yield* folderPath(bucketId);
      const res = yield* authed.post(endpoint, {
        body: HttpBody.text(JSON.stringify(body), "application/json"),
      });
      if (res.status !== 201) return yield* handleError(res);
      return yield* folderRecord(res, endpoint);
    });

    /** Subfolders directly inside `folderId`. Its files come from the file list. */
    const listChildFolders = Effect.fn("ConsoleApiClient.listChildFolders")(function* (
      bucketId: BucketId,
      folderId: FolderId,
      limit?: number,
      cursor?: string,
    ) {
      const params = new URLSearchParams();
      if (limit !== undefined) params.set("limit", String(limit));
      if (cursor) params.set("cursor", cursor);
      const res = yield* authed.get(
        `${yield* folderPath(bucketId, folderId)}/children?${params.toString()}`,
      );
      if (res.status !== 200) return yield* handleError(res);
      return (yield* res.json) as {
        readonly folders: readonly Folder[];
        readonly next_cursor: string | null;
      };
    });

    /** A field left out is untouched; `description: null` clears it. */
    const updateFolder = Effect.fn("ConsoleApiClient.updateFolder")(function* (
      bucketId: BucketId,
      folderId: FolderId,
      patch: {
        name?: string | undefined;
        parentFolderId?: FolderId | undefined;
        description?: string | null | undefined;
      },
    ) {
      const endpoint = yield* folderPath(bucketId, folderId);
      const res = yield* authed.patch(endpoint, {
        body: HttpBody.text(JSON.stringify(patch), "application/json"),
      });
      if (res.status !== 200) return yield* handleError(res);
      return yield* folderRecord(res, endpoint);
    });

    /**
     * Both answers are the caller's, as for `deleteBucket`. Without
     * `deleteContents` a folder that holds anything answers 409
     * `folder_not_empty` with the file and subfolder counts below it.
     */
    const deleteFolder = Effect.fn("ConsoleApiClient.deleteFolder")(function* (
      bucketId: BucketId,
      folderId: FolderId,
      opts: { confirm: true; deleteContents: boolean },
    ) {
      const query = new URLSearchParams({ confirm: String(opts.confirm) });
      if (opts.deleteContents) {
        query.set("deleteContents", "true");
      }
      const res = yield* authed.del(`${yield* folderPath(bucketId, folderId)}?${query}`);
      if (res.status !== 200 && res.status !== 204) {
        return yield* handleError(res);
      }
      return { id: folderId, deleted: true };
    });

    /**
     * GET /api/v1/api-keys/space-signers — candidate roster addresses for a
     * later create-bucket authoring step (Task 7). Space is resolved from
     * auth; no params, no body.
     *
     * Deliberately on the `authed` (working-key) lane, NOT `adminAuthed`:
     * Console accepts session-or-any-active-API-key here, so a plain
     * WORKING key can call it — and that is exactly the population this
     * exists for. A worker host holds no admin credential at all, so putting
     * this on `adminAuthed` would break it for the very host the feature is
     * for.
     */
    const listSpaceSigners = Effect.fn("ConsoleApiClient.listSpaceSigners")(function* () {
      const res = yield* authed.get("/api/v1/api-keys/space-signers");
      if (res.status !== 200) return yield* handleError(res);
      return (yield* res.json) as SpaceSignersResponse;
    });

    // === Key-Admin mint flow (all calls bear the hbradm_ credential) ===

    const createApiKey = Effect.fn("ConsoleApiClient.createApiKey")(function* (args: {
      permissions: ApiKeyPermission;
      serviceSignerAddress: string;
      name?: string | undefined;
    }) {
      const body = {
        permissions: args.permissions,
        serviceSignerAddress: args.serviceSignerAddress,
        ...(args.name ? { name: args.name } : {}),
      };

      const res = yield* adminAuthed.post("/api/v1/api-keys", {
        body: HttpBody.text(JSON.stringify(body), "application/json"),
      });
      if (res.status !== 201) return yield* handleError(res);
      // `res.json` itself can fail — a proxy injecting an HTML error page, a
      // truncated connection — and that failure is an `@effect/platform`
      // `ResponseError`, NOT a `ConsoleApiError`. Left uncaught, it would ride
      // the error channel straight past `KeyAdminService`'s `catchIf` (which
      // only matches `ConsoleApiError`), reaching the caller as `isError: true`
      // with no marker and no "do NOT retry" guidance on a mint that is,
      // exactly like the schema-mismatch case below, already a point of no
      // return. Converted here into the SAME `ConsoleApiError` shape so both
      // routes reach the same `stage: "mint"` recovery.
      const decodedBody = yield* res.json.pipe(
        Effect.catchTag("ResponseError", (error) =>
          Effect.fail(
            createApiKeyUnusableResponse(
              `Its body could not be parsed as JSON (${error.message}).`,
            ),
          ),
        ),
      );
      const parsed = createApiKeyResponseSchema.safeParse(decodedBody);
      if (!parsed.success) {
        return yield* Effect.fail(
          createApiKeyUnusableResponse(`It failed schema validation: ${zodIssues(parsed.error)}.`),
        );
      }
      return parsed.data;
    });

    const sponsorGrantBucketAccess = Effect.fn("ConsoleApiClient.sponsorGrantBucketAccess")(
      function* (args: {
        groupIds: readonly string[];
        recipientAddress: string;
        scope: "read" | "readwrite";
      }) {
        const res = yield* adminAuthed.post("/api/v1/seal/sponsor", {
          body: HttpBody.text(
            JSON.stringify({
              kind: "grant_bucket_access",
              groupIds: args.groupIds,
              recipientAddress: args.recipientAddress,
              scope: args.scope,
            }),
            "application/json",
          ),
        });
        if (res.status !== 200) return yield* handleError(res);
        return (yield* res.json) as SponsorResponse;
      },
    );

    const executeSponsored = Effect.fn("ConsoleApiClient.executeSponsored")(function* (
      digest: string,
      signature: string,
    ) {
      const res = yield* adminAuthed.post(
        `/api/v1/seal/sponsor/${yield* pathSegment(digest)}/execute`,
        {
          body: HttpBody.text(JSON.stringify({ signature }), "application/json"),
        },
      );
      if (res.status !== 200) return yield* handleError(res);
      return (yield* res.json) as { digest: string };
    });

    const getApiKeyStatus = Effect.fn("ConsoleApiClient.getApiKeyStatus")(function* (
      keyId: string,
    ) {
      const res = yield* adminAuthed.get(`/api/v1/api-keys/${yield* pathSegment(keyId)}`);
      if (res.status !== 200) return yield* handleError(res);
      const parsed = apiKeyStatusResponseSchema.safeParse(yield* res.json);
      if (!parsed.success) {
        return yield* Effect.fail(
          new ConsoleApiError({
            message:
              `getApiKeyStatus received a 200 response that failed validation: ` +
              `${zodIssues(parsed.error)}.`,
            code: "invalid_response_shape",
            status: res.status,
          }),
        );
      }
      return parsed.data;
    });

    return {
      listSpaces,
      getStorageUsage,
      listBuckets,
      createApiKey,
      sponsorGrantBucketAccess,
      executeSponsored,
      getApiKeyStatus,
      createBucket,
      finalizeBucket,
      uploadBucketFile,
      getBucketFile,
      getFileUploadStatus,
      downloadBucketFile,
      listBucketFiles,
      updateFile,
      getBucketMetadata,
      updateBucketMetadata,
      deleteBucketFile,
      getBucketById,
      updateBucket,
      renameBucket,
      deleteBucket,
      createFolder,
      listChildFolders,
      updateFolder,
      deleteFolder,
      listSpaceSigners,
    } as const;
  }),
  // HttpClient + ConsoleConfigTag are provided by the AppLayer at the runtime composition point (see src/runtime.ts)
  dependencies: [],
}) {}
