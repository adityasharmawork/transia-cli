import type { Candidate } from "./candidates.js";
import { isCopyAttribute } from "./attributes.js";

/** Calls whose string arguments are styling tokens, never user copy. */
const STYLING_CALLS = new Set(["cn", "clsx", "cva", "tw", "twMerge", "cx", "styled"]);

/**
 * Calls that mean the string is already a translation key / already wrapped.
 * "rich" / "markup" are next-intl message METHODS (`t.rich("key", …)`): the
 * nearest-call name for the key argument of a member call is the property, so we
 * list the method name to keep `apply` idempotent on its own `t.rich()` output
 * (works even when `t` was shadowed to `tTransia.rich(...)`). Tradeoff: a string
 * inside an UNRELATED `.rich(...)`/`.markup(...)` call (some other library) is
 * then left untranslated — an accepted false-negative (cheap: one untranslated
 * string) over a false-positive that would re-wrap generated keys (corrupting).
 */
const TRANSLATION_CALLS = new Set([
  "t",
  "getTranslations",
  "useTranslations",
  "rich",
  "markup",
]);

/**
 * Predicate/membership calls whose string argument is a sentinel compared
 * against data, not copy. Translating it breaks control flow in non-source
 * locales exactly like `=== "active"` does.
 */
const PREDICATE_CALLS = new Set([
  "includes",
  "startsWith",
  "endsWith",
  "indexOf",
  "lastIndexOf",
  "has",
  "match",
  "test",
]);

/**
 * Decide whether a recorded candidate is user-facing copy that should be
 * translated. The recorder already keeps only literals that RENDER (see
 * literalSink in candidates.ts); among those, translate by default and reject
 * when the string is clearly not words —
 *   1. it is an operand of a comparison (sentinel, not copy),
 *   2. it sits inside a styling helper (cn/clsx/cva/...),
 *   3. it is already inside a t()/getTranslations() call (idempotency),
 *   4. it feeds an attribute that is not on the copy-attribute ALLOW-list
 *      (E2-4) — whatever the role (bare value, ternary branch, template).
 *
 * The asymmetry that drives this: a false "yes" on a sentinel breaks control
 * flow in the translated locale (expensive, invisible); a false "no" merely
 * leaves one string untranslated (cheap). So we reject the code-like cases and
 * translate everything else.
 */
export function isLikelyUserFacing(
  c: Candidate,
  excludeAttributes: string[] = [],
  includeAttributes: string[] = [],
): boolean {
  if (c.insideComparison) return false;
  if (c.insideCall && STYLING_CALLS.has(c.insideCall)) return false;
  if (c.insideCall && TRANSLATION_CALLS.has(c.insideCall)) return false;
  if (c.insideCall && PREDICATE_CALLS.has(c.insideCall)) return false;
  if (
    c.attribute !== undefined &&
    !isCopyAttribute(
      c.attribute,
      c.elementName,
      { exclude: excludeAttributes, include: includeAttributes },
      c.sanitized,
    )
  ) {
    return false;
  }
  return true;
}
