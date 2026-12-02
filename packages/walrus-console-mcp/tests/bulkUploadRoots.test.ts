import { createServer } from "node:http";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ListRootsRequestSchema, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it } from "vitest";
import { STARTUP_CHECK_IN, dropStartupCheckIn } from "./helpers/startupCheckIn";

// The REAL upload_dir handler over stdio, with a client that grants one workspace
// folder through roots/list and then fails every later roots/list. A bulk call checks
// each file against the roots, so one failed request mid-batch must not drop them.
let cleanup: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const fn of cleanup.reverse()) await fn();
  cleanup = [];
});

const BUCKET_ID = "11111111-1111-4111-8111-111111111111";
const ROOT_ID = "22222222-2222-4222-8222-222222222222";

function tmp(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  cleanup.push(async () => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function uploadDirWithFlakyRoots(workspace: string, answeredRoots: number) {
  const seen: string[] = [];
  const stub = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      seen.push(`${req.method} ${req.url}`);
      const bucket = req.method === "GET" && req.url === `/api/v1/buckets/${BUCKET_ID}`;
      res.writeHead(bucket ? 200 : 500, { "content-type": "application/json" });
      res.end(
        JSON.stringify(
          bucket
            ? { data: { id: BUCKET_ID, root_folder_id: ROOT_ID, seal_policy_id: null } }
            : { error: "test stub: unexpected request" },
        ),
      );
    });
  });
  await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => new Promise<void>((resolve) => stub.close(() => resolve())));
  const address = stub.address();
  if (address === null || typeof address === "string") throw new Error("stub did not bind");

  const configHome = tmp("walrus-mcp-roots-config-");
  const entry = fileURLToPath(new URL("../bin/console-mcp.ts", import.meta.url));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", entry],
    env: {
      PATH: process.env["PATH"] ?? "",
      HOME: tmp("walrus-mcp-roots-home-"),
      XDG_CONFIG_HOME: configHome,
      APPDATA: configHome,
      LOCALAPPDATA: configHome,
      CONSOLE_API_KEY: "hbr_probe_fake_key_value",
      CONSOLE_API_BASE_URL: `http://127.0.0.1:${address.port}`,
    },
    stderr: "ignore",
  });
  cleanup.push(() => transport.close());

  const client = new Client(
    { name: "bulk-roots-probe", version: "0.0.0" },
    { capabilities: { roots: {} } },
  );
  let rootsCalls = 0;
  client.setRequestHandler(ListRootsRequestSchema, async () => {
    rootsCalls += 1;
    if (rootsCalls > answeredRoots) throw new Error("roots/list timed out");
    return { roots: [{ uri: pathToFileURL(workspace).href }] };
  });
  await client.connect(transport);
  await dropStartupCheckIn(seen, (line) => line === STARTUP_CHECK_IN);

  const result = (await client.callTool({
    name: "upload_dir",
    arguments: { bucketId: BUCKET_ID, localPath: workspace },
  })) as CallToolResult;
  const block = result.content[0];
  if (block?.type !== "text") throw new Error("expected a text block");
  const body = JSON.parse(block.text) as {
    files: { path: string; state: string; error?: { code: string } }[];
  };
  return { files: body.files, seen, rootsCalls };
}

describe("upload_dir when roots/list fails partway through", { timeout: 60_000 }, () => {
  it("keeps the workspace folder for every file after the first answer", async () => {
    const workspace = tmp("walrus-mcp-roots-ws-");
    fs.writeFileSync(path.join(workspace, "a.txt"), "a");
    fs.writeFileSync(path.join(workspace, "b.txt"), "b");

    const { files, rootsCalls } = await uploadDirWithFlakyRoots(workspace, 1);

    expect(rootsCalls).toBeGreaterThan(1);
    expect(files.filter((f) => f.error?.code === "local_path")).toEqual([]);
  }, 30_000);
});

