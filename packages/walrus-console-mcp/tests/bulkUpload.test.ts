import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConsoleApiClient } from "../src/console/ConsoleApiClient";
import { ConsoleStorageService } from "../src/console/ConsoleStorageService";
import {
  BULK_START_BUDGET_MS,
  type BulkDeps,
  type BulkNextCall,
  type BulkUploadResult,
  MAX_DIR_FILES,
  MAX_DIR_FOLDERS,
  MAX_UPLOAD_FILES_PATHS,
  uploadDirectory,
  uploadFilesInBulk,
} from "../src/console/bulkUpload";
import {
  ConsoleApiError,
  PayloadTooLargeError,
  UploadBindingStoredUnreadableError,
} from "../src/console/errors";
import { BucketId, FileId, FolderId } from "../src/console/types";
import {
  BUCKET,
  DAILY_LIMIT_STATUS,
  FUNDING_PAUSED_STATUS,
  ROOT,
  STORAGE_CAP_STATUS,
  STUB_CONFIG,
  makeConsole,
  run,
  sandboxDeps,
  testClock,
  transportError,
  writeIn,
} from "./helpers/bulkUploadHarness";
import { FIXTURE_OWNER, derivedPolicy } from "./verifiedBucket";

/**
 * `upload_files` and `upload_dir` over the real
 * `ConsoleStorageService.uploadFileToBucket` and `getFileStatus`, with Console
 * and Seal stubbed. The stub applies Console's naming rule as it is on `main`
 * today (a file name is unique across the bucket), so suffixes are checked
 * against what Console does, not against what the engine asked for.
 */

let tmp: string;

beforeEach(async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "bulk-upload-")));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(tmp, { recursive: true, force: true });
});

const write = (rel: string, content = "x") => writeIn(tmp, rel, content);
const deps = (over: Partial<BulkDeps> = {}) => sandboxDeps(tmp, over);
const at = (...parts: string[]) => path.join(tmp, ...parts);
const dir = (rel: string, over: Partial<Parameters<typeof uploadDirectory>[0]> = {}) => ({
  bucketId: BUCKET,
  localPath: at(rel),
  recursive: true,
  ...over,
});
const subtree = (localPath: string, folderId?: string, recursive = true): BulkNextCall => ({
  tool: "upload_dir",
  arguments: {
    bucketId: BUCKET,
    localPath,
    ...(folderId !== undefined ? { folderId } : {}),
    recursive,
    asSubfolder: true,
  },
});

/** Spends the time budget on the first upload only, so a later `next` call sends freely. */
const budgetAfterFirstUpload = () => {
  const clock = testClock();
  let first = true;
  const stub = makeConsole({
    onUpload: () => {
      if (!first) return;
      first = false;
      clock.advance(BULK_START_BUDGET_MS + 1);
    },
  });
  return { clock, stub };
};

/** Sends one call from `next` exactly as given, the way an agent would. */
const sendAsGiven = (
  call: BulkNextCall,
  layer: Parameters<typeof run>[1],
  over: Partial<BulkDeps> = {},
) => {
  const bucketId = BucketId.make(call.arguments.bucketId);
  const folderId =
    call.arguments.folderId !== undefined ? FolderId.make(call.arguments.folderId) : undefined;
  const effect: Effect.Effect<BulkUploadResult, unknown, ConsoleStorageService | ConsoleApiClient> =
    call.tool === "upload_files"
      ? uploadFilesInBulk({ ...call.arguments, bucketId, folderId }, deps(over))
      : uploadDirectory({ ...call.arguments, bucketId, folderId }, deps(over));
  return run(effect, layer);
};

