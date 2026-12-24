import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getConfigFilePath } from "../src/configFile.js";
import {
  ALLOWED_DIRS_ENV,
  selectAllowedDirs,
  type RootsCapableServer,
} from "../src/pathSandbox.js";

// Once a config file exists, the sandbox compares every candidate root and Home with the stored
// credential files by identity, walking each one's ancestors up to the drive root. On Windows the
// namespaced drive root (`\\?\C:\`) fails lstat with EISDIR, which used to drop every root. This
// runs on every platform; the Windows CI job is where it guards that walk.

let root: string;
let work: string;
let saved: string;
const noRoots: RootsCapableServer = {
  getClientCapabilities: () => ({}),
  listRoots: async () => ({ roots: [] }),
};

beforeEach(() => {
  // The native realpath expands an 8.3 short name (RUNNER~1) the way the sandbox does.
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "walrus-drive-root-")));
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("CONSOLE_")) vi.stubEnv(key, "");
  }
  vi.stubEnv("XDG_CONFIG_HOME", join(root, "config"));
  vi.stubEnv("APPDATA", join(root, "config"));
  mkdirSync(join(root, "config", "walrus-console-mcp"), { recursive: true });
  work = join(root, "work");
  saved = join(root, "saved");
  mkdirSync(work);
  mkdirSync(saved);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe("allowed folders with a config file present", () => {
  it("keeps an environment folder", async () => {
    writeFileSync(getConfigFilePath(), JSON.stringify({}));
    const folders = await selectAllowedDirs(noRoots, "Source", { [ALLOWED_DIRS_ENV]: work });
    expect(folders.rootDirs).toEqual([work]);
  });

  it("keeps a shared saved folder beside an environment folder", async () => {
    writeFileSync(
      getConfigFilePath(),
      JSON.stringify({ allowedDirs: [saved], allowedDirsScope: "shared" }),
    );
    const folders = await selectAllowedDirs(noRoots, "Source", { [ALLOWED_DIRS_ENV]: work });
    expect(folders.rootDirs).toEqual([work, saved]);
  });

  // Windows only: toNamespacedPath does nothing elsewhere, so `HOME=/` would not reach the failure.
  it.runIf(process.platform === "win32")(
    "keeps saved folders when Home is itself a drive root",
    async () => {
      vi.stubEnv("USERPROFILE", parse(root).root);
      writeFileSync(getConfigFilePath(), JSON.stringify({ allowedDirs: [saved] }));
      const folders = await selectAllowedDirs(noRoots, "Source", {});
      expect(folders.savedDirsUnavailable).toBe(false);
      expect(folders.rootDirs).toEqual([saved]);
    },
  );
});
