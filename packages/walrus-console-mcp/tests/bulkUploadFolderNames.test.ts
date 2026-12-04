import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BULK_START_BUDGET_MS, MAX_DIR_FILES, uploadDirectory } from "../src/console/bulkUpload";
import {
  BUCKET,
  makeConsole,
  run,
  sandboxDeps,
  testClock,
  writeIn,
} from "./helpers/bulkUploadHarness";

/**
 * A local directory whose name Console refuses is reported and left out, never
 * renamed. Most such names cannot exist on Windows (a trailing period is
 * stripped by the filesystem), so the directory listing hands the engine the
 * name a POSIX filesystem would: `bad.` in place of the real `bad`.
 *
 * Permissions are as awkward to set up on Windows, so the same listing answers
 * EACCES for a directory named `locked`, as a POSIX `chmod 000` would.
 *
 * And a file link needs Developer Mode there, so in a directory named `links`
 * the listing adds `alias.txt`, a link to `real.txt` beside it, and `stat`
 * and `realpath` follow it as they would a real one.
 */
const RENAMED = new Map([["bad", "bad."]]);
const LOCKED = "locked";
const LINK = "alias.txt";
const TARGET = "real.txt";

vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  const { sep } = await import("node:path");
  // A path through a listed-as name reaches the real directory, as Windows
  // reaches `bad` through `bad.`, and `realpath` answers with the listed-as
  // name, as a POSIX filesystem holding `bad.` would.
  // Read at call time: the factory is hoisted above RENAMED.
  const unrename = (p: unknown) =>
    String(p)
      .split(sep)
      .map((segment) => [...RENAMED].find(([, shown]) => shown === segment)?.[0] ?? segment)
      .join(sep);
  const rename = (p: unknown) =>
    String(p)
      .split(sep)
      .map((segment) => RENAMED.get(segment) ?? segment)
      .join(sep);
  const follow = (p: unknown) =>
    String(p).endsWith(sep + LINK) ? String(p).slice(0, -LINK.length) + TARGET : unrename(p);
  const stat = (p: string, ...rest: unknown[]) =>
    (real.stat as (...a: unknown[]) => unknown)(follow(p), ...rest);
  const realpath = async (p: string, ...rest: unknown[]) =>
    rename(await (real.realpath as (...a: unknown[]) => Promise<unknown>)(follow(p), ...rest));
  const readdir = async (...args: Parameters<typeof real.readdir>) => {
    if (String(args[0]).endsWith(LOCKED)) {
      throw Object.assign(new Error(`EACCES: permission denied, scandir '${String(args[0])}'`), {
        code: "EACCES",
      });
    }
    const [where, ...rest] = args;
    const entries = (await (real.readdir as (...a: unknown[]) => Promise<unknown[]>)(
      unrename(where),
      ...rest,
    )) as unknown[];
    if (String(args[0]).endsWith("links")) {
      const target = entries.find((e) => (e as { name: string }).name === TARGET);
      if (target !== undefined) {
        entries.push(
          Object.assign(Object.create(Object.getPrototypeOf(target) as object), target, {
            name: LINK,
            isSymbolicLink: () => true,
            isFile: () => false,
            isDirectory: () => false,
          }),
        );
      }
    }
    return entries.map((entry) => {
      const dirent = entry as { name: string };
      const renamed = RENAMED.get(dirent.name);
      if (renamed === undefined) return entry;
      return Object.assign(Object.create(Object.getPrototypeOf(entry) as object), entry, {
        name: renamed,
      });
    });
  };
  return { ...real, readdir, stat, realpath, default: { ...real, readdir, stat, realpath } };
});

const fsReal = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");

let tmp: string;

beforeEach(async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  tmp = await fsReal.realpath(await fsReal.mkdtemp(path.join(os.tmpdir(), "bulk-names-")));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fsReal.rm(tmp, { recursive: true, force: true });
});