describe("upload_files", () => {
  it("uploads five files in one call and lists five ids and states", async () => {
    const stub = makeConsole();
    const paths = await Promise.all(
      ["a.txt", "b.txt", "c.txt", "d.txt", "e.txt"].map((n) => write(n)),
    );

    const result = await run(
      uploadFilesInBulk({ bucketId: BUCKET, localPaths: paths }, deps()),
      stub.layer,
    );

    expect(result.files.map((r) => [r.path, r.state])).toEqual(paths.map((p) => [p, "queued"]));
    expect(new Set(result.files.map((r) => r.fileId)).size).toBe(5);
    expect(result.summary).toEqual({ queued: 5, failed: 0, skipped: 0, notSent: 0 });
    expect(result.next).toBeUndefined();
    expect(result.stopped).toBeUndefined();
  });

  it("fails only the row of a missing file; the other four complete", async () => {
    const stub = makeConsole();
    const good = await Promise.all(["a.txt", "b.txt", "d.txt", "e.txt"].map((n) => write(n)));
    const paths = [good[0]!, good[1]!, at("missing.txt"), good[2]!, good[3]!];

    const result = await run(
      uploadFilesInBulk({ bucketId: BUCKET, localPaths: paths }, deps()),
      stub.layer,
    );

    expect(result.files.map((r) => r.state)).toEqual([
      "queued",
      "queued",
      "failed",
      "queued",
      "queued",
    ]);
    expect(result.files[2]).toMatchObject({ error: { code: "local_path" } });
    expect(stub.attempts).toEqual(["a.txt", "b.txt", "d.txt", "e.txt"]);
  });

  it("refuses a path outside the allowed folders on its own row, before any request", async () => {
    const stub = makeConsole();
    const inside = await write("in.txt");
    const outsideDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "bulk-outside-")));
    const outside = path.join(outsideDir, "secret.txt");
    await fs.writeFile(outside, "s");
    try {
      const result = await run(
        uploadFilesInBulk({ bucketId: BUCKET, localPaths: [outside, inside] }, deps()),
        stub.layer,
      );
      expect(result.files.map((r) => r.state)).toEqual(["failed", "queued"]);
      expect(result.files[0]?.error?.message).toMatch(/outside the allowed folders/);
      expect(stub.attempts).toEqual(["in.txt"]);
    } finally {
      await fs.rm(outsideDir, { recursive: true, force: true });
    }
  });

  it("sends every file to the folder named; a name held anywhere in the bucket takes a suffix", async () => {
    const stub = makeConsole();
    const sub = stub.addFolder(ROOT, "reports");
    stub.addFile(ROOT, "q1.txt"); // at the root, not in reports: today's names are bucket-wide
    const paths = [await write("q1.txt"), await write("q2.txt")];

    const result = await run(
      uploadFilesInBulk(
        { bucketId: BUCKET, folderId: FolderId.make(sub), localPaths: paths },
        deps(),
      ),
      stub.layer,
    );

    expect(stub.uploads.every((u) => u.folderId === sub)).toBe(true);
    expect(result.folderId).toBe(sub);
    expect(result.files[0]).toMatchObject({ name: "q1 (1).txt", renamedFrom: "q1.txt" });
    // Not renamed: no name or renamedFrom, to keep rows small.
    expect(result.files[1]).toEqual({ path: paths[1], state: "queued", fileId: "file-2" });
  });

  it("fails the row of a directory without a request, and points at upload_dir", async () => {
    const stub = makeConsole();
    await write("folder/inner.txt");
    const a = await write("a.txt");

    const result = await run(
      uploadFilesInBulk({ bucketId: BUCKET, localPaths: [at("folder"), a] }, deps()),
      stub.layer,
    );

    expect(result.files.map((r) => r.state)).toEqual(["failed", "queued"]);
    expect(result.files[0]?.error).toMatchObject({ code: "local_path" });
    expect(result.files[0]?.error?.message).toMatch(/upload_dir/);
    expect(stub.attempts).toEqual(["a.txt"]);
  });

  it("sends a path named twice once, and reports the second as a duplicate", async () => {
    const stub = makeConsole();
    const a = await write("a.txt");

    const result = await run(
      uploadFilesInBulk(
        { bucketId: BUCKET, localPaths: [a, path.join(tmp, ".", "a.txt")] },
        deps(),
      ),
      stub.layer,
    );

    expect(stub.attempts).toHaveLength(1);
    expect(result.files.map((r) => r.state)).toEqual(["queued", "skipped"]);
    expect(result.files[1]?.error?.code).toBe("duplicate_path");
  });

  it("fails only the row Console refuses as too large, and keeps going", async () => {
    const stub = makeConsole({
      failUpload: {
        "big.bin": () =>
          new PayloadTooLargeError({ message: "Payload too large.", fileName: "big.bin" }),
      },
    });
    const paths = [await write("a.txt"), await write("big.bin"), await write("c.txt")];

    const result = await run(
      uploadFilesInBulk({ bucketId: BUCKET, localPaths: paths }, deps()),
      stub.layer,
    );

    expect(result.files.map((r) => r.state)).toEqual(["queued", "failed", "queued"]);
    expect(result.files[1]?.error?.code).toBe("payload_too_large");
    expect(result.stopped).toBeUndefined();
  });

  it("keeps the id of a file stored unreadable, so it can be deleted, and goes on", async () => {
    const stub = makeConsole({
      failUpload: {
        "odd.txt": () =>
          new UploadBindingStoredUnreadableError({
            message: "Stored but unreadable. Delete it.",
            fileId: "f-9",
            bucketId: "bucket-1",
          }),
      },
    });
    const paths = [await write("odd.txt"), await write("fine.txt")];

    const result = await run(
      uploadFilesInBulk({ bucketId: BUCKET, localPaths: paths }, deps()),
      stub.layer,
    );

    expect(result.files[0]).toMatchObject({
      state: "failed",
      fileId: "f-9",
      error: { code: "stored_unreadable" },
    });
    expect(result.files[1]?.state).toBe("queued");
  });

  it("after a full space, still tries smaller files, and fails larger ones without a request", async () => {
    // Console refuses when the space's use plus this upload passes the cap.
    const stub = makeConsole({ storageCap: 10 });
    const paths = [
      await write("a.txt", "1"),
      await write("big.txt", "x".repeat(100)),
      await write("bigger.txt", "x".repeat(200)),
      await write("same.txt", "x".repeat(100)),
      await write("small.txt", "22"),
    ];

    const result = await run(
      uploadFilesInBulk({ bucketId: BUCKET, localPaths: paths }, deps()),
      stub.layer,
    );

    expect(result.files.map((r) => [path.basename(r.path), r.state, r.error?.code])).toEqual([
      ["a.txt", "queued", undefined],
      ["big.txt", "failed", "quota_exceeded"],
      ["bigger.txt", "failed", "quota_exceeded"],
      ["same.txt", "failed", "quota_exceeded"],
      ["small.txt", "queued", undefined],
    ]);
    expect(result.files[1]?.error?.condition).toBe("storage_cap");
    expect(stub.attempts).toEqual(["a.txt", "big.txt", "small.txt"]);
    expect(result.stopped).toBeUndefined();
    expect(result.note).toMatch(/full for a file of 100 bytes/);
  });

  it("makes no upload request once a daily limit is known, and hands every file back", async () => {
    const stub = makeConsole({ statusOf: () => DAILY_LIMIT_STATUS });
    const paths = await Promise.all(["a.txt", "b.txt", "c.txt"].map((n) => write(n)));

    // One layer for both, as in the server: the block lives on the service instance.
    const result = await run(
      ConsoleStorageService.pipe(
        Effect.flatMap((s) => s.getFileStatus(BUCKET, FileId.make("file-0"))),
        Effect.zipRight(uploadFilesInBulk({ bucketId: BUCKET, localPaths: paths }, deps())),
      ),
      stub.layer,
    );

    expect(stub.attempts).toHaveLength(0);
    expect(result.files).toEqual([]);
    expect(result.summary.notSent).toBe(3);
    expect(result.stopped).toMatchObject({
      code: "upload_daily_funding_limit",
      condition: "daily_limit",
      retryAt: "2099-01-01T00:00:00.000Z",
    });
    // Strict: no folderId key at all for the bucket's root.
    expect(result.next).toStrictEqual([
      { tool: "upload_files", arguments: { bucketId: BUCKET, localPaths: paths } },
    ]);
    expect(result.note).toMatch(/resume at 2099-01-01T00:00:00.000Z/);
  });

  it("learns a daily limit that closes mid-batch from a queued file's status, and stops", async () => {
    const clock = testClock();
    // Console fails the second file and every later one for the daily cap.
    // Console has processed the first file; the cap closes on the second.
    const stub = makeConsole({
      statusOf: (nth) => (nth >= 2 ? DAILY_LIMIT_STATUS : { state: "completed" }),
      onUpload: () => clock.advance(4_000),
    });
    const paths = await Promise.all(
      ["a.txt", "b.txt", "c.txt", "d.txt", "e.txt"].map((n) => write(n)),
    );

    // One layer for the batch and the upload after it, as in the server.
    const [result, after] = await run(
      Effect.all([
        uploadFilesInBulk({ bucketId: BUCKET, localPaths: paths }, deps({ now: clock.now })),
        ConsoleStorageService.pipe(
          Effect.flatMap((s) => s.uploadFileToBucket(BUCKET, undefined, paths[2]!)),
          Effect.either,
        ),
      ]),
      stub.layer,
    );

    expect(stub.attempts).toEqual(["a.txt", "b.txt"]);
    expect(result.files.map((r) => [path.basename(r.path), r.state])).toEqual([
      ["a.txt", "queued"],
      ["b.txt", "failed"],
    ]);
    expect(result.files[1]?.error).toMatchObject({
      code: "upload_daily_funding_limit",
      condition: "daily_limit",
      retryAt: "2099-01-01T00:00:00.000Z",
    });
    expect(result.files[1]?.error?.guidance).toMatch(/daily funding limit/);
    expect(result.stopped).toMatchObject({
      condition: "daily_limit",
      retryAt: "2099-01-01T00:00:00.000Z",
    });
    expect(result.next?.[0]?.arguments).toMatchObject({ localPaths: paths.slice(2) });
    expect(result.note).toContain(
      "uploads resume at 2099-01-01T00:00:00.000Z. Do not send `next` before then.",
    );
    // The status read also set the block upload_file applies.
    expect(after._tag === "Left" && after.left._tag).toBe("UploadsPausedError");
  });

  it("on a daily limit with no resume time, fails that file and files as large, and goes on", async () => {
    const clock = testClock();
    // Console leaves retry_at off only when this one file needs more funding
    // than the account's whole daily limit (uploadFailure.ts): smaller files fit.
    const stub = makeConsole({
      statusOf: (nth) =>
        nth === 1
          ? {
              state: "failed",
              error: {
                code: "upload_daily_funding_limit",
                message: "Daily funding limit reached.",
              },
            }
          : { state: "queued" },
      onUpload: () => clock.advance(4_000),
    });
    const paths = [
      await write("big.bin", "x".repeat(100)),
      await write("s1.txt", "x".repeat(10)),
      await write("big2.bin", "x".repeat(100)),
      await write("s2.txt", "x".repeat(10)),
    ];

    const result = await run(
      uploadFilesInBulk({ bucketId: BUCKET, localPaths: paths }, deps({ now: clock.now })),
      stub.layer,
    );

    expect(stub.attempts).toEqual(["big.bin", "s1.txt", "s2.txt"]);
    expect(result.files.map((r) => [path.basename(r.path), r.state, r.error?.code])).toEqual([
      ["big.bin", "failed", "upload_daily_funding_limit"],
      ["s1.txt", "queued", undefined],
      ["big2.bin", "failed", "upload_daily_funding_limit"],
      ["s2.txt", "queued", undefined],
    ]);
    expect(result.files[2]?.error).toMatchObject({ condition: "daily_limit" });
    expect(result.files[2]?.error?.retryAt).toBeUndefined();
    expect(result.stopped).toBeUndefined();
    expect(result.next).toBeUndefined();
    expect(result.summary).toEqual({ queued: 2, failed: 2, skipped: 0, notSent: 0 });
    expect(result.note).toContain("needs more funding than this account's whole daily limit");
    expect(result.note).not.toMatch(/only after it resets/);
  });

  it("stops at a service-wide funding pause read from a queued file's status", async () => {
    const clock = testClock();
    const stub = makeConsole({
      statusOf: () => FUNDING_PAUSED_STATUS,
      onUpload: () => clock.advance(4_000),
    });
    const paths = await Promise.all(["a.txt", "b.txt", "c.txt"].map((n) => write(n)));

    const result = await run(
      uploadFilesInBulk({ bucketId: BUCKET, localPaths: paths }, deps({ now: clock.now })),
      stub.layer,
    );

    expect(stub.attempts).toEqual(["a.txt"]);
    expect(result.files[0]).toMatchObject({
      state: "failed",
      error: { code: "upload_funding_paused", condition: "funding_paused" },
    });
    expect(result.stopped).toMatchObject({
      condition: "funding_paused",
      retryAt: "2099-01-02T00:00:00.000Z",
    });
    expect(result.note).toMatch(/paused service-wide/);
    expect(result.summary.notSent).toBe(2);
  });

  it("learns a full space from a queued file's status, and holds back files as large", async () => {
    const clock = testClock();
    const stub = makeConsole({
      statusOf: (nth) => (nth === 1 ? STORAGE_CAP_STATUS : { state: "queued" }),
      onUpload: () => clock.advance(4_000),
    });
    const paths = [
      await write("a.txt", "x".repeat(50)),
      await write("b.txt", "x".repeat(60)),
      await write("c.txt", "x".repeat(10)),
    ];

    const result = await run(
      uploadFilesInBulk({ bucketId: BUCKET, localPaths: paths }, deps({ now: clock.now })),
      stub.layer,
    );

    expect(result.files.map((r) => [path.basename(r.path), r.state, r.error?.code])).toEqual([
      ["a.txt", "failed", "upload_cap_exceeded"],
      ["b.txt", "failed", "quota_exceeded"],
      ["c.txt", "queued", undefined],
    ]);
    expect(stub.attempts).toEqual(["a.txt", "c.txt"]);
  });

  it("reads a status at most once every three seconds, so small files cost few reads", async () => {
    const clock = testClock();
    const stub = makeConsole({ onUpload: () => clock.advance(1_000) });
    const paths = await Promise.all(["1", "2", "3", "4", "5", "6"].map((n) => write(`${n}.txt`)));

    await run(
      uploadFilesInBulk({ bucketId: BUCKET, localPaths: paths }, deps({ now: clock.now })),
      stub.layer,
    );

    // Before file 2 (t=1 s), the newest; before file 5 (t=4 s), the oldest not
    // yet settled. Nothing settles here, so that is file-1 again.
    expect(stub.statusReads).toEqual(["file-1", "file-1"]);
  });

  it("still reads the newest file while the oldest is slow, so a closed cap stops the batch", async () => {
    const clock = testClock();
    // A large first file still processing; the cap closes on every later one.
    const stub = makeConsole({
      statusOf: (nth) => (nth === 1 ? { state: "active" } : DAILY_LIMIT_STATUS),
      onUpload: () => clock.advance(4_000),
    });
    const paths = await Promise.all(
      ["a.txt", "b.txt", "c.txt", "d.txt", "e.txt"].map((n) => write(n)),
    );

    const result = await run(
      uploadFilesInBulk({ bucketId: BUCKET, localPaths: paths }, deps({ now: clock.now })),
      stub.layer,
    );

    // file-1 (newest), file-1 (oldest), file-3 (newest): failed, so the batch stops.
    expect(stub.statusReads).toEqual(["file-1", "file-1", "file-3"]);
    expect(stub.attempts).toEqual(["a.txt", "b.txt", "c.txt"]);
    expect(result.stopped).toMatchObject({ condition: "daily_limit" });
    expect(result.next?.[0]?.arguments).toMatchObject({ localPaths: paths.slice(3) });
  });

  it("alternates the newest and the oldest unsettled file, so a late failure is still read", async () => {
    const clock = testClock();
    // The big file fails only on its second read: Console failed it after the
    // next upload had started, so a newest-only read would never see it.
    const stub = makeConsole({
      statusOf: (nth, read) =>
        nth === 1 && read >= 2
          ? {
              state: "failed",
              error: {
                code: "upload_daily_funding_limit",
                message: "Daily funding limit reached.",
              },
            }
          : { state: "queued" },
      onUpload: () => clock.advance(4_000),
    });
    const paths = [
      await write("big.bin", "x".repeat(100)),
      await write("big2.bin", "x".repeat(100)),
      await write("big3.bin", "x".repeat(100)),
      await write("s.txt", "x".repeat(10)),
    ];

    const result = await run(
      uploadFilesInBulk({ bucketId: BUCKET, localPaths: paths }, deps({ now: clock.now })),
      stub.layer,
    );

    // Before big2, the newest (file-1); before big3, the oldest unsettled
    // (file-1 again, now failed). big3 costs no request and no time, so no read
    // is due before s.txt.
    expect(stub.statusReads).toEqual(["file-1", "file-1"]);
    expect(stub.attempts).toEqual(["big.bin", "big2.bin", "s.txt"]);
    expect(result.files.map((r) => [path.basename(r.path), r.state, r.error?.code])).toEqual([
      ["big.bin", "failed", "upload_daily_funding_limit"],
      ["big2.bin", "queued", undefined],
      ["big3.bin", "failed", "upload_daily_funding_limit"],
      ["s.txt", "queued", undefined],
    ]);
  });

  it("stops starting uploads past the time budget and hands the rest back as a call", async () => {
    const clock = testClock();
    const stub = makeConsole({
      onUpload: () => clock.advance(BULK_START_BUDGET_MS / 2 - 2_000),
    });
    const paths = await Promise.all(["a.txt", "b.txt", "c.txt", "d.txt"].map((n) => write(n)));

    const result = await run(
      uploadFilesInBulk({ bucketId: BUCKET, localPaths: paths }, deps({ now: clock.now })),
      stub.layer,
    );

    expect(result.files.map((r) => r.state)).toEqual(["queued", "queued", "queued"]);
    expect(result.summary.notSent).toBe(1);
    expect(result.next).toEqual([
      { tool: "upload_files", arguments: { bucketId: BUCKET, localPaths: [paths[3]] } },
    ]);
    expect(result.note).toMatch(/45 seconds/);
  });

  it("always starts the first file, even when the clock says the budget is gone", async () => {
    let reads = 0;
    // The start reads 0; every later read is past the budget.
    const now = () => (reads++ === 0 ? 0 : BULK_START_BUDGET_MS * 2);
    const stub = makeConsole();
    const paths = [await write("a.txt"), await write("b.txt")];

    const result = await run(
      uploadFilesInBulk({ bucketId: BUCKET, localPaths: paths }, deps({ now })),
      stub.layer,
    );

    expect(stub.attempts).toEqual(["a.txt"]);
    expect(result.summary.notSent).toBe(1);
  });

  it("stops at a 503 and hands back the refused file with the rest, policy included", async () => {
    const policy = derivedPolicy(STUB_CONFIG.baseUrl, BUCKET, FIXTURE_OWNER);
    const stub = makeConsole({
      failUpload: { "b.txt": () => new ConsoleApiError({ message: "HTTP 503", status: 503 }) },
    });
    const paths = await Promise.all(["a.txt", "b.txt", "c.txt"].map((n) => write(n)));

    const result = await run(
      uploadFilesInBulk({ bucketId: BUCKET, sealPolicyId: policy, localPaths: paths }, deps()),
      stub.layer,
    );

    expect(result.files.map((r) => r.state)).toEqual(["queued"]);
    expect(result.stopped?.code).toBe("http_503");
    expect(result.next).toEqual([
      {
        tool: "upload_files",
        arguments: { bucketId: BUCKET, localPaths: paths.slice(1), sealPolicyId: policy },
      },
    ]);
    expect(result.note).toMatch(/Wait a minute/);
  });

  it("waits out Console's per-key rate limit and goes on, inside the budget", async () => {
    const clock = testClock();
    const waits: number[] = [];
    const stub = makeConsole({
      failUpload: {
        "b.txt": () =>
          new ConsoleApiError({
            message: "Rate limit exceeded.",
            status: 429,
            retryAfterSeconds: 5,
          }),
      },
    });
    const paths = await Promise.all(["a.txt", "b.txt", "c.txt"].map((n) => write(n)));
    const sleep = (ms: number) =>
      Effect.sync(() => {
        waits.push(ms);
        clock.advance(ms);
      });

    const result = await run(
      uploadFilesInBulk({ bucketId: BUCKET, localPaths: paths }, deps({ now: clock.now, sleep })),
      stub.layer,
    );

    expect(waits).toEqual([5_000]);
    expect(stub.attempts).toEqual(["a.txt", "b.txt", "b.txt", "c.txt"]);
    expect(result.files.map((r) => r.state)).toEqual(["queued", "queued", "queued"]);
    expect(result.stopped).toBeUndefined();
  });

  it("stops at a rate limit that would outlast the budget, and says when to send the rest", async () => {
    const waits: number[] = [];
    const stub = makeConsole({
      failUpload: {
        "b.txt": () =>
          new ConsoleApiError({
            message: "Rate limit exceeded.",
            status: 429,
            retryAfterSeconds: 60,
          }),
      },
    });
    const paths = await Promise.all(["a.txt", "b.txt", "c.txt"].map((n) => write(n)));
    const sleep = (ms: number) => Effect.sync(() => void waits.push(ms));

    const before = Date.now();
    const result = await run(
      uploadFilesInBulk({ bucketId: BUCKET, localPaths: paths }, deps({ sleep })),
      stub.layer,
    );

    expect(waits).toEqual([]);
    expect(result.stopped).toMatchObject({ code: "rate_limited", condition: "transient" });
    expect(Date.parse(result.stopped?.retryAt ?? "")).toBeGreaterThanOrEqual(before + 59_000);
    expect(result.next?.[0]?.arguments).toMatchObject({ localPaths: paths.slice(1) });
    expect(result.note).toMatch(/until/);
  });

  it("keeps a row for a file that got no answer, says it may be stored, and stops", async () => {
    // As the raw upload's transport failure raises it (consoleApiClient.upload.test.ts).
    const stub = makeConsole({
      failUpload: {
        "b.txt": () => new ConsoleApiError({ message: "Multipart upload failed", noAnswer: true }),
      },
    });
    const paths = await Promise.all(["a.txt", "b.txt", "c.txt"].map((n) => write(n)));

    const result = await run(
      uploadFilesInBulk({ bucketId: BUCKET, localPaths: paths }, deps()),
      stub.layer,
    );

    expect(result.files.map((r) => r.state)).toEqual(["queued", "failed"]);
    expect(result.files[1]?.error?.code).toBe("upload_unconfirmed");
    expect(result.files[1]?.error?.message).toContain("Multipart upload failed");
    expect(result.files[1]?.error?.message).toMatch(/may have stored it.*list_files/s);
    expect(result.stopped).toMatchObject({ code: "upload_unconfirmed" });
    expect(result.note).toMatch(/check list_files for it before sending it again/);
    expect(result.note).toMatch(/Wait a minute, then send `next` once/);
    expect(result.next?.[0]?.arguments).toMatchObject({ localPaths: [paths[2]] });
  });

  it.each([
    [
      "upload_unconfirmed",
      {
        failUpload: {
          "b.txt": () =>
            new ConsoleApiError({ message: "Multipart upload failed", noAnswer: true }),
        },
      },
    ],
    ["internal_error", { dieUpload: { "b.txt": new RangeError("Invalid time value") } }],
  ])(
    "does not mention `next` when a stop with %s on the last file leaves none",
    async (code, opts) => {
      const stub = makeConsole(opts);
      const paths = await Promise.all(["a.txt", "b.txt"].map((n) => write(n)));

      const result = await run(
        uploadFilesInBulk({ bucketId: BUCKET, localPaths: paths }, deps()),
        stub.layer,
      );

      expect(result.stopped).toMatchObject({ code });
      expect(result.next).toBeUndefined();
      expect(result.note).not.toMatch(/`next`/);
    },
  );

  it("does not mention `next` when a daily-limit stop leaves only a duplicate behind", async () => {
    const stub = makeConsole({ statusOf: () => DAILY_LIMIT_STATUS });
    const a = await write("a.txt");

    const result = await run(
      uploadFilesInBulk({ bucketId: BUCKET, localPaths: [a, a] }, deps()),
      stub.layer,
    );

    expect(result.stopped).toMatchObject({ condition: "daily_limit" });
    expect(result.files.map((r) => r.state)).toEqual(["failed", "skipped"]);
    expect(result.next).toBeUndefined();
    expect(result.note).toMatch(/uploads resume at/);
    expect(result.note).not.toMatch(/`next`/);
  });

  it("stops at a refusal raised before the upload request, and hands the file back", async () => {
    // pathSegment's refusal: no status, but nothing was sent, so not unconfirmed.
    const stub = makeConsole({
      failUpload: {
        "b.txt": () => new ConsoleApiError({ message: '"" is not a valid Console id.' }),
      },
    });
    const paths = await Promise.all(["a.txt", "b.txt", "c.txt"].map((n) => write(n)));

    const result = await run(
      uploadFilesInBulk({ bucketId: BUCKET, localPaths: paths }, deps()),
      stub.layer,
    );

    expect(result.files.map((r) => r.state)).toEqual(["queued"]);
    expect(result.stopped?.code).toBe("upload_failed");
    expect(result.note).toMatch(/Fix that before sending `next`/);
    expect(result.next?.[0]?.arguments).toMatchObject({ localPaths: paths.slice(1) });
  });

  it("survives a Retry-After too large to be a time, and keeps the accepted rows", async () => {
    const stub = makeConsole({
      failUpload: {
        "b.txt": () =>
          new ConsoleApiError({
            message: "Rate limit exceeded.",
            code: "rate_limited",
            status: 429,
            retryAfterSeconds: Number("99999999999999999999"),
          }),
      },
    });
    const paths = await Promise.all(["a.txt", "b.txt"].map((n) => write(n)));

    const result = await run(
      uploadFilesInBulk({ bucketId: BUCKET, localPaths: paths }, deps()),
      stub.layer,
    );

    expect(result.files).toEqual([{ path: paths[0], state: "queued", fileId: "file-1" }]);
    expect(result.stopped).toMatchObject({ code: "rate_limited" });
    expect(result.stopped?.retryAt).toBeUndefined();
    expect(result.next?.[0]?.arguments).toMatchObject({ localPaths: [paths[1]] });
  });

  it("turns an unexpected defect into a row and a stop, keeping the accepted rows", async () => {
    const stub = makeConsole({ dieUpload: { "b.txt": new RangeError("Invalid time value") } });
    const paths = await Promise.all(["a.txt", "b.txt", "c.txt"].map((n) => write(n)));

    const result = await run(
      uploadFilesInBulk({ bucketId: BUCKET, localPaths: paths }, deps()),
      stub.layer,
    );

    expect(result.files.map((r) => [r.path, r.state, r.error?.code])).toEqual([
      [paths[0], "queued", undefined],
      [paths[1], "failed", "internal_error"],
    ]);
    expect(result.files[1]?.error?.message).toMatch(/Invalid time value.*list_files/s);
    expect(result.stopped).toMatchObject({ code: "internal_error" });
    expect(result.note).toMatch(/unexpected error/);
    expect(result.next?.[0]?.arguments).toMatchObject({ localPaths: [paths[2]] });
    // The defect goes to the server's log too, as a failed tool call's would.
    const logged = vi.mocked(console.error).mock.calls.flat().map(String);
    expect(logged).toContain("[console-mcp ERROR] A bulk upload stopped at an unexpected error:");
    expect(logged).toContain("RangeError: Invalid time value");
  });

  it("fails, not hands back, a file a defect hits before its upload, so `next` cannot loop", async () => {
    const stub = makeConsole();
    const paths = await Promise.all(["a.txt", "b.txt", "c.txt"].map((n) => write(n)));
    const base = deps();
    // Tied to that one file: every call that reaches it dies the same way.
    const resolvePath = (p: string) =>
      p === paths[1] ? Effect.die(new Error("resolver bug")) : base.resolvePath(p);

    const first = await run(
      uploadFilesInBulk({ bucketId: BUCKET, localPaths: paths }, { ...base, resolvePath }),
      stub.layer,
    );

    expect(stub.attempts).toEqual(["a.txt"]);
    expect(first.files.map((r) => [r.path, r.state, r.error?.code])).toEqual([
      [paths[0], "queued", undefined],
      [paths[1], "failed", "internal_error"],
    ]);
    expect(first.files[1]?.error?.message).toMatch(/resolver bug.*not sent/s);
    expect(first.stopped).toMatchObject({ code: "internal_error" });
    expect(first.next?.[0]?.arguments).toMatchObject({ localPaths: [paths[2]] });
    expect(first.summary.notSent).toBe(1);

    // Sending `next` as given finishes the rest instead of meeting the defect again.
    const second = await sendAsGiven(first.next![0]!, stub.layer, { resolvePath });
    expect(second.stopped).toBeUndefined();
    expect(second.next).toBeUndefined();
    expect(stub.attempts).toEqual(["a.txt", "c.txt"]);
  });

  it("stops when Console cannot be reached, and hands the file back: nothing was sent", async () => {
    const stub = makeConsole({ failBucketReadAfter: 1, bucketReadFailure: transportError });
    const paths = await Promise.all(["a.txt", "b.txt"].map((n) => write(n)));

    const result = await run(
      uploadFilesInBulk({ bucketId: BUCKET, localPaths: paths }, deps()),
      stub.layer,
    );

    expect(result.files.map((r) => r.state)).toEqual(["queued"]);
    expect(result.stopped).toMatchObject({ code: "console_unreachable" });
    expect(result.next?.[0]?.arguments).toMatchObject({ localPaths: [paths[1]] });
    expect(result.note).toMatch(/Wait a minute/);
  });

  it("refuses a path given two names in `names`, before any request", async () => {
    const stub = makeConsole();
    const paths = [await write("a.txt")];

    const outcome = await run(
      Effect.either(
        uploadFilesInBulk(
          {
            bucketId: BUCKET,
            localPaths: paths,
            names: [
              { localPath: paths[0]!, name: "x.txt" },
              { localPath: paths[0]!, name: "y.txt" },
            ],
          },
          deps(),
        ),
      ),
      stub.layer,
    );

    expect(outcome._tag === "Left" && outcome.left.message).toMatch(/given two names/);
    expect(stub.attempts).toHaveLength(0);
  });

  it("stores a file under the name `names` gives it", async () => {
    const stub = makeConsole();
    const paths = [await write("a.txt"), await write("b.txt")];

    const result = await run(
      uploadFilesInBulk(
        {
          bucketId: BUCKET,
          localPaths: paths,
          names: [{ localPath: paths[1]!, name: "kept.txt" }],
        },
        deps(),
      ),
      stub.layer,
    );

    expect(stub.uploads.map((u) => u.name)).toEqual(["a.txt", "kept.txt"]);
    expect(result.files.map((r) => r.state)).toEqual(["queued", "queued"]);
  });

  it("refuses a `names` entry for a path not in localPaths, before any request", async () => {
    const stub = makeConsole();
    const paths = [await write("a.txt")];

    const outcome = await run(
      Effect.either(
        uploadFilesInBulk(
          { bucketId: BUCKET, localPaths: paths, names: [{ localPath: at("b.txt"), name: "x" }] },
          deps(),
        ),
      ),
      stub.layer,
    );

    expect(outcome._tag === "Left" && outcome.left.message).toMatch(/not in localPaths/);
    expect(stub.attempts).toHaveLength(0);
  });

  it(`refuses more than ${MAX_UPLOAD_FILES_PATHS} paths before any request`, async () => {
    const stub = makeConsole();
    const many = Array.from({ length: MAX_UPLOAD_FILES_PATHS + 1 }, (_, i) => at(`${i}.txt`));

    const outcome = await run(
      Effect.either(uploadFilesInBulk({ bucketId: BUCKET, localPaths: many }, deps())),
      stub.layer,
    );

    expect(outcome._tag).toBe("Left");
    expect(stub.attempts).toHaveLength(0);
  });
});

