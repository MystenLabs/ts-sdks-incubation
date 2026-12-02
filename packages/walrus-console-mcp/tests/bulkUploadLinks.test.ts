import * as os from "node:os";
import * as path from "node:path";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConsoleApiClient } from "../src/console/ConsoleApiClient";
import type { ConsoleStorageService } from "../src/console/ConsoleStorageService";
import {
  BULK_START_BUDGET_MS,
  type BulkNextCall,
  type BulkUploadResult,
  uploadDirectory,
  uploadFilesInBulk,
} from "../src/console/bulkUpload";
import { BucketId, FolderId } from "../src/console/types";
import {
  BUCKET,
  ROOT,
  makeConsole,
  run,
  sandboxDeps,
  testClock,
  writeIn,
} from "./helpers/bulkUploadHarness";

/**
 * COMG-1088: `upload_dir` and links to files, on every platform. A file link
 * needs Developer Mode on Windows, so the directory listing reports each entry
 * of `links` (link path → target path) as a symbolic link, and `stat` and
 * `realpath` follow it as they would a real one. bulkUpload.test.ts runs the
 * same hidden-target tree with real links where the platform allows them.
 */
const links = vi.hoisted(() => new Map<string, string>());

vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  const { basename, dirname } = await import("node:path");
  const follow = (p: unknown) => links.get(String(p)) ?? String(p);
  const stat = (p: string, ...rest: unknown[]) =>
    (real.stat as (...a: unknown[]) => unknown)(follow(p), ...rest);
  const realpath = (p: string, ...rest: unknown[]) =>
    (real.realpath as (...a: unknown[]) => unknown)(follow(p), ...rest);
  const readdir = async (...args: Parameters<typeof real.readdir>) => {
    const entries = (await real.readdir(...args)) as unknown[];
    for (const link of links.keys()) {
      if (dirname(link) !== String(args[0])) continue;
      entries.push({
        name: basename(link),
        parentPath: dirname(link),
        isSymbolicLink: () => true,
        isFile: () => false,
        isDirectory: () => false,
      });
    }
    return entries;
  };
  return { ...real, readdir, stat, realpath, default: { ...real, readdir, stat, realpath } };
});

const fsReal = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");

let tmp: string;

beforeEach(async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  tmp = await fsReal.realpath(await fsReal.mkdtemp(path.join(os.tmpdir(), "bulk-links-")));
});

afterEach(async () => {
  vi.restoreAllMocks();
  links.clear();
  await fsReal.rm(tmp, { recursive: true, force: true });
});

const at = (...parts: string[]) => path.join(tmp, ...parts);
const write = (rel: string, content = "x") => writeIn(tmp, rel, content);
const link = (rel: string, target: string) => void links.set(at(rel), target);

