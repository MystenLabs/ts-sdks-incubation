import * as os from "node:os";
import { expect, it } from "vitest";
import { getConfigDir } from "../src/configFile.js";

it("resolves the config directory under the temp dir, never the developer's own", () => {
  expect(getConfigDir().startsWith(os.tmpdir())).toBe(true);
});