describe("upload_dir", () => {
  it("uploads a directory's own files and leaves a subdirectory alone unless asked", async () => {
    const stub = makeConsole();
    await write("site/index.html");
    await write("site/style.css");
    await write("site/img/logo.png");

    const result = await run(
      uploadDirectory(dir("site", { recursive: false }), deps()),
      stub.layer,
    );

    expect(stub.uploads.map((u) => [u.name, u.folderId])).toEqual([
      ["index.html", undefined],
      ["style.css", undefined],
    ]);
    expect(result.files.map((r) => r.path)).toEqual(["index.html", "style.css"]);
    expect(stub.creates).toHaveLength(0);
    expect(result.skippedEntries).toEqual([{ path: "img", reason: "not_recursive" }]);
  });

  it("mirrors two nested levels into a matching subfolder tree", async () => {
    const stub = makeConsole();
    await write("proj/readme.txt");
    await write("proj/docs/guide.txt");
    await write("proj/docs/api/ref.txt");

    const result = await run(uploadDirectory(dir("proj"), deps()), stub.layer);

    const docs = stub.folderNamed(ROOT, "docs")!;
    const api = stub.folderNamed(docs.id, "api")!;
    expect(stub.storedIn(ROOT)).toEqual(["readme.txt"]);
    expect(stub.storedIn(docs.id)).toEqual(["guide.txt"]);
    expect(stub.storedIn(api.id)).toEqual(["ref.txt"]);
    expect(result.folders?.map((f) => [f.path, f.state])).toEqual([
      ["docs", "created"],
      ["docs/api", "created"],
    ]);
    expect(result.files.map((r) => [r.path, r.state])).toEqual([
      ["readme.txt", "queued"],
      ["docs/guide.txt", "queued"],
      ["docs/api/ref.txt", "queued"],
    ]);
  });

  it("does not duplicate subfolders on a second run; files take the next free suffix", async () => {
    const stub = makeConsole();
    await write("proj/readme.txt");
    await write("proj/docs/guide.txt");
    await write("proj/docs/api/ref.txt");

    await run(uploadDirectory(dir("proj"), deps()), stub.layer);
    const second = await run(uploadDirectory(dir("proj"), deps()), stub.layer);

    expect(stub.creates).toHaveLength(2);
    expect(second.folders?.map((f) => f.state)).toEqual(["existing", "existing"]);
    expect(stub.storedIn(stub.folderNamed(ROOT, "docs")!.id)).toEqual([
      "guide.txt",
      "guide (1).txt",
    ]);
    expect(second.files.find((r) => r.path === "docs/guide.txt")).toMatchObject({
      name: "guide (1).txt",
      renamedFrom: "guide.txt",
    });
  });

  it("on today's Console, a name repeated at another level takes a suffix on the first run", async () => {
    const stub = makeConsole();
    await write("proj/README.md");
    await write("proj/docs/README.md");

    const result = await run(uploadDirectory(dir("proj"), deps()), stub.layer);

    expect(result.files.map((r) => [r.path, r.name])).toEqual([
      ["README.md", undefined],
      ["docs/README.md", "README (1).md"],
    ]);
  });

  it("once Console keeps names per folder, the same tree needs no suffix", async () => {
    const stub = makeConsole({ fileNames: "folder" });
    await write("proj/README.md");
    await write("proj/docs/README.md");

    const result = await run(uploadDirectory(dir("proj"), deps()), stub.layer);

    expect(result.files.every((r) => r.name === undefined)).toBe(true);
  });

  it("matches an existing subfolder whatever its case, across pages of the folder list", async () => {
    const stub = makeConsole({ pageSize: 1 });
    stub.addFolder(ROOT, "Alpha");
    stub.addFolder(ROOT, "Reports");
    await write("dir/reports/q.txt");

    const result = await run(uploadDirectory(dir("dir"), deps()), stub.layer);

    expect(stub.creates).toHaveLength(2);
    const reports = stub.folderNamed(ROOT, "Reports")!;
    expect(stub.storedIn(reports.id)).toEqual(["q.txt"]);
    expect(result.folders?.[0]).toMatchObject({ state: "existing", folderId: reports.id });
  });

  it("reports a subdirectory whose name a file already holds; no flattening; siblings go on", async () => {
    const stub = makeConsole();
    stub.addFile(ROOT, "notes");
    await write("dir/notes/n.txt");
    await write("dir/other/o.txt");

    const result = await run(uploadDirectory(dir("dir"), deps()), stub.layer);

    expect(result.folders?.[0]).toMatchObject({
      path: "notes",
      state: "failed",
      filesNotUploaded: 1,
      error: { code: "folder_name_conflict" },
    });
    expect(result.folders?.[1]).toMatchObject({ path: "other", state: "created" });
    expect(stub.uploads.map((u) => u.name)).toEqual(["o.txt"]);
  });

  it("never sends a subdirectory's files to the parent when the folder list is refused", async () => {
    const stub = makeConsole({
      failList: () =>
        new ConsoleApiError({ message: "Bad request.", code: "bad_request", status: 400 }),
    });
    await write("dir/top.txt");
    await write("dir/sub/s.txt");

    const result = await run(uploadDirectory(dir("dir"), deps()), stub.layer);

    expect(stub.uploads.map((u) => u.name)).toEqual(["top.txt"]);
    expect(result.folders?.[0]).toMatchObject({
      path: "sub",
      state: "failed",
      filesNotUploaded: 1,
    });
  });

  it("hands a subtree back when Console fails the folder list, and stops", async () => {
    const stub = makeConsole({
      failList: () => new ConsoleApiError({ message: "HTTP 502", status: 502 }),
    });
    await write("dir/top.txt");
    await write("dir/sub/s.txt");

    const result = await run(uploadDirectory(dir("dir"), deps()), stub.layer);

    expect(stub.uploads.map((u) => u.name)).toEqual(["top.txt"]);
    expect(result.stopped?.code).toBe("http_502");
    expect(result.next).toEqual([subtree(at("dir", "sub"))]);
    expect(result.summary.notSent).toBe(1);
  });

  it.each([
    ["root read", { bucketRead: 2 }],
    ["folder list", { list: 2 }],
    ["folder create", { create: 2 }],
  ] as const)("waits out a rate-limited %s, then mirrors as usual", async (_label, limited) => {
    const clock = testClock();
    const waits: number[] = [];
    const stub = makeConsole({ rateLimitOnce: { ...limited } });
    await write("dir/sub/s.txt");
    const sleep = (ms: number) =>
      Effect.sync(() => {
        waits.push(ms);
        clock.advance(ms);
      });

    const result = await run(
      uploadDirectory(dir("dir"), deps({ now: clock.now, sleep })),
      stub.layer,
    );

    expect(waits).toEqual([2_000]);
    expect(result.folders?.[0]).toMatchObject({ path: "sub", state: "created" });
    expect(stub.uploads.map((u) => u.name)).toEqual(["s.txt"]);
    expect(result.stopped).toBeUndefined();
  });

  it("waits out a rate-limited re-read after a name conflict, and reuses the subfolder", async () => {
    const waits: number[] = [];
    const stub = makeConsole({ raceFolder: "docs", rateLimitOnce: { relist: 1 } });
    await write("dir/docs/d.txt");
    const sleep = (ms: number) => Effect.sync(() => void waits.push(ms));

    const result = await run(uploadDirectory(dir("dir"), deps({ sleep })), stub.layer);

    expect(waits).toEqual([1_000]);
    expect(result.folders?.[0]).toMatchObject({ state: "existing", folderId: "raced-1" });
  });

  it("reuses a subfolder another writer made between the list and the create", async () => {
    const stub = makeConsole({ raceFolder: "Docs" });
    await write("dir/docs/d.txt");

    const result = await run(uploadDirectory(dir("dir"), deps()), stub.layer);

    expect(result.folders?.[0]).toMatchObject({ state: "existing", folderId: "raced-1" });
    expect(stub.storedIn("raced-1")).toEqual(["d.txt"]);
  });

  it("does not follow a link to a directory", async () => {
    const stub = makeConsole();
    await write("elsewhere/secret.txt");
    await write("dir/plain.txt");
    // A junction on Windows: a directory link that needs no elevated rights.
    await fs.symlink(
      at("elsewhere"),
      at("dir", "linked"),
      process.platform === "win32" ? "junction" : "dir",
    );

    const result = await run(uploadDirectory(dir("dir"), deps()), stub.layer);

    expect(stub.uploads.map((u) => u.name)).toEqual(["plain.txt"]);
    expect(stub.creates).toHaveLength(0);
    expect(result.skippedEntries).toEqual([{ path: "linked", reason: "symlinked_directory" }]);
  });

  it("refuses a walked link to a file outside the allowed folders, on its own row", async (ctx) => {
    const stub = makeConsole();
    await write("dir/plain.txt");
    const outsideDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "bulk-outside-")));
    try {
      await fs.writeFile(path.join(outsideDir, "secret.txt"), "s");
      try {
        await fs.symlink(path.join(outsideDir, "secret.txt"), at("dir", "leak.txt"), "file");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EPERM") return ctx.skip();
        throw error;
      }

      const result = await run(uploadDirectory(dir("dir"), deps()), stub.layer);

      expect(stub.uploads.map((u) => u.name)).toEqual(["plain.txt"]);
      expect(result.files.find((r) => r.path === "leak.txt")).toMatchObject({
        state: "failed",
        error: { code: "local_path" },
      });
    } finally {
      await fs.rm(outsideDir, { recursive: true, force: true });
    }
  });

  it("stores a linked file once, under its own name, when the link sorts before it", async (ctx) => {
    const stub = makeConsole();
    await write("dir/real.txt");
    try {
      await fs.symlink(at("dir", "real.txt"), at("dir", "alias.txt"), "file");
    } catch (error) {
      // Windows without Developer Mode cannot make a file link; the mocked
      // listing in bulkUploadFolderNames.test.ts covers this there.
      if ((error as NodeJS.ErrnoException).code === "EPERM") return ctx.skip();
      throw error;
    }

    const result = await run(uploadDirectory(dir("dir"), deps()), stub.layer);

    expect(stub.uploads.map((u) => u.name)).toEqual(["real.txt"]);
    expect(result.files.map((r) => [r.path, r.state])).toEqual([
      ["real.txt", "queued"],
      ["alias.txt", "skipped"],
    ]);
  });

  it("stops creating subfolders at the folder limit, and still uploads where it can", async () => {
    const stub = makeConsole({ folderCapAfter: 1 });
    await write("dir/top.txt");
    await write("dir/a/a.txt");
    await write("dir/b/b.txt");
    await write("dir/c/c.txt");

    const result = await run(uploadDirectory(dir("dir"), deps()), stub.layer);

    expect(result.folders?.map((f) => [f.path, f.state, f.error?.code])).toEqual([
      ["a", "created", undefined],
      ["b", "failed", "folder_cap"],
      ["c", "skipped", "folder_cap"],
    ]);
    expect(stub.uploads.map((u) => u.name)).toEqual(["top.txt", "a.txt"]);
  });

  it("after the folder limit, still uploads into a subfolder that already exists", async () => {
    const stub = makeConsole({ folderCapAfter: 0 });
    stub.addFolder(ROOT, "c");
    await write("dir/top.txt");
    await write("dir/b/b.txt");
    await write("dir/c/c.txt");
    await write("dir/c/d/d.txt");
    await write("dir/e/e.txt");

    const result = await run(uploadDirectory(dir("dir"), deps()), stub.layer);

    const c = stub.folderNamed(ROOT, "c")!;
    expect(result.folders?.map((f) => [f.path, f.state, f.error?.code])).toEqual([
      ["b", "failed", "folder_cap"],
      ["c", "existing", undefined],
      ["c/d", "skipped", "folder_cap"],
      ["e", "skipped", "folder_cap"],
    ]);
    expect(stub.uploads.map((u) => [u.name, u.folderId])).toEqual([
      ["top.txt", undefined],
      ["c.txt", c.id],
    ]);
    // No subfolder was made: the one there is the one the test put there.
    expect(stub.creates).toEqual([{ parent: ROOT, name: "c" }]);
  });

  it("hands back a non-recursive subtree as non-recursive, so `next` uploads no more", async () => {
    // The root read answers 429 with a wait past the budget, before the subfolder is made.
    const stub = makeConsole({ rateLimitOnce: { bucketRead: 600 } });
    await write("dir/top.txt");
    await write("dir/excluded/secret-ish.txt");

    const first = await run(
      uploadDirectory(dir("dir", { recursive: false, asSubfolder: true }), deps()),
      stub.layer,
    );

    expect(first.skippedEntries).toEqual([{ path: "dir/excluded", reason: "not_recursive" }]);
    expect(first.next).toEqual([subtree(at("dir"), undefined, false)]);

    await sendAsGiven(first.next![0]!, stub.layer);
    expect(stub.uploads.map((u) => u.name)).toEqual(["top.txt"]);
  });

  it("hands the subtrees back when Console cannot be reached for the folder list", async () => {
    const stub = makeConsole({ failList: transportError });
    await write("dir/top.txt");
    await write("dir/a/a.txt");
    await write("dir/b/b.txt");

    const result = await run(uploadDirectory(dir("dir"), deps()), stub.layer);

    // A network failure is not a refusal of subfolders: nothing is reported as
    // not uploaded, and both subtrees come back in `next`.
    expect(result.folders).toBeUndefined();
    expect(result.stopped).toMatchObject({ code: "console_unreachable" });
    expect(result.next).toEqual([subtree(at("dir", "a")), subtree(at("dir", "b"))]);
    expect(result.summary.notSent).toBe(2);
  });

  it("fails the subfolder a defect hits, stops, and hands back only the rest", async () => {
    const stub = makeConsole({ dieList: new Error("unexpected") });
    await write("dir/top.txt");
    await write("dir/sub/s.txt");
    await write("dir/z/z.txt");

    const result = await run(uploadDirectory(dir("dir"), deps()), stub.layer);

    expect(result.files).toEqual([{ path: "top.txt", state: "queued", fileId: "file-1" }]);
    // Handed back, the same subtree would meet the same defect on every `next`.
    expect(result.folders).toEqual([
      {
        path: "sub",
        state: "failed",
        filesNotUploaded: 1,
        error: expect.objectContaining({ code: "internal_error" }),
      },
    ]);
    expect(result.stopped).toMatchObject({ code: "internal_error" });
    expect(result.next).toEqual([subtree(at("dir", "z"))]);
    expect(result.summary.notSent).toBe(1);
  });

  it(
    `accepts a tree with exactly ${MAX_DIR_FOLDERS} subdirectories`,
    { timeout: 60_000 },
    async () => {
      const stub = makeConsole();
      await write("dirs/top.txt");
      await Promise.all(
        Array.from({ length: MAX_DIR_FOLDERS }, (_, i) =>
          fs.mkdir(at("dirs", `d${i}`), { recursive: true }),
        ),
      );

      const result = await run(uploadDirectory(dir("dirs"), deps()), stub.layer);

      expect(result.summary.queued).toBe(1);
      expect(result.folders).toHaveLength(MAX_DIR_FOLDERS);
    },
  );

  it(`refuses a tree with more than ${MAX_DIR_FOLDERS} subdirectories before any request`, async () => {
    const stub = makeConsole();
    await write("dirs/top.txt");
    await Promise.all(
      Array.from({ length: MAX_DIR_FOLDERS + 1 }, (_, i) =>
        fs.mkdir(at("dirs", `d${i}`), { recursive: true }),
      ),
    );

    const outcome = await run(Effect.either(uploadDirectory(dir("dirs"), deps())), stub.layer);

    expect(outcome._tag === "Left" && outcome.left.message).toMatch(
      new RegExp(`more than ${MAX_DIR_FOLDERS} subdirectories`),
    );
    expect(stub.attempts).toHaveLength(0);
    expect(stub.lists()).toBe(0);

    // Without recursive the subdirectories are only skipped, so they do not count.
    const flat = await run(uploadDirectory(dir("dirs", { recursive: false }), deps()), stub.layer);
    expect(flat.summary.queued).toBe(1);
  });

  it("skips a link whose target is hidden or a credential name, wherever it points", async (ctx) => {
    const stub = makeConsole();
    await write("dir/.env", "SECRET=1");
    await write(".ssh/config", "Host x");
    await write("keys/id_ed25519", "key");
    await write("shared/ok.txt", "fine");
    await write("dir/visible.txt");
    const links: [string, string][] = [
      ["notes.txt", at("dir", ".env")],
      ["cfg.txt", at(".ssh", "config")],
      ["k.txt", at("keys", "id_ed25519")],
      ["ok-link.txt", at("shared", "ok.txt")],
    ];
    try {
      for (const [name, target] of links) await fs.symlink(target, at("dir", name), "file");
    } catch (error) {
      // Windows without Developer Mode cannot make a file link;
      // bulkUploadLinks.test.ts covers the same tree there with a mocked listing.
      if ((error as NodeJS.ErrnoException).code === "EPERM") return ctx.skip();
      throw error;
    }

    const result = await run(uploadDirectory(dir("dir"), deps()), stub.layer);

    expect(stub.uploads.map((u) => u.name)).toEqual(["visible.txt", "ok-link.txt"]);
    expect(result.skippedEntries).toEqual([
      { path: ".env", reason: "hidden" },
      { path: "cfg.txt", reason: "hidden" },
      { path: "k.txt", reason: "sensitive" },
      { path: "notes.txt", reason: "hidden" },
    ]);
  });

  it("skips hidden entries, credential names and system files, and says so", async () => {
    const stub = makeConsole();
    await write("dir/.env", "SECRET=1");
    await write("dir/.git/config");
    await write("dir/id_rsa", "key");
    await write("dir/Thumbs.db");
    await write("dir/desktop.ini");
    await write("dir/visible.txt");

    const result = await run(uploadDirectory(dir("dir"), deps()), stub.layer);

    expect(stub.uploads.map((u) => u.name)).toEqual(["visible.txt"]);
    expect(stub.creates).toHaveLength(0);
    expect(result.skippedEntries).toEqual([
      { path: ".env", reason: "hidden" },
      { path: ".git", reason: "hidden" },
      { path: "Thumbs.db", reason: "system" },
      { path: "desktop.ini", reason: "system" },
      { path: "id_rsa", reason: "sensitive" },
    ]);
  });

  it("gives a pre-folders bucket its root with the first upload, then mirrors below it", async () => {
    const stub = makeConsole({ rootFolderId: null });
    await write("dir/top.txt");
    await write("dir/sub/s.txt");

    const result = await run(uploadDirectory(dir("dir"), deps()), stub.layer);

    expect(stub.folderNamed(ROOT, "sub")).toBeDefined();
    expect(result.files.map((r) => r.state)).toEqual(["queued", "queued"]);
  });

  it("keeps the rows of accepted files when the bucket read fails, and hands the rest back", async () => {
    const stub = makeConsole({ failBucketReadAfter: 1 });
    await write("dir/top.txt");
    await write("dir/sub/s.txt");

    const result = await run(uploadDirectory(dir("dir"), deps()), stub.layer);

    expect(result.files).toEqual([{ path: "top.txt", state: "queued", fileId: "file-1" }]);
    expect(result.stopped?.code).toBe("http_503");
    expect(result.next).toEqual([subtree(at("dir", "sub"))]);
  });

  it("uploads the directory itself as a subfolder with asSubfolder", async () => {
    const stub = makeConsole();
    await write("site/index.html");
    await write("site/css/a.css");

    const result = await run(
      uploadDirectory(dir("site", { asSubfolder: true }), deps()),
      stub.layer,
    );

    const site = stub.folderNamed(ROOT, "site")!;
    expect(stub.storedIn(site.id)).toEqual(["index.html"]);
    expect(stub.storedIn(stub.folderNamed(site.id, "css")!.id)).toEqual(["a.css"]);
    expect(result.files.map((r) => r.path)).toEqual(["site/index.html", "site/css/a.css"]);
  });

  it("puts folder requests under the budget, even when the top directory has no files", async () => {
    const clock = testClock();
    const stub = makeConsole({ onFolderRequest: () => clock.advance(10_000) });
    for (const name of ["a", "b", "c", "d", "e", "f"]) await write(`dir/${name}/${name}.txt`);

    const result = await run(uploadDirectory(dir("dir"), deps({ now: clock.now })), stub.layer);

    // The list and a's create (20 s), b (30 s), c (40 s), d (50 s); then nothing starts.
    expect(stub.creates.map((c) => c.name)).toEqual(["a", "b", "c", "d"]);
    expect(stub.uploads.map((u) => u.name)).toEqual(["a.txt", "b.txt", "c.txt"]);
    const d = stub.folderNamed(ROOT, "d")!;
    expect(result.next).toEqual([
      {
        tool: "upload_files",
        arguments: { bucketId: BUCKET, localPaths: [at("dir", "d", "d.txt")], folderId: d.id },
      },
      subtree(at("dir", "e")),
      subtree(at("dir", "f")),
    ]);
    expect(result.summary.notSent).toBe(3);
  });

  it("makes no request for a subtree once the budget is spent, not even the root read", async () => {
    const clock = testClock();
    const stub = makeConsole({ onUpload: () => clock.advance(30_000) });
    await write("dir/a.txt");
    await write("dir/b.txt");
    await write("dir/sub/s.txt");

    const result = await run(uploadDirectory(dir("dir"), deps({ now: clock.now })), stub.layer);

    // One bucket read per upload (the policy check), none for the subtree.
    expect(stub.attempts).toEqual(["a.txt", "b.txt"]);
    expect(stub.bucketReads()).toBe(2);
    expect(stub.lists()).toBe(0);
    expect(result.next).toEqual([subtree(at("dir", "sub"))]);
  });

  it("starts no create after a folder list that spent the budget", async () => {
    const clock = testClock();
    const stub = makeConsole({ onFolderRequest: () => clock.advance(50_000) });
    await write("dir/a/a.txt");

    const result = await run(uploadDirectory(dir("dir"), deps({ now: clock.now })), stub.layer);

    expect(stub.lists()).toBe(1);
    expect(stub.creates).toHaveLength(0);
    expect(result.next).toEqual([subtree(at("dir", "a"))]);
  });

  it("starts no folder list after a bucket read that spent the budget", async () => {
    const clock = testClock();
    const stub = makeConsole({ onBucketRead: () => clock.advance(50_000) });
    await write("dir/a/a.txt");

    const result = await run(uploadDirectory(dir("dir"), deps({ now: clock.now })), stub.layer);

    expect(stub.lists()).toBe(0);
    expect(result.next).toEqual([subtree(at("dir", "a"))]);
  });

  it("finishes a tree when the calls in next are sent as given, with nothing twice", async () => {
    const clock = testClock();
    const stub = makeConsole({ onUpload: () => clock.advance(20_000) });
    await write("tree/a.txt");
    await write("tree/b.txt");
    await write("tree/c.txt");
    await write("tree/docs/d.txt");
    await write("tree/docs/api/e.txt");
    await write("tree/img/f.png");

    const send = (call: BulkNextCall) => {
      clock.advance(-clock.now());
      const folderId =
        call.arguments.folderId !== undefined ? FolderId.make(call.arguments.folderId) : undefined;
      const effect: Effect.Effect<
        BulkUploadResult,
        unknown,
        ConsoleStorageService | ConsoleApiClient
      > =
        call.tool === "upload_files"
          ? uploadFilesInBulk(
              {
                bucketId: BucketId.make(call.arguments.bucketId),
                localPaths: call.arguments.localPaths,
                folderId,
              },
              deps({ now: clock.now }),
            )
          : uploadDirectory(
              {
                bucketId: BucketId.make(call.arguments.bucketId),
                localPath: call.arguments.localPath,
                folderId,
                recursive: true,
                asSubfolder: true,
              },
              deps({ now: clock.now }),
            );
      return run(effect, stub.layer);
    };

    const first = await run(uploadDirectory(dir("tree"), deps({ now: clock.now })), stub.layer);
    const queue = [...(first.next ?? [])];
    let calls = 1;
    while (queue.length > 0 && calls < 20) {
      const result = await send(queue.shift()!);
      queue.push(...(result.next ?? []));
      calls += 1;
    }

    expect(calls).toBeGreaterThan(2);
    const docs = stub.folderNamed(ROOT, "docs")!;
    expect(stub.storedIn(ROOT)).toEqual(["a.txt", "b.txt", "c.txt"]);
    expect(stub.storedIn(docs.id)).toEqual(["d.txt"]);
    expect(stub.storedIn(stub.folderNamed(docs.id, "api")!.id)).toEqual(["e.txt"]);
    expect(stub.storedIn(stub.folderNamed(ROOT, "img")!.id)).toEqual(["f.png"]);
    expect(stub.creates).toHaveLength(3);
  });

  it(
    "refuses a file path, and a tree over the file limit, before any request",
    { timeout: 60_000 },
    async () => {
      const stub = makeConsole();
      const file = await write("only.txt");
      const notDir = await run(
        Effect.either(
          uploadDirectory(dir("only.txt", { localPath: file, recursive: false }), deps()),
        ),
        stub.layer,
      );
      expect(notDir._tag).toBe("Left");
      expect(notDir._tag === "Left" && notDir.left.message).toMatch(/is not a directory/);

      const big = at("big");
      await fs.mkdir(big);
      await Promise.all(
        Array.from({ length: MAX_DIR_FILES + 1 }, (_, i) =>
          fs.writeFile(path.join(big, `${i}.txt`), "x"),
        ),
      );
      const tooMany = await run(
        Effect.either(uploadDirectory(dir("big", { recursive: false }), deps())),
        stub.layer,
      );
      expect(tooMany._tag).toBe("Left");
      expect(stub.attempts).toHaveLength(0);
    },
  );

  it(
    "refuses a tree whose subdirectory takes it over the file limit",
    { timeout: 60_000 },
    async () => {
      const stub = makeConsole();
      const deep = at("big", "sub");
      await fs.mkdir(deep, { recursive: true });
      await Promise.all(
        Array.from({ length: MAX_DIR_FILES + 1 }, (_, i) =>
          fs.writeFile(path.join(deep, `${i}.txt`), "x"),
        ),
      );

      const tooMany = await run(Effect.either(uploadDirectory(dir("big"), deps())), stub.layer);

      expect(tooMany._tag).toBe("Left");
      expect(stub.attempts).toHaveLength(0);
      expect(stub.creates).toHaveLength(0);
    },
  );

  it(`keeps the result small at ${MAX_DIR_FILES} files`, { timeout: 120_000 }, async () => {
    const names = Array.from(
      { length: MAX_DIR_FILES },
      (_, i) => `d${i % 10}/file-${String(i).padStart(3, "0")}.txt`,
    );
    await Promise.all(names.map((f) => write(`many/${f}`)));
    // As safeTool prints it, with fileIds the length of Console's UUIDs.
    const size = (r: BulkUploadResult) =>
      JSON.stringify(r, null, 2).replace(/"file-\d+"/g, `"${"0".repeat(36)}"`).length;

    // Every file sent: one compact row each.
    const all = await run(uploadDirectory(dir("many"), deps()), makeConsole().layer);
    expect(all.summary.queued).toBe(MAX_DIR_FILES);

    // The budget spent after 60 uploads: the rest are paths in `next`, not rows.
    const clock = testClock();
    const stub = makeConsole({ onUpload: () => clock.advance(BULK_START_BUDGET_MS / 59) });
    const cut = await run(uploadDirectory(dir("many"), deps({ now: clock.now })), stub.layer);
    expect(cut.summary.queued).toBeLessThan(70);
    expect(cut.summary.notSent).toBe(MAX_DIR_FILES - cut.summary.queued);
    expect(cut.files).toHaveLength(cut.summary.queued);

    console.info(
      `[size] ${MAX_DIR_FILES} files all sent: ${size(all)} chars; cut by the budget after ` +
        `${cut.summary.queued}: ${size(cut)} chars`,
    );
    expect(size(all)).toBeLessThan(80_000);
    expect(size(cut)).toBeLessThan(80_000);

    // The worst case for `next`: one flat directory, so every file left is a path.
    const flatClock = testClock();
    const flatStub = makeConsole({ onUpload: () => flatClock.advance(BULK_START_BUDGET_MS / 59) });
    await Promise.all(names.map((f) => write(`flat/${f.replace("/", "-")}`)));
    const flat = await run(
      uploadDirectory(dir("flat"), deps({ now: flatClock.now })),
      flatStub.layer,
    );
    expect(flat.next?.every((c) => c.tool === "upload_files")).toBe(true);
    // Each call fits upload_files' own limit, and together they send every file left.
    const lists = (flat.next ?? []).map((c) =>
      c.tool === "upload_files" ? c.arguments.localPaths : [],
    );
    expect(lists.every((l) => l.length <= MAX_UPLOAD_FILES_PATHS)).toBe(true);
    expect(lists.flat()).toHaveLength(flat.summary.notSent);
    expect(lists.length).toBeGreaterThan(1);
    console.info(
      `[size] ${MAX_DIR_FILES} flat files cut after ${flat.summary.queued}: ${size(flat)} chars`,
    );
    expect(size(flat)).toBeLessThan(80_000);
  });
});

