import { mkdirSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BULK_START_BUDGET_MS, uploadFilesInBulk } from "../src/console/bulkUpload";
import {
  BUCKET,
  budgetAfterUpload,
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
/** Every path `lstat` is given, which the folder-name walk uses. */
const lstatted = vi.hoisted(() => [] as string[]);
/** Paths whose `realpath` fails, as a race that removes them would make it. */
const failRealpath = vi.hoisted(() => new Set<string>());
/** Runs before each `lstat`, to change the tree at a precise step of a walk. */
const beforeLstat = vi.hoisted(() => ({ hook: undefined as ((p: string) => void) | undefined }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  const record =
    <A extends unknown[], R>(fn: (p: string, ...rest: A) => R) =>
    (p: string, ...rest: A) => {
      touched.push(String(p));
      return fn(p, ...rest);
    };
  const realpath = record(async (p: string) => {
    if (failRealpath.has(p)) throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" });
    return (real.realpath as (p: string) => Promise<string>)(p);
  });
  const stat = record(real.stat as (p: string, opts?: object) => Promise<unknown>);
  const lstat = (p: string, ...rest: unknown[]) => {
    lstatted.push(String(p));
    beforeLstat.hook?.(String(p));
    return (real.lstat as (p: string, ...r: unknown[]) => Promise<unknown>)(p, ...rest);
  };
  return { ...real, realpath, stat, lstat, default: { ...real, realpath, stat, lstat } };
});

const fsReal = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");

let tmp: string;
let outside: string;

beforeEach(async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  tmp = await fsReal.realpath(await fsReal.mkdtemp(path.join(os.tmpdir(), "bulk-set-aside-")));
  outside = await fsReal.realpath(await fsReal.mkdtemp(path.join(os.tmpdir(), "bulk-outside-")));
  touched.length = 0;
  failRealpath.clear();
  lstatted.length = 0;
  beforeLstat.hook = undefined;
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
    const { clock, stub } = budgetAfterUpload();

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
    const { clock, stub } = budgetAfterUpload();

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
    const { clock, stub } = budgetAfterUpload();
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
    const { clock, stub } = budgetAfterUpload();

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
    const { clock, stub } = budgetAfterUpload();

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
    const { clock, stub } = budgetAfterUpload();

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
    const { clock, stub } = budgetAfterUpload();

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
    // The budget runs out on the second upload, so only the third path is set aside.
    const { clock, stub } = budgetAfterUpload(2);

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
    // The real folder is resolved once, by the sandbox placing it inside, and not as a name.
    expect(touched.filter((p) => p === tmp)).toHaveLength(1);
  });

  it("is handed back unjudged when a folder name it goes through was pointed at another allowed folder", async () => {
    await writeIn(tmp, "A/a.txt");
    const ax = await writeIn(tmp, "A/x.txt", "in A");
    await writeIn(tmp, "B/x.txt", "in B");
    const ay = await writeIn(tmp, "A/y.txt", "y in A");
    await writeIn(tmp, "B/y.txt", "y in B");
    const linked = path.join(tmp, "L");
    await fsReal.symlink(path.join(tmp, "A"), linked);
    const la = path.join(linked, "a.txt");
    const lx = path.join(linked, "x.txt");
    const ly = path.join(linked, "y.txt");
    // L is pointed from A to B while the second file uploads, which also spends the budget.
    const { clock, stub } = budgetAfterUpload(2, (count) => {
      if (count !== 2) return;
      unlinkSync(linked);
      symlinkSync(path.join(tmp, "B"), linked);
    });

    const result = await run(
      uploadFilesInBulk(
        { bucketId: BUCKET, localPaths: [la, ax, lx, ly, ay] },
        sandboxDeps(tmp, { now: clock.now }),
      ),
      stub.layer,
    );

    // L/x is now B/x and L/y is B/y: neither is A's file, and A/y is not L/y.
    expect(result.files.map((r) => [r.path, r.state])).toEqual([
      [la, "queued"],
      [ax, "queued"],
    ]);
    expect(result.next).toEqual([
      { tool: "upload_files", arguments: { bucketId: BUCKET, localPaths: [lx, ly, ay] } },
    ]);
  });

  it("does not count the parent of an allowed folder swapped for a file as inside", async () => {
    const ws = path.join(tmp, "ws");
    await fsReal.mkdir(ws);
    const beside = await writeIn(tmp, "id_rsa", "s");
    const { clock, stub } = budgetAfterUpload();
    const base = sandboxDeps(ws, { now: clock.now });
    // The folder is resolved, then replaced by a file before it is read.
    const deps = {
      ...base,
      resolvePath: (p: string) =>
        base.resolvePath(p).pipe(
          Effect.tap((real) =>
            Effect.sync(() => {
              if (real !== ws) return;
              renameSync(ws, `${ws}-moved`);
              writeFileSync(ws, "swapped in");
            }),
          ),
        ),
    };

    const result = await run(
      uploadFilesInBulk({ bucketId: BUCKET, localPaths: [ws, beside, beside] }, deps),
      stub.layer,
    );

    expect(touched.filter((p) => p === beside)).toEqual([]);
    expect(result.next).toEqual([
      { tool: "upload_files", arguments: { bucketId: BUCKET, localPaths: [beside, beside] } },
    ]);
  });

  it("matches a folder name only on whole path segments", async () => {
    // d is a link to x/real; d-evil is a plain folder whose name only starts with d.
    await writeIn(tmp, "x/real/a.txt");
    const b = await writeIn(tmp, "x/d-evil/b.txt", "same bytes");
    await fsReal.link(b, path.join(tmp, "x/d-evil/c.txt"));
    await writeIn(tmp, "d-evil/c.txt", "another file");
    await fsReal.symlink(path.join(tmp, "x/real"), path.join(tmp, "d"));
    const viaD = path.join(tmp, "d/a.txt");
    const evil = path.join(tmp, "d-evil/c.txt");
    const { clock, stub } = budgetAfterUpload(2);

    const result = await run(
      uploadFilesInBulk(
        { bucketId: BUCKET, localPaths: [viaD, b, evil] },
        sandboxDeps(tmp, { now: clock.now }),
      ),
      stub.layer,
    );

    expect(result.files.map((r) => [r.path, r.state])).toEqual([
      [viaD, "queued"],
      [b, "queued"],
    ]);
    expect(result.next).toEqual([
      { tool: "upload_files", arguments: { bucketId: BUCKET, localPaths: [evil] } },
    ]);
  });

  it("does not resolve a folder name again after resolving it failed", async () => {
    const linked = path.join(outside, "L");
    await fsReal.symlink(tmp, linked);
    const viaLink = await Promise.all(
      ["a.txt", "b.txt", "c.txt"].map(async (n) => {
        await writeIn(tmp, n);
        return path.join(linked, n);
      }),
    );
    failRealpath.add(linked);
    const stub = makeConsole();

    await run(
      uploadFilesInBulk({ bucketId: BUCKET, localPaths: viaLink }, sandboxDeps(tmp)),
      stub.layer,
    );

    expect(touched.filter((p) => p === linked)).toHaveLength(1);
  });

  it("does not go through a link reached by another link after it is pointed outside", async () => {
    // a -> b -> real: the link re-pointed is not in the folder name as written.
    const f = await writeIn(tmp, "real/x/f.txt", "same bytes");
    await fsReal.link(f, path.join(tmp, "real/x/f2.txt"));
    await fsReal.symlink(path.join(tmp, "real"), path.join(tmp, "b"));
    await fsReal.symlink("b", path.join(tmp, "a"));
    // Outside, a folder by the same name: whether it exists must not change any row.
    await fsReal.mkdir(path.join(outside, "x"));
    const viaA = path.join(tmp, "a/x/f.txt");
    const viaA2 = path.join(tmp, "a/x/f2.txt");
    const { clock, stub } = budgetAfterUpload(1, () => {
      unlinkSync(path.join(tmp, "b"));
      symlinkSync(outside, path.join(tmp, "b"));
    });

    const result = await run(
      uploadFilesInBulk(
        { bucketId: BUCKET, localPaths: [viaA, viaA2] },
        sandboxDeps(tmp, { now: clock.now }),
      ),
      stub.layer,
    );

    expect(result.files.map((r) => [r.path, r.state])).toEqual([[viaA, "queued"]]);
    expect(result.next).toEqual([
      { tool: "upload_files", arguments: { bucketId: BUCKET, localPaths: [viaA2] } },
    ]);
  });

  it("is handed back unjudged when a link in its folder name is replaced by a folder", async () => {
    // a -> b -> real when the first file is sent; then b becomes a plain folder.
    const f = await writeIn(tmp, "real/x/f.txt", "same bytes");
    await fsReal.link(f, path.join(tmp, "real/x/f2.txt"));
    await fsReal.symlink(path.join(tmp, "real"), path.join(tmp, "b"));
    await fsReal.symlink("b", path.join(tmp, "a"));
    const viaA = path.join(tmp, "a/x/f.txt");
    const viaA2 = path.join(tmp, "a/x/f2.txt");
    const { clock, stub } = budgetAfterUpload(1, () => {
      unlinkSync(path.join(tmp, "b"));
      mkdirSync(path.join(tmp, "b/x"), { recursive: true });
      writeFileSync(path.join(tmp, "b/x/f2.txt"), "another file");
    });

    const result = await run(
      uploadFilesInBulk(
        { bucketId: BUCKET, localPaths: [viaA, viaA2] },
        sandboxDeps(tmp, { now: clock.now }),
      ),
      stub.layer,
    );

    expect(result.next).toEqual([
      { tool: "upload_files", arguments: { bucketId: BUCKET, localPaths: [viaA2] } },
    ]);
  });

  it("stops the check walk where a recorded link has become a folder", async () => {
    // a -> b -> real when the first file is sent; then b becomes a plain folder.
    const f = await writeIn(tmp, "real/x/f.txt", "same bytes");
    await fsReal.link(f, path.join(tmp, "real/x/f2.txt"));
    await fsReal.symlink(path.join(tmp, "real"), path.join(tmp, "b"));
    await fsReal.symlink("b", path.join(tmp, "a"));
    const viaA = path.join(tmp, "a/x/f.txt");
    const viaA2 = path.join(tmp, "a/x/f2.txt");
    const { clock, stub } = budgetAfterUpload(1, () => {
      unlinkSync(path.join(tmp, "b"));
      mkdirSync(path.join(tmp, "b/x"), { recursive: true });
      lstatted.length = 0;
    });

    await run(
      uploadFilesInBulk(
        { bucketId: BUCKET, localPaths: [viaA, viaA2] },
        sandboxDeps(tmp, { now: clock.now }),
      ),
      stub.layer,
    );

    // The parts left after b belong to the link's recorded target, not to b.
    expect(lstatted.filter((p) => p.startsWith(path.join(tmp, "b") + path.sep))).toEqual([]);
  });

  it("gives up on a folder name whose links loop, as the operating system does", async () => {
    // a -> real when the file is resolved; a loops on itself when its folder name is walked.
    await writeIn(tmp, "real/f.txt");
    await fsReal.symlink("real", path.join(tmp, "a"));
    const viaA = path.join(tmp, "a/f.txt");
    const a = path.join(tmp, "a");
    let swapped = false;
    beforeLstat.hook = (p) => {
      if (p !== a || swapped) return;
      swapped = true;
      unlinkSync(a);
      symlinkSync("a", a);
    };
    const stub = makeConsole();

    const result = await run(
      uploadFilesInBulk({ bucketId: BUCKET, localPaths: [viaA] }, sandboxDeps(tmp)),
      stub.layer,
    );

    expect(swapped).toBe(true);
    expect(result.files.map((r) => [r.path, r.state])).toEqual([[viaA, "queued"]]);
  }, 5_000);

  it("is handed back unjudged when a link along its folder name moves, even with the same target", async () => {
    // a -> real when the first file is sent; then a is a folder whose x is a link -> real.
    const f = await writeIn(tmp, "real/x/f.txt", "same bytes");
    await fsReal.link(f, path.join(tmp, "real/x/f2.txt"));
    await fsReal.symlink("real", path.join(tmp, "a"));
    const viaA = path.join(tmp, "a/x/f.txt");
    const viaA2 = path.join(tmp, "a/x/f2.txt");
    const { clock, stub } = budgetAfterUpload(1, () => {
      unlinkSync(path.join(tmp, "a"));
      mkdirSync(path.join(tmp, "a/real/x"), { recursive: true });
      writeFileSync(path.join(tmp, "a/real/x/f2.txt"), "another file");
      symlinkSync("real", path.join(tmp, "a/x"));
    });

    const result = await run(
      uploadFilesInBulk(
        { bucketId: BUCKET, localPaths: [viaA, viaA2] },
        sandboxDeps(tmp, { now: clock.now }),
      ),
      stub.layer,
    );

    expect(result.next).toEqual([
      { tool: "upload_files", arguments: { bucketId: BUCKET, localPaths: [viaA2] } },
    ]);
  });

  it("asks the sandbox to place a folder once, even when it refuses", async () => {
    const files = await Promise.all(["a.txt", "b.txt", "c.txt"].map((n) => writeIn(tmp, n)));
    const base = sandboxDeps(tmp);
    let asked = 0;
    const stub = makeConsole();

    await run(
      uploadFilesInBulk(
        { bucketId: BUCKET, localPaths: files },
        {
          ...base,
          resolveSetAside: (p) => {
            if (p === tmp) asked += 1;
            return Effect.fail(new Error(`${p} is refused.`));
          },
        },
      ),
      stub.layer,
    );

    expect(asked).toBe(1);
  });

  it.skipIf(process.platform === "win32")(
    "reads a backslash in a folder name as part of the name, not as a separator",
    async () => {
      // x\y is one folder; x alone is a link outside.
      const f = await writeIn(tmp, "x\\y/f.txt", "same bytes");
      await fsReal.link(f, path.join(tmp, "x\\y", "f2.txt"));
      await fsReal.symlink(outside, path.join(tmp, "x"));
      await fsReal.mkdir(path.join(outside, "y"));
      const linkHome = await fsReal.realpath(
        await fsReal.mkdtemp(path.join(os.tmpdir(), "bulk-link-home-")),
      );
      const linked = path.join(linkHome, "L");
      await fsReal.symlink(tmp, linked);
      const viaL = path.join(linked, "x\\y", "f.txt");
      const viaL2 = path.join(linked, "x\\y", "f2.txt");
      const { clock, stub } = budgetAfterUpload();

      try {
        const result = await run(
          uploadFilesInBulk(
            { bucketId: BUCKET, localPaths: [viaL, viaL2] },
            sandboxDeps(tmp, { now: clock.now }),
          ),
          stub.layer,
        );

        expect(touched.filter((p) => p.startsWith(outside))).toEqual([]);
        expect(lstatted.filter((p) => p.startsWith(outside))).toEqual([]);
        expect(result.files.map((r) => [r.path, r.state, r.error?.code])).toEqual([
          [viaL, "queued", undefined],
          [viaL2, "skipped", "duplicate_path"],
        ]);
      } finally {
        await fsReal.rm(linkHome, { recursive: true, force: true });
      }
    },
  );
});
