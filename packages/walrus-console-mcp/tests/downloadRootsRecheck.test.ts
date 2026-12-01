import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  rememberRoots,
  resolveDownloadDestWithinRoots,
  type RootsCapableServer,
} from "../src/pathSandbox.js";

let root: string;
let workspace: string;
let other: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "walrus-recheck-")));
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("CONSOLE_")) vi.stubEnv(key, "");
  }
  vi.stubEnv("XDG_CONFIG_HOME", join(root, "config"));
  vi.stubEnv("APPDATA", join(root, "config"));
  workspace = join(root, "workspace");
  other = join(root, "other");
  mkdirSync(workspace);
  mkdirSync(other);
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

/** A client whose `roots/list` gives each answer in turn; an Error answer is thrown. */
function client(...answers: Array<string | Error>): RootsCapableServer {
  let call = 0;
  return {
    getClientCapabilities: () => ({ roots: {} }),
    listRoots: async () => {
      const answer = answers[Math.min(call++, answers.length - 1)];
      if (answer instanceof Error) throw answer;
      return { roots: [{ uri: pathToFileURL(answer ?? "").href }] };
    },
  };
}

const resolveTwice = async (server: RootsCapableServer) => {
  const first = await resolveDownloadDestWithinRoots(server, "out.txt", "Destination", {});
  const recheck = resolveDownloadDestWithinRoots(server, "out.txt", "Destination", {});
  return { first, recheck };
};

describe("the download recheck against the client's roots", () => {
  it("keeps a workspace-only destination when the recheck's roots request fails", async () => {
    const { first, recheck } = await resolveTwice(
      rememberRoots(client(workspace, new Error("roots/list timed out"))),
    );

    expect(first).toBe(join(workspace, "out.txt"));
    await expect(recheck).resolves.toBe(first);
  });

  it("still follows a roots answer that changed during the request", async () => {
    const { first, recheck } = await resolveTwice(rememberRoots(client(workspace, other)));

    expect(first).toBe(join(workspace, "out.txt"));
    await expect(recheck).resolves.toBe(join(other, "out.txt"));
  });

  it("refuses when the first roots request already failed", async () => {
    await expect(
      resolveDownloadDestWithinRoots(
        rememberRoots(client(new Error("roots/list timed out"))),
        "out.txt",
        "Destination",
        {},
      ),
    ).rejects.toThrow(/none of the configured folders/);
  });
});
