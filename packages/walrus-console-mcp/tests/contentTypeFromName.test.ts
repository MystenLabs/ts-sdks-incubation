import { describe, expect, it } from "vitest";
import { contentTypeFromName } from "../src/console/ConsoleApiClient";

describe("contentTypeFromName", () => {
  it("maps a known extension in any letter case", () => {
    expect(contentTypeFromName("report.PDF")).toBe("application/pdf");
  });

  it.each(["a.constructor", "a.__proto__", "A.Constructor"])(
    "gives octet-stream for %s, not a member every object inherits",
    (name) => {
      expect(contentTypeFromName(name)).toBe("application/octet-stream");
    },
  );
});
