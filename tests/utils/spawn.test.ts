import { describe, it, expect } from "vitest";
import { needsShell } from "../../src/utils/spawn";

// R8b: package managers are .cmd shims on Windows; Node only runs those through
// a shell (EINVAL/ENOENT otherwise). Everywhere else, never use a shell.
describe("needsShell", () => {
  it("npm / pnpm / yarn need a shell on Windows only", () => {
    for (const pm of ["npm", "pnpm", "yarn"]) {
      expect(needsShell(pm, "win32")).toBe(true);
      expect(needsShell(pm, "darwin")).toBe(false);
      expect(needsShell(pm, "linux")).toBe(false);
    }
  });
  it("real executables never get a shell", () => {
    expect(needsShell("git", "win32")).toBe(false);
    expect(needsShell(process.execPath, "win32")).toBe(false);
  });
});
