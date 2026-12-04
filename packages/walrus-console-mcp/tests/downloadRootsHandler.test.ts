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

// The REAL download_file handler over stdio, with a client that grants one workspace
// folder through roots/list and then fails every later roots/list. The handler checks
// the destination before the transfer and again just before the write; the second
// check must use the first answer, not drop the workspace. Seal's decrypt is replaced
// (tests/helpers/fakeSealHook.mjs), since a real one needs Seal's key servers.
let cleanup: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const fn of cleanup.reverse()) await fn();
  cleanup = [];
});

const BUCKET_ID = "11111111-1111-4111-8111-111111111111";
const FILE_ID = "33333333-3333-4333-8333-333333333333";
const CONTENT = "downloaded bytes";

function tmp(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  cleanup.push(async () => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function answer(url: string | undefined): { status: number; body: string } {
  const json = (data: unknown) => ({ status: 200, body: JSON.stringify({ data }) });
  if (url === `/api/v1/buckets/${BUCKET_ID}`) {
    return json({
      id: BUCKET_ID,
      name: "b",
      visibility: "private",
      seal_policy_id: `0x${"22".repeat(32)}`,
      creator: `0x${"11".repeat(32)}`,
    });
  }
  if (url === `/api/v1/buckets/${BUCKET_ID}/files/${FILE_ID}`) {
    return json({ id: FILE_ID, name: "out.txt", metadata: null });
  }
  if (url === `/api/v1/buckets/${BUCKET_ID}/files/${FILE_ID}/download`) {
    return { status: 200, body: CONTENT };
  }
  return { status: 500, body: JSON.stringify({ error: "test stub: unexpected request" }) };
}

async function downloadWithFlakyRoots(workspace: string, destPath: string) {
  const seen: string[] = [];
  const stub = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      seen.push(`${req.method} ${req.url}`);
      const { status, body } = answer(req.url);
      res.writeHead(status, { "content-type": "application/octet-stream" });
      res.end(body);
    });
  });
  await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => new Promise<void>((resolve) => stub.close(() => resolve())));
  const address = stub.address();
  if (address === null || typeof address === "string") throw new Error("stub did not bind");

  const configHome = tmp("walrus-mcp-dlroots-config-");
  const entry = fileURLToPath(new URL("../bin/console-mcp.ts", import.meta.url));
  const hook = fileURLToPath(new URL("./helpers/fakeSealHook.mjs", import.meta.url));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", "--import", pathToFileURL(hook).href, entry],
    env: {
      PATH: process.env["PATH"] ?? "",
      HOME: tmp("walrus-mcp-dlroots-home-"),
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
    { name: "download-roots-probe", version: "0.0.0" },
    { capabilities: { roots: {} } },
  );
  let rootsCalls = 0;
  client.setRequestHandler(ListRootsRequestSchema, async () => {
    rootsCalls += 1;
    if (rootsCalls > 1) throw new Error("roots/list timed out");
    return { roots: [{ uri: pathToFileURL(workspace).href }] };
  });
  await client.connect(transport);
  await dropStartupCheckIn(seen, (line) => line === STARTUP_CHECK_IN);

  const result = (await client.callTool({
    name: "download_file",
    arguments: { bucketId: BUCKET_ID, fileId: FILE_ID, destPath },
  })) as CallToolResult;
  const block = result.content[0];
  if (block?.type !== "text") throw new Error("expected a text block");
  return { text: block.text, isError: result.isError === true, seen, rootsCalls };
}

describe("download_file when roots/list fails after the first answer", { timeout: 60_000 }, () => {
  it("still writes the file into the workspace", async () => {
    const workspace = tmp("walrus-mcp-dlroots-ws-");
    const destPath = path.join(workspace, "out.txt");

    const { text, isError, seen, rootsCalls } = await downloadWithFlakyRoots(workspace, destPath);

    expect(seen).toContain(`GET /api/v1/buckets/${BUCKET_ID}/files/${FILE_ID}/download`);
    expect({ isError, text }).toMatchObject({ isError: false });
    expect(rootsCalls).toBeGreaterThan(1);
    expect(fs.readFileSync(destPath, "utf8")).toBe(CONTENT);
  }, 30_000);
});
