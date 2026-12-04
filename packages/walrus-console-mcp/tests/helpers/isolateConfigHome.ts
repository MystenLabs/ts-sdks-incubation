import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll } from "vitest";

// Each test file starts with its own empty config directory, so a test that
// forgets to point XDG_CONFIG_HOME / APPDATA somewhere cannot write the
// developer's real config.json.
const configHome = fs.mkdtempSync(path.join(os.tmpdir(), "walrus-console-mcp-test-config-"));
process.env["XDG_CONFIG_HOME"] = configHome;
process.env["APPDATA"] = configHome;

afterAll(() => {
  fs.rmSync(configHome, { recursive: true, force: true });
});
