// Attribute policy lives in ./attributes.ts (copy-attribute allow-list).

// --- String content filters ---

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const URL_REGEX = /^(https?:\/\/|mailto:|tel:|ftp:\/\/)/i;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const FILE_PATH_REGEX = /^[./\\].*\.[a-zA-Z]{1,5}$/;
// A constant-shaped token (API_KEY, HTTP2, V2_FLAG): all caps WITH a digit or
// underscore. A bare all-caps word ("NEW", "FAQ", "SALE") is badge/nav copy when
// it renders (audit A3-13) — the recorder only keeps rendering literals.
const CONSTANT_REGEX = /^[A-Z][A-Z0-9_]*[0-9_][A-Z0-9_]*$/;
// Tailwind-style utility classes. A token is a bare utility word (`flex`) or a
// prefix with a value (`p-4`, `bg-blue-500`), with optional variants (`md:`,
// `hover:`) and a negative sign. The STRICT vocabulary (what a lone word must
// match) is the historical list; multi-token class lists may use the wider one.
const STRICT_BARE = "flex|grid|block|inline|hidden|relative|absolute|fixed|sticky|rounded|shadow|transition|animate|resize|appearance|outline|ring|truncate|sr-only|inline-block|inline-flex";
const EXTRA_BARE = "static|border|italic|underline|uppercase|lowercase|capitalize|container|contents|grow|shrink|visible|invisible";
const STRICT_PREFIX = "p|px|py|pt|pb|pl|pr|m|mx|my|mt|mb|ml|mr|w|h|bg|text|border|font|items|justify|gap|space|overflow|z|opacity|cursor|select";
const EXTRA_PREFIX =
  "ps|pe|ms|me|size|min-w|max-w|min-h|max-h|content|self|place|top|left|right|bottom|inset|col|row|grid-cols|grid-rows|" +
  "leading|tracking|rounded|shadow|ring|outline|fill|stroke|from|via|to|order|basis|aspect|object|duration|ease|delay|" +
  "scale|rotate|translate-x|translate-y|divide|decoration|line-clamp|whitespace|break|list|align|blur|backdrop|pointer-events";
const VALUE = "[\\w./\\[\\]%#:-]+";
const classToken = (bare: string, prefix: string) =>
  new RegExp(`^(?:[a-z0-9-]+:)*-?(?:(?:${bare})(?:-${VALUE})?|(?:${prefix})-${VALUE})$`);
const STRICT_CLASS_TOKEN = classToken(STRICT_BARE, STRICT_PREFIX);
const ANY_CLASS_TOKEN = classToken(`${STRICT_BARE}|${EXTRA_BARE}`, `${STRICT_PREFIX}|${EXTRA_PREFIX}`);

/** A class list: EVERY whitespace-separated token is a utility class (a lone
 *  word must be a strict one). Prose that merely STARTS like a class
 *  ("blocked", "hidden from search", "fixed price") is copy — this used to be a
 *  prefix match on the whole string (audit A3-13). */
function isClassList(value: string): boolean {
  const tokens = value.split(/\s+/);
  if (tokens.length === 1) return STRICT_CLASS_TOKEN.test(tokens[0]);
  return tokens.every((t) => ANY_CLASS_TOKEN.test(t));
}
const HEX_COLOR_REGEX = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

export function isTranslatableString(value: string): boolean {
  const trimmed = value.trim();

  // Skip empty or whitespace-only
  if (trimmed.length === 0) return false;

  // Skip single characters
  if (trimmed.length === 1) return false;

  // Skip pure punctuation or numbers
  if (/^[\d\s.,;:!?'"()\-–—/\\|@#$%^&*+=<>{}\[\]`~]+$/.test(trimmed))
    return false;

  // Skip UUIDs
  if (UUID_REGEX.test(trimmed)) return false;

  // Skip URLs
  if (URL_REGEX.test(trimmed)) return false;

  // Skip bare email addresses (example placeholders like you@company.com) —
  // data, not prose; translating one corrupts it.
  if (EMAIL_REGEX.test(trimmed)) return false;

  // Skip file paths
  if (FILE_PATH_REGEX.test(trimmed)) return false;

  // Skip constant-shaped tokens (API_KEY, HTTP2)
  if (CONSTANT_REGEX.test(trimmed)) return false;

  // Skip CSS class lists (Tailwind-style)
  if (isClassList(trimmed)) return false;

  // Skip hex colors
  if (HEX_COLOR_REGEX.test(trimmed)) return false;

  // Skip import-like paths
  if (
    trimmed.startsWith("@") &&
    trimmed.includes("/") &&
    !trimmed.includes(" ")
  )
    return false;

  // Must contain at least one letter to be translatable
  if (!/[a-zA-Z]/.test(trimmed)) return false;

  return true;
}
