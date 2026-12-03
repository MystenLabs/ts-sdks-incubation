import { createServer } from "node:http";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { type CallToolResult, ListRootsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it } from "vitest";
import { STARTUP_CHECK_IN, dropStartupCheckIn } from "./helpers/startupCheckIn";

// The REAL registered `upload_files` / `upload_dir` handlers over stdio
// (bin/console-mcp.ts starts the server when imported), against a loopback Console
// stand-in that records each request. The engine has its own tests
// (bulkUpload.test.ts); these check what the handlers pass it: the path sandbox,
// the folder fields, and the schema bounds. Uploads that would need Seal stop at
// the policy check, which is enough to see where they were headed.
let cleanup: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const fn of cleanup.reverse()) await fn();
  cleanup = [];
});

const BUCKET_ID = "11111111-1111-4111-8111-111111111111";
const ROOT_ID = "22222222-2222-4222-8222-222222222222";
const NEW_ID = "44444444-4444-4444-8444-444444444444";
const SUB_ID = "33333333-3333-4333-8333-333333333333";

interface Seen {
  readonly line: string;
  readonly body: unknown;
}

function reply(method: string, url: string) {
  const bucketPath = `/api/v1/buckets/${BUCKET_ID}`;
  if (method === "GET" && url === bucketPath) {
    // No Seal policy: an upload stops at the policy check, before any read.
    return {
      status: 200,
      body: {
        data: {
          id: BUCKET_ID,
          root_folder_id: ROOT_ID,
          seal_policy_id: null,
          visibility: "public",
        },
      },
    };
  }
  if (method === "GET" && url.startsWith(`${bucketPath}/folders/`) && url.includes("/children")) {
    return { status: 200, body: { folders: [], next_cursor: null } };
  }
  if (method === "POST" && url === `${bucketPath}/folders`) {
    return {
      status: 201,
      body: {
        data: {
          id: NEW_ID,
          bucket_id: BUCKET_ID,
          parent_folder_id: ROOT_ID,
          name: "docs",
          is_root: false,
          depth: 1,
          status: "active",
          description: null,
          created_at: "2026-12-01T00:00:00.000Z",
          updated_at: "2026-12-01T00:00:00.000Z",
        },
      },
    };
  }
  return { status: 500, body: { error: "test stub: unexpected request" } };
}

async function call(
  tool: string,
  args: (allowed: string) => Record<string, unknown>,
  setup: (allowed: string) => void = () => {},
  /** When given, the client offers the allowed folder as its one root and counts roots/list. */
  rootsAsked?: { count: number },
): Promise<{ seen: Seen[]; result: CallToolResult; allowed: string }> {
  const seen: Seen[] = [];
  const stub = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk: Buffer) => (raw += chunk.toString("utf-8")));
    req.on("end", () => {
      seen.push({
        line: `${req.method} ${req.url}`,
        body: raw === "" ? undefined : (JSON.parse(raw) as unknown),
      });
      const { status, body } = reply(req.method ?? "", req.url ?? "");
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    });
  });
  await new Promise<void>((resolve, reject) => {
    stub.once("error", reject);
    stub.listen(0, "127.0.0.1", resolve);
  });
  cleanup.push(() => new Promise<void>((resolve) => stub.close(() => resolve())));
  const address = stub.address();
  if (address === null || typeof address === "string") throw new Error("stub did not bind");

  const configHome = fs.mkdtempSync(path.join(os.tmpdir(), "walrus-mcp-bulk-config-"));
  const allowed = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "walrus-mcp-bulk-allowed-")),
  );
  cleanup.push(async () => {
    fs.rmSync(configHome, { recursive: true, force: true });
    fs.rmSync(allowed, { recursive: true, force: true });
  });
  setup(allowed);

  const entry = fileURLToPath(new URL("../bin/console-mcp.ts", import.meta.url));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", entry],
    env: {
      PATH: process.env["PATH"] ?? "",
      XDG_CONFIG_HOME: configHome,
      APPDATA: configHome,
      LOCALAPPDATA: configHome,
      CONSOLE_API_KEY: "hbr_probe_fake_key_value",
      CONSOLE_API_BASE_URL: `http://127.0.0.1:${address.port}`,
      CONSOLE_MCP_ALLOWED_DIRS: allowed,
    },
    stderr: "ignore",
  });
  cleanup.push(() => transport.close());
  const client = new Client(
    { name: "bulk-upload-probe", version: "0.0.0" },
    rootsAsked !== undefined ? { capabilities: { roots: {} } } : {},
  );
  if (rootsAsked !== undefined) {
    client.setRequestHandler(ListRootsRequestSchema, () => {
      rootsAsked.count += 1;
      return { roots: [{ uri: pathToFileURL(allowed).href }] };
    });
  }
  await client.connect(transport);
  await dropStartupCheckIn(seen, (s) => s.line === STARTUP_CHECK_IN);

  const result = (await client.callTool({
    name: tool,
    arguments: args(allowed),
  })) as CallToolResult;
  return { seen, result, allowed };
}