describe("upload_dir and folder names Console refuses", () => {
  it("reports the directory, creates nothing for it, and uploads nothing from it", async () => {
    const stub = makeConsole();
    await writeIn(tmp, "dir/ok/a.txt");
    await writeIn(tmp, "dir/bad/b.txt");

    const result = await run(
      uploadDirectory(
        { bucketId: BUCKET, localPath: path.join(tmp, "dir"), recursive: true },
        sandboxDeps(tmp),
      ),
      stub.layer,
    );

    expect(stub.creates.map((c) => c.name)).toEqual(["ok"]);
    expect(stub.uploads.map((u) => u.name)).toEqual(["a.txt"]);
    const bad = result.folders?.find((f) => f.path === "bad.");
    expect(bad).toMatchObject({ state: "failed", error: { code: "invalid_folder_name" } });
    expect(bad?.error?.message).toMatch(/period/);
  });

  it("counts every file below it in filesNotUploaded, so none goes unaccounted", async () => {
    const stub = makeConsole();
    await writeIn(tmp, "dir/bad/b.txt");
    await writeIn(tmp, "dir/bad/deeper/c.txt");

    const result = await run(
      uploadDirectory(
        { bucketId: BUCKET, localPath: path.join(tmp, "dir"), recursive: true },
        sandboxDeps(tmp),
      ),
      stub.layer,
    );

    expect(result.folders).toEqual([
      expect.objectContaining({ path: "bad.", state: "failed", filesNotUploaded: 2 }),
    ]);
    expect(stub.creates).toHaveLength(0);
    expect(stub.attempts).toHaveLength(0);
  });

  it(
    "does not count its files toward the call's file limit, which bounds uploads",
    { timeout: 60_000 },
    async () => {
      const stub = makeConsole();
      await writeIn(tmp, "dir/top.txt");
      await Promise.all(
        Array.from({ length: MAX_DIR_FILES + 1 }, (_, i) => writeIn(tmp, `dir/bad/${i}.txt`)),
      );

      const result = await run(
        uploadDirectory(
          { bucketId: BUCKET, localPath: path.join(tmp, "dir"), recursive: true },
          sandboxDeps(tmp),
        ),
        stub.layer,
      );

      expect(stub.uploads.map((u) => u.name)).toEqual(["top.txt"]);
      expect(result.folders).toEqual([
        expect.objectContaining({ path: "bad.", filesNotUploaded: MAX_DIR_FILES + 1 }),
      ]);
    },
  );

  it(
    "with asSubfolder, reports a refused name for the directory itself, whatever its size",
    { timeout: 60_000 },
    async () => {
      const stub = makeConsole();
      await Promise.all(
        Array.from({ length: MAX_DIR_FILES + 1 }, (_, i) => writeIn(tmp, `bad/${i}.txt`)),
      );

      const result = await run(
        uploadDirectory(
          {
            bucketId: BUCKET,
            localPath: path.join(tmp, "bad"),
            recursive: true,
            asSubfolder: true,
          },
          sandboxDeps(tmp),
        ),
        stub.layer,
      );

      expect(result.folders).toEqual([
        expect.objectContaining({
          state: "failed",
          filesNotUploaded: MAX_DIR_FILES + 1,
          error: expect.objectContaining({ code: "invalid_folder_name" }),
        }),
      ]);
      expect(stub.attempts).toHaveLength(0);
    },
  );

  it("does not count its files in notSent when a subtree holding it is handed back", async () => {
    const clock = testClock();
    const stub = makeConsole({ onUpload: () => clock.advance(BULK_START_BUDGET_MS + 1) });
    await writeIn(tmp, "dir/top.txt");
    await writeIn(tmp, "dir/sub/ok.txt");
    await writeIn(tmp, "dir/sub/bad/b.txt");

    const result = await run(
      uploadDirectory(
        { bucketId: BUCKET, localPath: path.join(tmp, "dir"), recursive: true },
        sandboxDeps(tmp, { now: clock.now }),
      ),
      stub.layer,
    );

    // `next` sends sub/ok.txt; sub/bad./b.txt can only ever be reported.
    expect(result.next).toHaveLength(1);
    expect(result.summary.notSent).toBe(1);
  });
});

describe("upload_dir and a subdirectory it cannot list", () => {
  it("leaves that subdirectory out, says so, and uploads the rest", async () => {
    const stub = makeConsole();
    await writeIn(tmp, "dir/top.txt");
    await writeIn(tmp, "dir/locked/secret.txt");
    await writeIn(tmp, "dir/open/o.txt");

    const result = await run(
      uploadDirectory(
        { bucketId: BUCKET, localPath: path.join(tmp, "dir"), recursive: true },
        sandboxDeps(tmp),
      ),
      stub.layer,
    );

    expect(result.skippedEntries).toEqual([{ path: "locked", reason: "unreadable" }]);
    expect(stub.creates.map((c) => c.name)).toEqual(["open"]);
    expect(stub.uploads.map((u) => u.name)).toEqual(["top.txt", "o.txt"]);
  });
});

describe("upload_dir and a link to a file", () => {
  it("stores the file once, under its own name, when the link sorts before it", async () => {
    const stub = makeConsole();
    await writeIn(tmp, "links/real.txt");

    const result = await run(
      uploadDirectory(
        { bucketId: BUCKET, localPath: path.join(tmp, "links"), recursive: true },
        sandboxDeps(tmp),
      ),
      stub.layer,
    );

    expect(stub.uploads.map((u) => u.name)).toEqual(["real.txt"]);
    expect(result.files.map((r) => [r.path, r.state, r.error?.code])).toEqual([
      ["real.txt", "queued", undefined],
      ["alias.txt", "skipped", "duplicate_path"],
    ]);
  });
});
