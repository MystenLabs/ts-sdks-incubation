import { describe, expect, it } from "vitest";
import { classifyUploadFailure } from "../src/console/bulkUpload";
import {
  ConsoleApiError,
  ConsoleAuthError,
  LocalFsError,
  MirrorGrantMissingError,
  PayloadTooLargeError,
  SealCryptoError,
  UnsupportedFileTypeError,
  UploadBindingStoredUnreadableError,
  UploadPolicyError,
  UploadsPausedError,
} from "../src/console/errors";
import { transportError } from "./helpers/bulkUploadHarness";

/**
 * COMG-1088: which upload failures stop a batch. A refusal every later file
 * would get too (the account, the key, the bucket, Console itself) stops it;
 * one about this file alone fails its row and the batch goes on; a full space
 * holds back files as large or larger than the one refused.
 */
const api = (code: string | undefined, status: number | undefined) =>
  new ConsoleApiError({
    message: "refused",
    ...(code !== undefined ? { code } : {}),
    ...(status !== undefined ? { status } : {}),
  });
/** What the raw upload's transport failure and the accept timeout raise. */
const noAnswer = () => new ConsoleApiError({ message: "Multipart upload failed", noAnswer: true });

describe("classifyUploadFailure", () => {
  it.each([
    [
      "daily limit, with when it lifts",
      new UploadsPausedError({
        message: "paused",
        condition: "daily_limit",
        retryAt: "2099-01-01T00:00:00Z",
      }),
      "batch",
      "upload_daily_funding_limit",
    ],
    [
      "a refused key",
      new ConsoleAuthError({ message: "no", code: "invalid_api_key" }),
      "batch",
      "invalid_api_key",
    ],
    [
      "an unverifiable policy",
      new UploadPolicyError({ message: "no", reason: "unverifiable" }),
      "batch",
      "upload_policy_unverifiable",
    ],
    [
      "a grant still indexing",
      new MirrorGrantMissingError({ bucketId: "b", attempt: 12 }),
      "batch",
      "mirror_missing_grant",
    ],
    [
      "encryption",
      new SealCryptoError({ message: "no", step: "encrypt" }),
      "batch",
      "seal_encrypt",
    ],
    ["a full space (Console's 422)", api("quota_exceeded", 422), "quota", "quota_exceeded"],
    ["a bucket being deleted", api("bucket_deleting", 409), "batch", "bucket_deleting"],
    ["the subfolder gate", api("feature_not_enabled", 403), "batch", "feature_not_enabled"],
    ["no answer at all", noAnswer(), "batch", "upload_failed"],
    ["a refusal raised before sending", api(undefined, undefined), "batch", "upload_failed"],
    ["a 401", api(undefined, 401), "batch", "http_401"],
    ["a 404", api("not_found", 404), "batch", "not_found"],
    // Every 429 is one rate limit to the agent, whatever code Console's limiter used.
    ["a 429", api(undefined, 429), "batch", "rate_limited"],
    ["a 429 from the per-key limiter", api("TooManyRequestsError", 429), "batch", "rate_limited"],
    ["a 502", api(undefined, 502), "batch", "http_502"],
    [
      "too large",
      new PayloadTooLargeError({ message: "big", fileName: "f" }),
      "file",
      "payload_too_large",
    ],
    [
      "a refused type",
      new UnsupportedFileTypeError({ message: "no", fileName: "f", layer: "server" }),
      "file",
      "unsupported_file_type",
    ],
    [
      "a local read",
      new LocalFsError({ message: "no", path: "p", operation: "read" }),
      "file",
      "local_file",
    ],
    ["a bad name (400)", api("bad_request", 400), "file", "bad_request"],
    ["a name collision Console gave up on (409)", api("conflict", 409), "file", "conflict"],
    [
      "stored but unreadable",
      new UploadBindingStoredUnreadableError({ message: "no", fileId: "f1", bucketId: "b" }),
      "file",
      "stored_unreadable",
    ],
    ["anything else", new Error("odd"), "file", "upload_failed"],
  ] as const)("%s → %s, %s", (_label, error, scope, code) => {
    const classified = classifyUploadFailure(error);
    expect(classified.scope).toBe(scope);
    expect(classified.error.code).toBe(code);
  });

  it("carries the resume time and the COMG-1063 condition on a daily limit", () => {
    const { error } = classifyUploadFailure(
      new UploadsPausedError({
        message: "paused",
        condition: "daily_limit",
        retryAt: "2099-01-01T00:00:00Z",
      }),
    );
    expect(error).toMatchObject({ condition: "daily_limit", retryAt: "2099-01-01T00:00:00Z" });
  });

  it.each([
    ["a grant still indexing", new MirrorGrantMissingError({ bucketId: "b", attempt: 12 }), true],
    ["a 429", api(undefined, 429), true],
    ["a 502", api(undefined, 502), true],
    ["no answer at all", noAnswer(), true],
    ["a refusal raised before sending", api(undefined, undefined), false],
    ["a refused key", new ConsoleAuthError({ message: "no", code: "invalid_api_key" }), false],
    ["a bucket being deleted", api("bucket_deleting", 409), false],
    [
      "an unverifiable policy",
      new UploadPolicyError({ message: "no", reason: "unverifiable" }),
      false,
    ],
  ] as const)("%s stops the batch for now: %s", (_label, error, transient) => {
    expect(classifyUploadFailure(error).transient === true).toBe(transient);
  });

  it("says when to come back after a 429 that carries Retry-After", () => {
    const before = Date.now();
    const { error } = classifyUploadFailure(
      new ConsoleApiError({ message: "slow down", status: 429, retryAfterSeconds: 30 }),
    );
    expect(Date.parse(error.retryAt ?? "")).toBeGreaterThanOrEqual(before + 30_000);
    expect(classifyUploadFailure(api(undefined, 429)).error.retryAt).toBeUndefined();
  });

  it("counts Retry-After from the clock it is given", () => {
    const { error } = classifyUploadFailure(
      new ConsoleApiError({ message: "slow down", status: 429, retryAfterSeconds: 30 }),
      1_000,
    );
    expect(error.retryAt).toBe(new Date(31_000).toISOString());
  });

  it("stops for now when Console cannot be reached, without calling the file stored", () => {
    const classified = classifyUploadFailure(transportError());
    expect(classified).toMatchObject({
      scope: "batch",
      transient: true,
      error: { code: "console_unreachable" },
    });
    expect(classified.unanswered).toBeUndefined();
  });

  it("leaves retryAt off a Retry-After too large to be a time, instead of throwing", () => {
    const classified = classifyUploadFailure(
      new ConsoleApiError({ message: "slow down", status: 429, retryAfterSeconds: 1e20 }),
    );
    expect(classified).toMatchObject({ scope: "batch", transient: true });
    expect(classified.error.retryAt).toBeUndefined();
  });

  it("marks only a request the client flagged as unanswered as possibly stored", () => {
    expect(classifyUploadFailure(noAnswer()).unanswered).toBe(true);
    expect(classifyUploadFailure(api(undefined, 502)).unanswered).toBeUndefined();
    // No status alone does not mean no answer: these were refused before the
    // upload request, or Console answered with a redirect.
    expect(classifyUploadFailure(api(undefined, undefined)).unanswered).toBeUndefined();
  });

  it("stops at a status-less refusal raised before sending, as one every file would get", () => {
    const classified = classifyUploadFailure(
      new ConsoleApiError({ message: '"" is not a valid Console id.' }),
    );
    expect(classified.scope).toBe("batch");
    expect(classified.transient).toBeUndefined();
    expect(classified.unanswered).toBeUndefined();
  });

  it("names a full space storage_cap, the condition upload_file uses for it", () => {
    expect(classifyUploadFailure(api("quota_exceeded", 422)).error.condition).toBe("storage_cap");
  });

  // R9 (clud-bot round 4): CONDITION_BY_CODE is an object literal keyed by
  // Console's code, so a code naming an Object.prototype member resolves to it.
  it.each(["constructor", "__proto__", "toString", "hasOwnProperty"])(
    "R9: gives no condition to a code Console might send that names %s",
    (code) => {
      const { error } = classifyUploadFailure(api(code, 400));
      console.info(
        `[R9] ${code}: condition=${String(error.condition)} row=${JSON.stringify(error)}`,
      );
      expect(error.condition).toBeUndefined();
    },
  );
});