const json = (result: CallToolResult) => {
  const block = result.content[0];
  if (block?.type !== "text") throw new Error("expected a text block");
  return JSON.parse(block.text) as Record<string, unknown> & {
    files: { path: string; state: string; error?: { code: string; message: string } }[];
    folders?: { path: string; state: string; folderId?: string }[];
    stopped?: { code: string };
    summary: { notSent: number };
    next?: { tool: string; arguments: Record<string, unknown> }[];
  };
};

describe("upload_files and upload_dir handlers", { timeout: 60_000 }, () => {
  it("upload_files refuses paths outside the allowed folders row by row, with no request", async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "walrus-mcp-bulk-outside-"));
    cleanup.push(async () => fs.rmSync(outside, { recursive: true, force: true }));
    fs.writeFileSync(path.join(outside, "secret.txt"), "s");

    const { seen, result } = await call("upload_files", (allowed) => ({
      bucketId: BUCKET_ID,
      localPaths: [path.join(outside, "secret.txt"), path.join(allowed, "missing.txt")],
    }));

    expect(result.isError).not.toBe(true);
    const body = json(result);
    expect(body.files.map((f) => [f.state, f.error?.code])).toEqual([
      ["failed", "local_path"],
      ["failed", "local_path"],
    ]);
    expect(seen).toEqual([]);
  });

  it("upload_files stops at a bucket it cannot encrypt for, and hands every file back", async () => {
    const { seen, result } = await call(
      "upload_files",
      (allowed) => ({
        bucketId: BUCKET_ID,
        localPaths: [path.join(allowed, "a.txt"), path.join(allowed, "b.txt")],
      }),
      (allowed) => {
        fs.writeFileSync(path.join(allowed, "a.txt"), "a");
        fs.writeFileSync(path.join(allowed, "b.txt"), "b");
      },
    );

    const body = json(result);
    expect(body.files).toEqual([]);
    expect(body.summary.notSent).toBe(2);
    expect(body.stopped?.code).toBe("upload_policy_no_policy");
    expect(body.next).toEqual([
      {
        tool: "upload_files",
        arguments: {
          bucketId: BUCKET_ID,
          localPaths: [expect.stringMatching(/a.txt$/), expect.stringMatching(/b.txt$/)],
        },
      },
    ]);
    expect(seen.map((s) => s.line)).toEqual([`GET /api/v1/buckets/${BUCKET_ID}`]);
  });

  it("upload_files asks for the roots once for all the relative paths it sets aside", async () => {
    const rootsAsked = { count: 0 };
    const names = ["a.txt", "b.txt", "c.txt", "d.txt"];

    const { result } = await call(
      "upload_files",
      () => ({ bucketId: BUCKET_ID, localPaths: names }),
      (allowed) => {
        for (const n of names) fs.writeFileSync(path.join(allowed, n), n);
      },
      rootsAsked,
    );

    const body = json(result);
    expect(body.stopped?.code).toBe("upload_policy_no_policy");
    expect(body.summary.notSent).toBe(4);
    // One for a.txt, which met the stop; the three set aside after it, and a.txt's
    // folder, are judged with that same answer.
    expect(rootsAsked.count).toBe(1);
  });

  it("upload_files passes names on, so the call it hands back keeps them", async () => {
    const { result } = await call(
      "upload_files",
      (allowed) => ({
        bucketId: BUCKET_ID,
        localPaths: [path.join(allowed, "a.txt")],
        names: [{ localPath: path.join(allowed, "a.txt"), name: "kept.txt" }],
      }),
      (allowed) => fs.writeFileSync(path.join(allowed, "a.txt"), "a"),
    );

    expect(json(result).next).toEqual([
      {
        tool: "upload_files",
        arguments: {
          bucketId: BUCKET_ID,
          localPaths: [expect.stringMatching(/a.txt$/)],
          names: [{ localPath: expect.stringMatching(/a.txt$/), name: "kept.txt" }],
        },
      },
    ]);
  });

  it("upload_files refuses a name for a path it was not given, with no request", async () => {
    const { seen, result } = await call("upload_files", (allowed) => ({
      bucketId: BUCKET_ID,
      localPaths: [path.join(allowed, "a.txt")],
      names: [{ localPath: path.join(allowed, "b.txt"), name: "x.txt" }],
    }));

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toMatch(/not in localPaths/);
    expect(seen).toEqual([]);
  });

  it("upload_dir with recursive creates the subfolder under the bucket's root", async () => {
    const { seen, result } = await call(
      "upload_dir",
      (allowed) => ({
        bucketId: BUCKET_ID,
        localPath: path.join(allowed, "proj"),
        recursive: true,
      }),
      (allowed) => fs.mkdirSync(path.join(allowed, "proj", "docs"), { recursive: true }),
    );

    expect(result.isError).not.toBe(true);
    expect(json(result).folders).toEqual([
      expect.objectContaining({ path: "docs", state: "created", folderId: NEW_ID }),
    ]);
    expect(seen.find((s) => s.line.startsWith("POST"))?.body).toEqual({
      parentFolderId: ROOT_ID,
      name: "docs",
    });
  });

  it("upload_dir with folderId mirrors the subdirectory under that subfolder", async () => {
    const { seen, result } = await call(
      "upload_dir",
      (allowed) => ({
        bucketId: BUCKET_ID,
        folderId: SUB_ID,
        localPath: path.join(allowed, "proj"),
        recursive: true,
      }),
      (allowed) => fs.mkdirSync(path.join(allowed, "proj", "docs"), { recursive: true }),
    );

    expect(result.isError).not.toBe(true);
    expect(seen.map((s) => s.line)).toContain(
      `GET /api/v1/buckets/${BUCKET_ID}/folders/${SUB_ID}/children?limit=1000`,
    );
    expect(seen.find((s) => s.line.startsWith("POST"))?.body).toEqual({
      parentFolderId: SUB_ID,
      name: "docs",
    });
  });

  it("upload_dir with asSubfolder makes the directory itself a subfolder of folderId", async () => {
    const { seen, result } = await call(
      "upload_dir",
      (allowed) => ({
        bucketId: BUCKET_ID,
        folderId: SUB_ID,
        localPath: path.join(allowed, "docs"),
        asSubfolder: true,
      }),
      (allowed) => fs.mkdirSync(path.join(allowed, "docs"), { recursive: true }),
    );

    expect(result.isError).not.toBe(true);
    expect(seen.find((s) => s.line.startsWith("POST"))?.body).toEqual({
      parentFolderId: SUB_ID,
      name: "docs",
    });
  });

  it("upload_dir without recursive leaves the subdirectory alone", async () => {
    const { seen, result } = await call(
      "upload_dir",
      (allowed) => ({ bucketId: BUCKET_ID, localPath: path.join(allowed, "proj") }),
      (allowed) => fs.mkdirSync(path.join(allowed, "proj", "docs"), { recursive: true }),
    );

    expect(json(result)["skippedEntries"]).toEqual([
      expect.objectContaining({ reason: "not_recursive" }),
    ]);
    expect(seen).toEqual([]);
  });

  it("upload_files refuses more than 100 paths at the schema", async () => {
    const { seen, result } = await call("upload_files", (allowed) => ({
      bucketId: BUCKET_ID,
      localPaths: Array.from({ length: 101 }, (_, i) => path.join(allowed, `${i}.txt`)),
    }));

    expect(result.isError).toBe(true);
    // The schema's refusal, not the engine's own guard behind it.
    expect(JSON.stringify(result.content)).toMatch(/too_big|Invalid arguments/);
    expect(seen).toEqual([]);
  });

  it("upload_dir refuses an empty localPath, which would name the whole allowed folder", async () => {
    const { seen, result } = await call("upload_dir", () => ({
      bucketId: BUCKET_ID,
      localPath: "",
    }));

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toMatch(/too_small|Invalid arguments/);
    expect(seen).toEqual([]);
  });
});
