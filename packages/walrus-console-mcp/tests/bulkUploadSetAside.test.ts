import { symlinkSync, unlinkSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BULK_START_BUDGET_MS, uploadFilesInBulk } from "../src/console/bulkUpload";
import {
  BUCKET,
  budgetAfterFirstUpload,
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

describe("a path set aside for next", () => {
  it("is not read when it lies outside the allowed folders, even as a link to a file sent", async () => {
    const a = await writeIn(tmp, "a.txt", "same bytes");
    const link = path.join(outside, "o.txt");
    await fsReal.link(a, link);
    const { clock, stub } = budgetAfterFirstUpload();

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
    const { clock, stub } = budgetAfterFirstUpload();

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
    const { clock, stub } = budgetAfterFirstUpload();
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
    const { clock, stub } = budgetAfterFirstUpload();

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
    const { clock, stub } = budgetAfterFirstUpload();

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

  it("is sent once when written through a linked prefix under another name", async () => {
    await writeIn(tmp, "a.txt", "A");
    await writeIn(tmp, "b.txt", "B");
    await fsReal.symlink(path.join(tmp, "a.txt"), path.join(tmp, "alias.txt"));
    // The workspace by another spelling, as macOS /tmp is /private/tmp.
    const linked = path.join(outside, "L");
    await fsReal.symlink(tmp, linked);
    const a = path.join(linked, "a.txt");
    const b = path.join(linked, "b.txt");
    const alias = path.join(linked, "alias.txt");
    const { clock, stub } = budgetAfterFirstUpload();

    const result = await run(
      uploadFilesInBulk(
        { bucketId: BUCKET, localPaths: [a, b, alias] },
        sandboxDeps(tmp, { now: clock.now }),
      ),
      stub.layer,
    );

    expect(result.files.map((r) => [r.path, r.state, r.error?.code])).toEqual([
      [a, "queued", undefined],
      [alias, "skipped", "duplicate_path"],
    ]);
    expect(result.next).toEqual([
      { tool: "upload_files", arguments: { bucketId: BUCKET, localPaths: [b] } },
    ]);
  });

  it("is not read beside a link into the folders that lies outside them", async () => {
    const a = await writeIn(tmp, "a.txt");
    const pointer = path.join(outside, "pointer.txt");
    await fsReal.symlink(a, pointer);
    const beside = path.join(outside, "id_rsa");
    await fsReal.writeFile(beside, "s");
    const { clock, stub } = budgetAfterFirstUpload();

    const result = await run(
      uploadFilesInBulk(
        { bucketId: BUCKET, localPaths: [pointer, beside, beside] },
        sandboxDeps(tmp, { now: clock.now }),
      ),
      stub.layer,
    );

    // Sending `pointer` resolves it and its folder; nothing beside it is read.
    expect(touched.filter((p) => p.startsWith(outside) && p !== pointer && p !== outside)).toEqual(
      [],
    );
    expect(result.next).toEqual([
      { tool: "upload_files", arguments: { bucketId: BUCKET, localPaths: [beside, beside] } },
    ]);
  });

  it("does not follow a linked prefix again after it is pointed elsewhere", async () => {
    await writeIn(tmp, "a.txt");
    const linkHome = await fsReal.realpath(
      await fsReal.mkdtemp(path.join(os.tmpdir(), "bulk-link-home-")),
    );
    const linked = path.join(linkHome, "L");
    await fsReal.symlink(tmp, linked);
    await fsReal.writeFile(path.join(outside, "secret"), "s");
    const a = path.join(linked, "a.txt");
    const secret = path.join(linked, "secret");
    const clock = testClock();
    // Re-pointed outside while the first file uploads, so `secret` is set aside through it.
    const stub = makeConsole({
      onUpload: () => {
        clock.advance(BULK_START_BUDGET_MS + 1);
        unlinkSync(linked);
        symlinkSync(outside, linked);
      },
    });

    try {
      const result = await run(
        uploadFilesInBulk(
          { bucketId: BUCKET, localPaths: [a, secret] },
          sandboxDeps(tmp, { now: clock.now }),
        ),
        stub.layer,
      );

      // Resolving `secret` as written would now follow the link outside.
      expect(touched).not.toContain(secret);
      expect(touched.filter((p) => p.startsWith(outside))).toEqual([]);
      expect(result.next).toEqual([
        { tool: "upload_files", arguments: { bucketId: BUCKET, localPaths: [secret] } },
      ]);
    } finally {
      await fsReal.rm(linkHome, { recursive: true, force: true });
    }
  });

  it("is judged through the longest folder name a file was sent through", async () => {
    await writeIn(tmp, "p/real.txt");
    const g = await writeIn(tmp, "p/q/g.txt", "same bytes");
    await fsReal.link(g, path.join(tmp, "p/q/h.txt"));
    await fsReal.mkdir(path.join(tmp, "w1"));
    await fsReal.symlink(path.join(tmp, "p/real.txt"), path.join(tmp, "w1/lnk.txt"));
    await fsReal.symlink(path.join(tmp, "p/q"), path.join(tmp, "w1/q"));
    const lnk = path.join(tmp, "w1/lnk.txt");
    const viaG = path.join(tmp, "w1/q/g.txt");
    const viaH = path.join(tmp, "w1/q/h.txt");
    const clock = testClock();
    let uploads = 0;
    // The budget runs out on the second upload, so only the third path is set aside.
    const stub = makeConsole({
      onUpload: () => {
        uploads += 1;
        if (uploads === 2) clock.advance(BULK_START_BUDGET_MS + 1);
      },
    });

    const result = await run(
      uploadFilesInBulk(
        { bucketId: BUCKET, localPaths: [lnk, viaG, viaH] },
        sandboxDeps(tmp, { now: clock.now }),
      ),
      stub.layer,
    );

    expect(result.files.map((r) => [r.path, r.state, r.error?.code])).toEqual([
      [lnk, "queued", undefined],
      [viaG, "queued", undefined],
      [viaH, "skipped", "duplicate_path"],
    ]);
    expect(result.next).toBeUndefined();
  });

  it("resolves a folder name once, and only when it is not the real folder", async () => {
    const linked = path.join(outside, "L");
    await fsReal.symlink(tmp, linked);
    const viaLink = await Promise.all(
      ["a.txt", "b.txt", "c.txt"].map(async (n) => {
        await writeIn(tmp, n);
        return path.join(linked, n);
      }),
    );
    const direct = await writeIn(tmp, "d.txt");
    const stub = makeConsole();

    await run(
      uploadFilesInBulk({ bucketId: BUCKET, localPaths: [...viaLink, direct] }, sandboxDeps(tmp)),
      stub.layer,
    );

    expect(touched.filter((p) => p === linked)).toHaveLength(1);
    expect(touched.filter((p) => p === tmp)).toEqual([]);
  });
});