describe("a file named twice, an accepted upload without an id, and folder listing", () => {
  // A file set aside for `next` is checked against the call's seen set, so `[a, b, a]`
  // cut after `a` does not hand `a` back and following `next` stores it once.
  it("a path listed twice and cut by the time budget is stored once after next", async () => {
    const { clock, stub } = budgetAfterFirstUpload();
    const a = await write("a.txt");
    const b = await write("b.txt");

    const result = await run(
      uploadFilesInBulk({ bucketId: BUCKET, localPaths: [a, b, a] }, deps({ now: clock.now })),
      stub.layer,
    );
    for (const call of result.next ?? []) {
      await sendAsGiven(call, stub.layer, { now: clock.now });
    }

    expect(stub.uploads.filter((u) => u.name === "a.txt")).toHaveLength(1);
  });

  it("a relative path listed twice and cut by the time budget is stored once after next", async () => {
    const { clock, stub } = budgetAfterFirstUpload();
    await write("a.txt");
    await write("b.txt");

    const result = await run(
      uploadFilesInBulk(
        { bucketId: BUCKET, localPaths: ["a.txt", "b.txt", "a.txt"] },
        deps({ now: clock.now }),
      ),
      stub.layer,
    );
    for (const call of result.next ?? []) {
      await sendAsGiven(call, stub.layer, { now: clock.now });
    }

    expect(stub.uploads.filter((u) => u.name === "a.txt")).toHaveLength(1);
  });

  it("asks the sandbox only for the files it sends, not for each one set aside", async () => {
    const clock = testClock();
    const stub = makeConsole({ onUpload: () => clock.advance(BULK_START_BUDGET_MS + 1) });
    await Promise.all(
      Array.from({ length: 30 }, (_, i) => write(`many/f${String(i).padStart(2, "0")}.txt`)),
    );
    const sandbox = deps({ now: clock.now });
    let resolves = 0;

    const result = await run(
      uploadDirectory(dir("many"), {
        ...sandbox,
        resolvePath: (p) => {
          resolves += 1;
          return sandbox.resolvePath(p);
        },
      }),
      stub.layer,
    );

    expect(result.summary).toMatchObject({ queued: 1, notSent: 29 });
    // The directory, and the one file sent.
    expect(resolves).toBe(2);
  });

  it("a path listed twice, cut by a 503 on the file between, is stored once after next", async () => {
    const stub = makeConsole({
      failUpload: { "b.txt": () => new ConsoleApiError({ message: "HTTP 503", status: 503 }) },
    });
    const a = await write("a.txt");
    const b = await write("b.txt");

    const result = await run(
      uploadFilesInBulk({ bucketId: BUCKET, localPaths: [a, b, a] }, deps()),
      stub.layer,
    );
    for (const call of result.next ?? []) await sendAsGiven(call, stub.layer);

    expect(stub.uploads.filter((u) => u.name === "a.txt")).toHaveLength(1);
  });

  // Duplicates are keyed by file identity as well as resolved path, so two hard links are one.
  it("two hard links to one file in one upload_dir call are stored once", async () => {
    const stub = makeConsole();
    await write("dir/one.txt", "same bytes");
    await fs.link(at("dir", "one.txt"), at("dir", "two.txt"));

    await run(uploadDirectory(dir("dir"), deps()), stub.layer);

    expect(stub.uploads).toHaveLength(1);
  });

  it("names the first of two hard links on the second's row, and does not claim it was stored", async () => {
    const stub = makeConsole({
      failUpload: {
        "one.txt": () =>
          new PayloadTooLargeError({ message: "Payload too large.", fileName: "one.txt" }),
      },
    });
    const one = await write("one.txt", "same bytes");
    const two = at("two.txt");
    await fs.link(one, two);

    const result = await run(
      uploadFilesInBulk({ bucketId: BUCKET, localPaths: [one, two] }, deps()),
      stub.layer,
    );

    expect(stub.uploads).toHaveLength(0);
    expect(result.files.map((r) => [r.path, r.state])).toEqual([
      [one, "failed"],
      [two, "skipped"],
    ]);
    const message = result.files[1]?.error?.message ?? "";
    expect(message).toContain(one);
    expect(message).not.toMatch(/uploaded/);
  });

  // A 202 whose body names no file is an accepted upload. Its row is the "may be stored,
  // do not send again" row an unanswered upload gets, not a plain http_202 failure.
  it("an accepted upload with no readable file id is upload_unconfirmed, and the batch goes on", async () => {
    const accepted = await acceptedWithoutReceipt();
    const stub = makeConsole({ failUpload: { "a.txt": () => accepted } });
    const paths = [await write("a.txt"), await write("b.txt")];

    const result = await run(
      uploadFilesInBulk({ bucketId: BUCKET, localPaths: paths }, deps()),
      stub.layer,
    );

    expect(result.files.map((r) => [r.state, r.error?.code])).toEqual([
      ["failed", "upload_unconfirmed"],
      ["queued", undefined],
    ]);
    expect(result.stopped).toBeUndefined();
    expect(result.next).toBeUndefined();
  });

  // A folder this call just created has no subfolders, so it is not listed before its own
  // subdirectories are mirrored.
  it("a fresh three-level tree lists only the destination, not the folders it just made", async () => {
    const stub = makeConsole();
    await write("tree/l1/l2/l3/deep.txt");

    await run(uploadDirectory(dir("tree"), deps()), stub.layer);

    expect(stub.creates.map((c) => c.name)).toEqual(["l1", "l2", "l3"]);
    expect(stub.lists()).toBe(1);
  });

  it("does not report a Console 500 coded internal_error as this server's own error", async () => {
    const stub = makeConsole({
      failUpload: {
        "a.txt": () =>
          new ConsoleApiError({
            message: "Upload failed with status 500: Something went wrong upstream.",
            status: 500,
            code: "internal_error",
          }),
      },
    });
    const paths = await Promise.all(["a.txt", "b.txt"].map((n) => write(n)));

    const result = await run(
      uploadFilesInBulk({ bucketId: BUCKET, localPaths: paths }, deps()),
      stub.layer,
    );

    expect(result.next?.[0]?.arguments).toMatchObject({ localPaths: paths });
    expect(result.note).not.toMatch(/This MCP server hit an unexpected error/);
    expect(result.note).toMatch(/may have stored.*list_files/s);
  });

  it("names the copy sent on every later hard link's row, not a skipped one", async () => {
    const stub = makeConsole();
    const one = await write("one.txt", "same bytes");
    const two = at("two.txt");
    await fs.link(one, two);

    const result = await run(
      uploadFilesInBulk({ bucketId: BUCKET, localPaths: [one, two, two] }, deps()),
      stub.layer,
    );

    expect(result.files.map((r) => r.state)).toEqual(["queued", "skipped", "skipped"]);
    expect(result.files[2]?.error?.message).toContain(`same file as ${one},`);
  });

  it("a path written through a linked prefix, listed twice and cut by the budget, is stored once after next", async () => {
    const { clock, stub } = budgetAfterFirstUpload();
    await write("a.txt");
    await write("b.txt");
    const linked = `${tmp}-linked`;
    await fs.symlink(tmp, linked);
    try {
      const a = path.join(linked, "a.txt");
      const b = path.join(linked, "b.txt");

      const result = await run(
        uploadFilesInBulk({ bucketId: BUCKET, localPaths: [a, b, a] }, deps({ now: clock.now })),
        stub.layer,
      );
      for (const call of result.next ?? []) {
        await sendAsGiven(call, stub.layer, { now: clock.now });
      }

      expect(result.files.map((r) => [r.path, r.state])).toEqual([
        [a, "queued"],
        [a, "skipped"],
      ]);
      expect(stub.uploads.filter((u) => u.name === "a.txt")).toHaveLength(1);
    } finally {
      await fs.rm(linked, { force: true });
    }
  });

  it("a linked-prefix path skipped as a duplicate still marks its spelling, so a later one is not stored again", async () => {
    const clock = testClock();
    let uploads = 0;
    // The second upload (b) spends the budget, so only the last path is set aside.
    const stub = makeConsole({
      onUpload: () => {
        if (++uploads === 2) clock.advance(BULK_START_BUDGET_MS + 1);
      },
    });
    const a = await write("a.txt");
    const b = await write("b.txt");
    const linked = `${tmp}-linked2`;
    await fs.symlink(tmp, linked);
    try {
      const viaLink = path.join(linked, "a.txt");

      const result = await run(
        uploadFilesInBulk(
          { bucketId: BUCKET, localPaths: [a, viaLink, b, viaLink] },
          deps({ now: clock.now }),
        ),
        stub.layer,
      );
      for (const call of result.next ?? []) {
        await sendAsGiven(call, stub.layer, { now: clock.now });
      }

      expect(stub.uploads.filter((u) => u.name === "a.txt")).toHaveLength(1);
    } finally {
      await fs.rm(linked, { force: true });
    }
  });

  it("a relative path written twice is two files when the roots changed between them", async () => {
    const stub = makeConsole();
    const one = await write("one/x.txt", "first");
    const two = await write("two/x.txt", "second");
    let calls = 0;

    const result = await run(
      uploadFilesInBulk(
        { bucketId: BUCKET, localPaths: ["x.txt", "x.txt"] },
        deps({ resolvePath: () => Effect.succeed(calls++ === 0 ? one : two) }),
      ),
      stub.layer,
    );

    expect(result.files.map((r) => r.state)).toEqual(["queued", "queued"]);
  });

  it("a set-aside path with .. after a link names the file the sandbox would, not the link's sibling", async () => {
    const clock = testClock();
    let uploads = 0;
    const stub = makeConsole({
      onUpload: () => {
        if (++uploads === 2) clock.advance(BULK_START_BUDGET_MS + 1);
      },
    });
    const a = await write("a.txt");
    const subX = await write("sub/x.txt", "sub");
    const topX = await write("x.txt", "top");
    await fs.mkdir(at("sub/deeper"));
    await fs.symlink(at("sub/deeper"), at("link"));
    const dotted = `${at("link")}${path.sep}..${path.sep}x.txt`;

    const result = await run(
      uploadFilesInBulk(
        { bucketId: BUCKET, localPaths: [a, subX, dotted, topX] },
        deps({ now: clock.now }),
      ),
      stub.layer,
    );

    expect(result.files.map((r) => [r.path, r.state])).toEqual([
      [a, "queued"],
      [subX, "queued"],
      [topX, "skipped"],
    ]);
    expect(result.next).toEqual([
      { tool: "upload_files", arguments: { bucketId: BUCKET, localPaths: [dotted] } },
    ]);
  });

  it("upload_dir checks a file it set aside against the directory itself, not only where files were sent from", async () => {
    const clock = testClock();
    const stub = makeConsole({ onUpload: () => clock.advance(BULK_START_BUDGET_MS + 1) });
    const target = await write("only-links/sub/t.txt", "same bytes");
    await fs.mkdir(at("only-links/other"));
    await fs.link(target, at("only-links/other/x.txt"));
    await fs.symlink(target, at("only-links/alink.txt"));
    await fs.symlink(at("only-links/other/x.txt"), at("only-links/blink.txt"));

    const result = await run(
      uploadDirectory(dir("only-links", { recursive: false }), deps({ now: clock.now })),
      stub.layer,
    );

    expect(result.files.map((r) => [r.path, r.state])).toEqual([
      ["alink.txt", "queued"],
      ["blink.txt", "skipped"],
    ]);
    expect(result.next).toBeUndefined();
  });

  it("a relative link to a file sent earlier, cut by the budget, is not set aside again", async () => {
    const clock = testClock();
    const stub = makeConsole({ onUpload: () => clock.advance(BULK_START_BUDGET_MS + 1) });
    await write("a.txt");
    await write("b.txt");
    await fs.symlink(at("a.txt"), at("alias.txt"));

    const result = await run(
      uploadFilesInBulk(
        { bucketId: BUCKET, localPaths: ["a.txt", "b.txt", "alias.txt"] },
        deps({ now: clock.now }),
      ),
      stub.layer,
    );

    expect(result.files.map((r) => [r.path, r.state])).toEqual([
      ["a.txt", "queued"],
      ["alias.txt", "skipped"],
    ]);
    expect(result.next).toEqual([
      { tool: "upload_files", arguments: { bucketId: BUCKET, localPaths: ["b.txt"] } },
    ]);
  });

  it("resolves a relative path set aside with the set-aside resolver, not the sending one", async () => {
    const clock = testClock();
    const stub = makeConsole({ onUpload: () => clock.advance(BULK_START_BUDGET_MS + 1) });
    await Promise.all(["a.txt", "b.txt", "c.txt", "d.txt"].map((n) => write(n)));
    const sandbox = deps({ now: clock.now });
    let sending = 0;
    let setAside = 0;

    const result = await run(
      uploadFilesInBulk(
        { bucketId: BUCKET, localPaths: ["a.txt", "b.txt", "c.txt", "d.txt", "./a.txt"] },
        {
          ...sandbox,
          resolvePath: (p) => {
            sending += 1;
            return sandbox.resolvePath(p);
          },
          resolveSetAside: (p) => {
            setAside += 1;
            return sandbox.resolvePath(p);
          },
        },
      ),
      stub.layer,
    );

    expect(sending).toBe(1);
    // b, c, d and "./a.txt": a relative path set aside always goes to this resolver.
    expect(setAside).toBe(4);
    expect(result.files.map((r) => [r.path, r.state])).toEqual([
      ["a.txt", "queued"],
      ["./a.txt", "skipped"],
    ]);
  });
});

