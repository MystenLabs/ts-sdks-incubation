import { expect } from "vitest";

/**
 * Checks POSIX permission bits. Windows has none to check: `fs.stat` reports
 * 0o666, or 0o444 for a read-only file, whatever mode the code asked for, so
 * there this asserts nothing and the Linux job keeps the signal. The rest of
 * the test still runs on Windows.
 */
export function expectPosixMode(actual: number, expected: number): void {
  if (process.platform === "win32") return;
  expect(actual).toBe(expected);
}
