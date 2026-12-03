import * as os from "node:os";
import * as path from "node:path";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BULK_START_BUDGET_MS, uploadFilesInBulk } from "../src/console/bulkUpload";
import {
  BUCKET,
  makeConsole,
  run,
  sandboxDeps,
  testClock,
  writeIn,
} from "./helpers/bulkUploadHarness";

/**
 * A file set aside for `next` after the time budget is checked against the
 * files already seen, without the sandbox. Nothing outside the allowed folders
 * may be read for it: every path `realpath` and `stat` are given is recorded.
 */
const touched = vi.hoisted(() => [] as string[]);

vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  const record =
    <A extends unknown[], R>(fn: (p: string, ...rest: A) => R) =>
    (p: string, ...rest: A) => {
      touched.push(String(p));
      return fn(p, ...rest);
    };
  const realpath = record(real.realpath as (p: string) => Promise<string>);
  const stat = record(real.stat as (p: string, opts?: object) => Promise<unknown>);
  return { ...real, realpath, stat, default: { ...real, realpath, stat } };
});

const fsReal = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");

let tmp: string;
let outside: string;

beforeEach(async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  tmp = await fsReal.realpath(await fsReal.mkdtemp(path.join(os.tmpdir(), "bulk-set-aside-")));
  outside = await fsReal.realpath(await fsReal.mkdtemp(path.join(os.tmpdir(), "bulk-outside-")));
  touched.length = 0;
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fsReal.rm(tmp, { recursive: true, force: true });
  await fsReal.rm(outside, { recursive: true, force: true });
});

/** Spends the time budget on the first upload, so every later path is set aside. */
const budgetAfterFirst = () => {
  const clock = testClock();
  const stub = makeConsole({ onUpload: () => clock.advance(BULK_START_BUDGET_MS + 1) });
  return { clock, stub };
};

describe("a path set aside for next", () => {
  it("is not read when it lies outside the allowed folders, even as a link to a file sent", async () => {
    const a = await writeIn(tmp, "a.txt", "same bytes");
    const link = path.join(outside, "o.txt");
    await fsReal.link(a, link);
    const { clock, stub } = budgetAfterFirst();

    const result = await run(
      uploadFilesInBulk(
        { bucketId: BUCKET, localPaths: [a, link] },
        sandboxDeps(tmp, { now: clock.now }),
      ),
      stub.layer,
    );

    expect(touched.filter((p) => p.startsWith(outside))).toEqual([]);
    expect(result.files.map((r) => [r.path, r.state])).toEqual([[a, "queued"]]);
    expect(result.next).toEqual([
      { tool: "upload_files", arguments: { bucketId: BUCKET, localPaths: [link] } },
    ]);
  });

  it("is neither read nor matched to a file sent when it lies inside but links outside", async () => {
    const a = await writeIn(tmp, "a.txt", "same bytes");
    const target = path.join(outside, "o.txt");
    await fsReal.link(a, target);
    const link = path.join(tmp, "l.txt");
    await fsReal.symlink(target, link);
    const { clock, stub } = budgetAfterFirst();

    const result = await run(
      uploadFilesInBulk(
        { bucketId: BUCKET, localPaths: [a, link] },
        sandboxDeps(tmp, { now: clock.now }),
      ),
      stub.layer,
    );

    expect(touched.filter((p) => p.startsWith(outside))).toEqual([]);
    expect(result.files.map((r) => [r.path, r.state])).toEqual([[a, "queued"]]);
    expect(result.next).toEqual([
      { tool: "upload_files", arguments: { bucketId: BUCKET, localPaths: [link] } },
    ]);
  });

  // Only Windows reads `\\server\share` as an absolute path; elsewhere it is relative and never reaches realpath.
  it.runIf(process.platform === "win32")("is not read when it names a network share", async () => {
    const a = await writeIn(tmp, "a.txt");
    const share = "\\\\server\\share\\x.txt";
    const { clock, stub } = budgetAfterFirst();
    const sandbox = sandboxDeps(tmp, { now: clock.now });

    const result = await run(
      uploadFilesInBulk(
        { bucketId: BUCKET, localPaths: [a, share] },
        {
          ...sandbox,
          resolvePath: (p) =>
            p === share
              ? Effect.fail(new Error(`Source path ${p} is outside the allowed folders.`))
              : sandbox.resolvePath(p),
        },
      ),
      stub.layer,
    );

    expect(touched.filter((p) => p.includes("server"))).toEqual([]);
    expect(result.next).toEqual([
      { tool: "upload_files", arguments: { bucketId: BUCKET, localPaths: [share] } },
    ]);
  });

  it("is still sent once when it lies inside and was listed twice", async () => {
    const a = await writeIn(tmp, "a.txt");
    const b = await writeIn(tmp, "sub/b.txt");
    const { clock, stub } = budgetAfterFirst();

    const result = await run(
      uploadFilesInBulk(
        { bucketId: BUCKET, localPaths: [a, b, a] },
        sandboxDeps(tmp, { now: clock.now }),
      ),
      stub.layer,
    );

    expect(result.files.map((r) => [r.path, r.state])).toEqual([
      [a, "queued"],
      [a, "skipped"],
    ]);
    expect(result.next).toEqual([
      { tool: "upload_files", arguments: { bucketId: BUCKET, localPaths: [b] } },
    ]);
  });

  it("is not read beside an allowed folder that was itself named earlier in the call", async () => {
    const a = await writeIn(tmp, "a.txt");
    const beside = path.join(outside, "id_rsa");
    await fsReal.writeFile(beside, "s");
    const { clock, stub } = budgetAfterFirst();

    const result = await run(
      uploadFilesInBulk(
        { bucketId: BUCKET, localPaths: [tmp, a, beside, beside] },
        sandboxDeps(tmp, { now: clock.now }),
      ),
      stub.layer,
    );

    expect(touched.filter((p) => p.startsWith(outside))).toEqual([]);
    expect(result.next).toEqual([
      { tool: "upload_files", arguments: { bucketId: BUCKET, localPaths: [beside, beside] } },
    ]);
  });
});
