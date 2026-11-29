/**
 * Attribute ALLOW-list (E2-4, user decision 2026-11-29 — the industry standard,
 * matching Lingo.dev's compiler and eslint-plugin-i18next): only attributes that
 * carry user-facing copy are translatable. Everything else — className, href,
 * type, id, data-*, component props like variant/size/side, SVG geometry — is
 * left untouched, whether it is written bare, as a ternary or as a template.
 *
 * Why an allow-list: a wrong "yes" on a structural value breaks the app in every
 * translated locale (invisible in the source locale); a wrong "no" leaves one
 * string untranslated, fixable with one config line (apply.includeAttributes).
 */
export const DEFAULT_COPY_ATTRIBUTES = new Set<string>([
  "alt",
  "title",
  "placeholder",
  "label",
  "aria-label",
  "aria-description",
  "aria-placeholder",
  "aria-valuetext",
  "aria-roledescription",
  "xlink:title", // SVG tooltip text
  // Common copy props on design-system components.
  "description",
  "tooltip",
  "heading",
  "subheading",
  "subtitle",
  "caption",
  "message",
  "helperText",
  "emptyText",
  "summary",
  // `content` is copy on components (Tooltip/Popover) but not on <meta>.
  "content",
]);

/** Elements whose `content` attribute is metadata, not copy. */
const CONTENT_IS_METADATA = new Set(["meta"]);

export interface AttributePolicy {
  /** Extra copy attributes to translate (config: apply.includeAttributes). */
  include?: string[];
  /** Attributes never to translate (config: apply.excludeAttributes); wins over include. */
  exclude?: string[];
}

/**
 * next/image (and similar image components) use `placeholder` as a loading mode
 * ("blur" / "empty" / a data: URL), not as input hint text — translating it fails
 * the type check (whole apply rolled back) or throws at runtime.
 */
const IMAGE_PLACEHOLDER_VALUE = /^(?:blur|empty)$|^data:image\//;

/** True if this attribute's value is user-facing copy that should be translated. */
export function isCopyAttribute(
  name: string,
  elementName?: string,
  policy: AttributePolicy = {},
  value?: string,
): boolean {
  if (!name) return false;
  if (policy.exclude?.includes(name)) return false;
  if (policy.include?.includes(name)) return true;
  if (name === "content" && elementName && CONTENT_IS_METADATA.has(elementName)) return false;
  if (name === "placeholder") {
    if (elementName === "Image") return false;
    if (value !== undefined && IMAGE_PLACEHOLDER_VALUE.test(value.trim())) return false;
  }
  return DEFAULT_COPY_ATTRIBUTES.has(name);
}

/**
 * True if an attribute's value should NOT be translated. Kept as the inverse of
 * {@link isCopyAttribute} for existing callers.
 */
export function isExcludedAttribute(
  name: string,
  extra: string[] = [],
  include: string[] = [],
  elementName?: string,
): boolean {
  if (!name) return false;
  return !isCopyAttribute(name, elementName, { exclude: extra, include });
}
