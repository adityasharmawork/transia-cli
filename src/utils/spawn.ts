/** Package managers ship as `.cmd` shims on Windows. */
const WINDOWS_SHIMS = new Set(["npm", "pnpm", "yarn", "npx"]);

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
