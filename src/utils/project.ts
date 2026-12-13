import { existsSync, readdirSync } from "node:fs";
import { resolve } from "node:path";

/**
 * Is this a TypeScript project? Generated files must match: a `.ts` file in a
 * JavaScript Next app makes `next build` demand a TypeScript install (audit
 * C3-4). TypeScript = a tsconfig.json, or any TS signal (Next writes the
 * tsconfig itself on first run): next.config.ts, a .tsx root layout or entry.
 */
export function isTypeScriptProject(projectRoot: string): boolean {
  return [
    "tsconfig.json",
    "next.config.ts",
    "next.config.mts",
    "app/layout.tsx",
    "src/app/layout.tsx",
    // SEO prefix mode: the root layout lives under [locale] once routes move.
    "app/[locale]/layout.tsx",
    "src/app/[locale]/layout.tsx",
    "src/main.tsx",
    "src/index.tsx",
  ].some((f) => existsSync(resolve(projectRoot, f))) ||
    // …or any .ts/.tsx file at the top of the app / src directories (or of a
    // [locale] segment).
    ["app", "src/app", "src", "app/[locale]", "src/app/[locale]"].some((d) => {
      try {
        return readdirSync(resolve(projectRoot, d)).some((n) => /\.(ts|tsx)$/.test(n) && !n.endsWith(".d.ts"));
      } catch {
        return false;
      }
    });
}

