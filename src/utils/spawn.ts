/** Package managers ship as `.cmd` shims on Windows. */
// bun too: installed through npm it is a `bun.cmd` shim (R11 review).
const WINDOWS_SHIMS = new Set(["npm", "pnpm", "yarn", "npx", "bun"]);

/**
 * Does spawning `cmd` need `shell: true`? On Windows, `npm`/`pnpm`/`yarn` are
 * `.cmd` shims, which Node refuses to run without a shell (EINVAL since the
 * 2024 security fix, ENOENT before). Callers pass only fixed arguments (package
 * names chosen by the CLI), so the shell sees nothing user-controlled. Real
 * executables (git, node) never get a shell.
 */
export function needsShell(cmd: string, platform: NodeJS.Platform = process.platform): boolean {
  return platform === "win32" && WINDOWS_SHIMS.has(cmd);
}

/**
 * How to spawn `cmd args…`: directly everywhere, except a Windows shim, which
 * runs as ONE command string through the shell (an args array with
 * `shell: true` is deprecated — DEP0190 — and joined unescaped anyway).
 */
export function spawnCommand(
  cmd: string,
  args: string[],
  platform: NodeJS.Platform = process.platform,
): { file: string; args: string[]; shell: boolean } {
  return needsShell(cmd, platform)
    ? { file: [cmd, ...args].join(" "), args: [], shell: true }
    : { file: cmd, args, shell: false };
}