/** The error the real ConsoleApiClient raises for a 202 whose body names no file. */
async function acceptedWithoutReceipt(): Promise<unknown> {
  const original = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({}), {
      status: 202,
      headers: { "content-type": "application/json" },
    })) as typeof fetch;
  try {
    const { ConsoleApiClient: Client } = await import("../src/console/ConsoleApiClient");
    const { ConsoleConfigTag } = await import("../src/config");
    const { HttpClient } = await import("@effect/platform");
    const { Layer } = await import("effect");
    const layer = Client.Default.pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          Layer.succeed(ConsoleConfigTag, STUB_CONFIG),
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make(() => Effect.die("unused")),
          ),
        ),
      ),
    );
    return await Effect.runPromise(
      Effect.gen(function* () {
        const api = yield* Client;
        return yield* api.uploadBucketFile(BUCKET, new Uint8Array([1, 2, 3]), "b.txt");
      }).pipe(Effect.provide(layer), Effect.flip),
    );
  } finally {
    globalThis.fetch = original;
  }
}

describe("upload_dir and a directory swapped during the call", () => {
  // The walk leaves hidden and credential names out; a directory swapped for a
  // link to one after the walk must not carry its files out under the old name.
  it("refuses a walked file that now resolves under a hidden name, on its own row", async (ctx) => {
    await write("ws/a.txt");
    await write("ws/sub/config", "plain");
    await write("ws/.git/config", "secret");
    let swapped: Error | undefined;
    let done = false;
    const stub = makeConsole({
      onUpload: () => {
        if (done) return;
        done = true;
        try {
          fsSync.renameSync(at("ws", "sub"), at("ws-sub-moved"));
          fsSync.symlinkSync(at("ws", ".git"), at("ws", "sub"), "dir");
        } catch (error) {
          swapped = error as Error;
        }
      },
    });

    const result = await run(uploadDirectory(dir("ws"), deps()), stub.layer);
    if ((swapped as NodeJS.ErrnoException | undefined)?.code === "EPERM") return ctx.skip();
    expect(swapped).toBeUndefined();

    expect(stub.uploads.map((u) => u.name)).toEqual(["a.txt"]);
    expect(result.files.find((r) => r.path === "sub/config")).toMatchObject({
      state: "failed",
      error: { code: "local_path" },
    });
  });

  // `next` is checked by the sandbox only, so what it would carry is judged when it is set aside.
  const swapAfterFirstUpload = (from: string, target: string, type: "file" | "dir") => {
    const clock = testClock();
    const state: { error?: Error } = {};
    let done = false;
    const stub = makeConsole({
      onUpload: () => {
        if (done) return;
        done = true;
        clock.advance(BULK_START_BUDGET_MS + 1);
        try {
          fsSync.renameSync(at("ws", from), at(`ws-${from}-moved`));
          fsSync.symlinkSync(at("ws", target), at("ws", from), type);
        } catch (error) {
          state.error = error as Error;
        }
      },
    });
    return { clock, state, stub };
  };

  it("refuses a walked file set aside by the budget that now resolves under a hidden name", async (ctx) => {
    await write("ws/a.txt");
    await write("ws/b.txt", "plain");
    await write("ws/.git/config", "secret");
    const { clock, state, stub } = swapAfterFirstUpload("b.txt", ".git/config", "file");

    const result = await run(uploadDirectory(dir("ws"), deps({ now: clock.now })), stub.layer);
    if ((state.error as NodeJS.ErrnoException | undefined)?.code === "EPERM") return ctx.skip();
    expect(state.error).toBeUndefined();

    expect(result.files.find((r) => r.path === "b.txt")).toMatchObject({
      state: "failed",
      error: { code: "local_path", message: expect.stringMatching(/hidden/) },
    });
    expect(result.next).toBeUndefined();
  });

  it("refuses a walked file set aside by the budget that now resolves to a hidden name outside the directory", async (ctx) => {
    await write("ws/a.txt");
    await write("ws/b.txt", "plain");
    await write("other/.git/config", "secret");
    const { clock, state, stub } = swapAfterFirstUpload("b.txt", "../other/.git/config", "file");

    const result = await run(uploadDirectory(dir("ws"), deps({ now: clock.now })), stub.layer);
    if ((state.error as NodeJS.ErrnoException | undefined)?.code === "EPERM") return ctx.skip();
    expect(state.error).toBeUndefined();

    expect(result.files.map((r) => [r.path, r.state])).toEqual([
      ["a.txt", "queued"],
      ["b.txt", "failed"],
    ]);
    expect(result.files[1]?.error).toMatchObject({
      code: "local_path",
      message: expect.stringMatching(/hidden/),
    });
    expect(result.next).toBeUndefined();
  });

  it("refuses a subdirectory set aside by the budget that now resolves under a hidden name", async (ctx) => {
    await write("ws/a.txt");
    await write("ws/sub/config", "plain");
    await write("ws/.git/config", "secret");
    const { clock, state, stub } = swapAfterFirstUpload("sub", ".git", "dir");

    const result = await run(uploadDirectory(dir("ws"), deps({ now: clock.now })), stub.layer);
    if ((state.error as NodeJS.ErrnoException | undefined)?.code === "EPERM") return ctx.skip();
    expect(state.error).toBeUndefined();

    expect(result.folders).toEqual([
      expect.objectContaining({
        path: "sub",
        state: "failed",
        filesNotUploaded: 1,
        error: expect.objectContaining({ code: "local_path" }),
      }),
    ]);
    expect(result.next).toBeUndefined();
    expect(result.summary.notSent).toBe(0);
  });
});

describe("upload_dir and directory names that hide their text", () => {
  it.each([
    ["RIGHT-TO-LEFT OVERRIDE", "‮"],
    ["NEXT LINE (C1)", "\u0085"],
    ["ZERO WIDTH SPACE", "\u200B"],
    ["LINE SEPARATOR", "\u2028"],
    ["PARAGRAPH SEPARATOR", "\u2029"],
  ])("does not mirror a directory named with %s; its files get a refused row", async (_, char) => {
    const stub = makeConsole();
    await write("tree/plain.txt");
    await write(`tree/a${char}b/inside.txt`);

    const result = await run(uploadDirectory(dir("tree"), deps()), stub.layer);

    expect(stub.creates).toEqual([]);
    expect(stub.uploads.map((u) => u.name)).toEqual(["plain.txt"]);
    expect(result.folders).toEqual([
      expect.objectContaining({
        path: `a${char}b`,
        state: "failed",
        filesNotUploaded: 1,
        error: expect.objectContaining({ code: "invalid_folder_name" }),
      }),
    ]);
  });
});