describe("upload_dir and a link whose target a mirror leaves out", () => {
  it("skips a link to a hidden entry or a credential name, wherever it points", async () => {
    const stub = makeConsole();
    await write("dir/.env", "SECRET=1");
    await write(".ssh/config", "Host x");
    await write("keys/id_ed25519", "key");
    await write("shared/ok.txt", "fine");
    await write("dir/visible.txt");
    link("dir/notes.txt", at("dir", ".env"));
    link("dir/cfg.txt", at(".ssh", "config"));
    link("dir/k.txt", at("keys", "id_ed25519"));
    link("dir/ok-link.txt", at("shared", "ok.txt"));

    const result = await run(
      uploadDirectory(
        { bucketId: BUCKET, localPath: at("dir"), recursive: true },
        sandboxDeps(tmp),
      ),
      stub.layer,
    );

    expect(stub.uploads.map((u) => u.name)).toEqual(["ok-link.txt", "visible.txt"]);
    expect(result.skippedEntries).toEqual([
      { path: ".env", reason: "hidden" },
      { path: "cfg.txt", reason: "hidden" },
      { path: "k.txt", reason: "sensitive" },
      { path: "notes.txt", reason: "hidden" },
    ]);
  });

  it("judges the target below the directory, not the folders the directory sits in", async () => {
    const stub = makeConsole();
    // The directory itself is under a hidden one the user chose to upload from.
    await write(".work/site/index.html");
    await write(".work/shared/logo.png");
    link(".work/site/logo.png", at(".work", "shared", "logo.png"));

    const result = await run(
      uploadDirectory(
        { bucketId: BUCKET, localPath: at(".work", "site"), recursive: true },
        sandboxDeps(tmp),
      ),
      stub.layer,
    );

    expect(stub.uploads.map((u) => u.name)).toEqual(["index.html", "logo.png"]);
    expect(result.skippedEntries).toBeUndefined();
  });

  it("skips a link into a system directory, as the walk skips the directory", async () => {
    const stub = makeConsole();
    await write("dir/$RECYCLE.BIN/deleted.txt");
    link("dir/r.txt", at("dir", "$RECYCLE.BIN", "deleted.txt"));

    const result = await run(
      uploadDirectory(
        { bucketId: BUCKET, localPath: at("dir"), recursive: true },
        sandboxDeps(tmp),
      ),
      stub.layer,
    );

    expect(stub.attempts).toHaveLength(0);
    expect(result.skippedEntries).toEqual([
      { path: "$RECYCLE.BIN", reason: "system" },
      { path: "r.txt", reason: "system" },
    ]);
  });
});

describe("upload_dir, a link left for `next`", () => {
  const send = (call: BulkNextCall, layer: Parameters<typeof run>[1]) => {
    const bucketId = BucketId.make(call.arguments.bucketId);
    const folderId =
      call.arguments.folderId !== undefined ? FolderId.make(call.arguments.folderId) : undefined;
    const effect: Effect.Effect<
      BulkUploadResult,
      unknown,
      ConsoleStorageService | ConsoleApiClient
    > =
      call.tool === "upload_files"
        ? uploadFilesInBulk({ ...call.arguments, bucketId, folderId }, sandboxDeps(tmp))
        : uploadDirectory({ ...call.arguments, bucketId, folderId }, sandboxDeps(tmp));
    return run(effect, layer);
  };

  it("keeps the link's own name, and stores a linked target once, as an uncut run does", async () => {
    await write("tree/a00.txt");
    await write("tree/a01.txt");
    await write("tree/target-here.txt");
    await write("elsewhere/target.txt");
    // Sorted before its target, so the link is the one stored and the target the duplicate.
    link("tree/b-link.txt", at("tree", "target-here.txt"));
    link("tree/zz-link.txt", at("elsewhere", "target.txt"));

    const uncut = makeConsole();
    await run(
      uploadDirectory(
        { bucketId: BUCKET, localPath: at("tree"), recursive: true },
        sandboxDeps(tmp),
      ),
      uncut.layer,
    );

    // The budget is spent by the first upload: everything after it goes to `next`.
    const clock = testClock();
    const stub = makeConsole({ onUpload: () => clock.advance(BULK_START_BUDGET_MS + 1) });
    const first = await run(
      uploadDirectory(
        { bucketId: BUCKET, localPath: at("tree"), recursive: true },
        sandboxDeps(tmp, { now: clock.now }),
      ),
      stub.layer,
    );

    expect(first.next).toEqual([
      {
        tool: "upload_files",
        arguments: {
          bucketId: BUCKET,
          localPaths: [
            at("tree", "a01.txt"),
            at("tree", "b-link.txt"),
            // The same file as b-link.txt, already set aside: not handed back twice.
            at("tree", "zz-link.txt"),
          ],
          names: [
            { localPath: at("tree", "b-link.txt"), name: "b-link.txt" },
            { localPath: at("tree", "zz-link.txt"), name: "zz-link.txt" },
          ],
        },
      },
    ]);
    await send(first.next![0]!, stub.layer);

    expect(uncut.storedIn(ROOT)).toEqual(["a00.txt", "a01.txt", "b-link.txt", "zz-link.txt"]);
    expect(stub.storedIn(ROOT)).toEqual(uncut.storedIn(ROOT));
  });
});