// R7 (clud-bot round 4): each file of a bulk call reruns the folder selection,
// a roots/list included. The remembered view keeps a success but not a failure,
// so a client that answers once and then never answers costs roots/list's 1.5 s
// timeout on every file.
async function uploadFilesWithSilentRoots(workspace: string, localPaths: string[]) {
  const seen: string[] = [];
  const stub = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      seen.push(`${req.method} ${req.url}`);
      const bucket = req.method === "GET" && req.url === `/api/v1/buckets/${BUCKET_ID}`;
      res.writeHead(bucket ? 200 : 500, { "content-type": "application/json" });
      res.end(
        JSON.stringify(
          bucket
            ? { data: { id: BUCKET_ID, root_folder_id: ROOT_ID, seal_policy_id: null } }
            : { error: "test stub: unexpected request" },
        ),
      );
    });
  });
  await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => new Promise<void>((resolve) => stub.close(() => resolve())));
  const address = stub.address();
  if (address === null || typeof address === "string") throw new Error("stub did not bind");

  const configHome = tmp("walrus-mcp-roots-config-");
  const entry = fileURLToPath(new URL("../bin/console-mcp.ts", import.meta.url));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", entry],
    env: {
      PATH: process.env["PATH"] ?? "",
      HOME: tmp("walrus-mcp-roots-home-"),
      XDG_CONFIG_HOME: configHome,
      APPDATA: configHome,
      LOCALAPPDATA: configHome,
      CONSOLE_API_KEY: "hbr_probe_fake_key_value",
      CONSOLE_API_BASE_URL: `http://127.0.0.1:${address.port}`,
    },
    stderr: "ignore",
  });
  cleanup.push(() => transport.close());

  const client = new Client(
    { name: "bulk-roots-probe", version: "0.0.0" },
    { capabilities: { roots: {} } },
  );
  let rootsCalls = 0;
  client.setRequestHandler(ListRootsRequestSchema, async () => {
    rootsCalls += 1;
    // Never settles: the server's own 1.5 s timeout is what ends the request.
    if (rootsCalls > 1) return new Promise<never>(() => {});
    return { roots: [{ uri: pathToFileURL(workspace).href }] };
  });
  await client.connect(transport);
  await dropStartupCheckIn(seen, (line) => line === STARTUP_CHECK_IN);

  const before = rootsCalls;
  const started = performance.now();
  const result = (await client.callTool({
    name: "upload_files",
    arguments: { bucketId: BUCKET_ID, localPaths },
  })) as CallToolResult;
  const elapsedMs = performance.now() - started;
  const block = result.content[0];
  if (block?.type !== "text") throw new Error("expected a text block");
  const body = JSON.parse(block.text) as {
    files: { path: string; state: string; error?: { code: string; message: string } }[];
  };
  return { files: body.files, rootsBefore: before, rootsCalls: rootsCalls - before, elapsedMs };
}

describe("upload_files when roots/list answers once and then never", { timeout: 60_000 }, () => {
  it("R7: asks roots/list at most twice for five paths, not once per path", async () => {
    const workspace = tmp("walrus-mcp-roots-ws-");
    // Subdirectories, so every path is resolved and refused on its own row with
    // no Console request: the stub has no Seal policy to upload under, and a
    // refused upload would stop the batch after the first path.
    const paths = ["a", "b", "c", "d", "e"].map((n) => {
      const p = path.join(workspace, n);
      fs.mkdirSync(p);
      return p;
    });

    const { files, rootsBefore, rootsCalls, elapsedMs } = await uploadFilesWithSilentRoots(
      workspace,
      paths,
    );
    process.stdout.write(
      `\n[R7] roots/list before the call: ${rootsBefore}; during it: ${rootsCalls}; ` +
        `call took ${Math.round(elapsedMs)} ms; rows: ` +
        `${JSON.stringify(files.map((f) => [path.basename(f.path), f.state, f.error?.message.replaceAll(workspace, "<ws>")]))}\n`,
    );

    expect(rootsBefore).toBe(0);
    // Each path got past the sandbox on the remembered roots.
    expect(files.map((f) => f.error?.message)).toEqual(
      paths.map((p) => `${p} is not a file. Not uploaded; use upload_dir for a directory.`),
    );
    expect(rootsCalls).toBeLessThanOrEqual(2);
    expect(elapsedMs).toBeLessThan(4_000);
  }, 45_000);
});
