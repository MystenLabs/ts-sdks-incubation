import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { uploadDirectory, uploadFilesInBulk } from "../src/console/bulkUpload";
import { BUCKET, makeConsole, run, sandboxDeps, writeIn } from "./helpers/bulkUploadHarness";

/**
 * A file system that reports no inode (`ino` 0, as some Windows and network
 * file systems do): every `stat` here answers with `ino` 0, so a duplicate is
 * known by its real path alone.
 */
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  // Kept as the same object, so isFile() and the other methods stay.
  const stat = async (p: string, opts?: { bigint?: boolean }) =>
    opts?.bigint === true
      ? Object.assign(await real.stat(p, { bigint: true }), { ino: 0n })
      : Object.assign(await real.stat(p), { ino: 0 });
  return { ...real, stat, default: { ...real, stat } };
});

const fsReal = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");

let tmp: string;

beforeEach(async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  tmp = await fsReal.realpath(await fsReal.mkdtemp(path.join(os.tmpdir(), "bulk-no-inode-")));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fsReal.rm(tmp, { recursive: true, force: true });
});

describe("bulk uploads on a file system with no inode numbers", () => {
  it("sends every file of a directory", async () => {
    const stub = makeConsole();
    await writeIn(tmp, "dir/a.txt");
    await writeIn(tmp, "dir/b.txt");

    const result = await run(
      uploadDirectory(
        { bucketId: BUCKET, localPath: path.join(tmp, "dir"), recursive: true },
        sandboxDeps(tmp),
      ),
      stub.layer,
    );

    expect(result.files.map((r) => [r.path, r.state, r.error?.code])).toEqual([
      ["a.txt", "queued", undefined],
      ["b.txt", "queued", undefined],
    ]);
  });

  it("still sends a path listed twice once", async () => {
    const stub = makeConsole();
    const a = await writeIn(tmp, "a.txt");
    const b = await writeIn(tmp, "b.txt");

    const result = await run(
      uploadFilesInBulk({ bucketId: BUCKET, localPaths: [a, b, a] }, sandboxDeps(tmp)),
      stub.layer,
    );

    expect(result.files.map((r) => r.state)).toEqual(["queued", "queued", "skipped"]);
    expect(stub.uploads.map((u) => u.name)).toEqual(["a.txt", "b.txt"]);
  });
});
