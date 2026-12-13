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
// 3+ characters, like the old all-caps rule: "Q1", "A4" stay copy.
const CONSTANT_REGEX = /^(?=.{3,}$)[A-Z][A-Z0-9_]*[0-9_][A-Z0-9_]*$/;
// All-caps tokens that are technical, not copy, even when they render — HTTP
// methods, file/format names, major currency codes (R13b review). Words that
// are ALSO currency codes ("ALL", "TRY", "TOP") are deliberately not listed.
const TECHNICAL_CAPS = new Set([
  "GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS", "CONNECT", "TRACE",
  "HTTP", "HTTPS", "API", "URL", "URI", "UUID", "JSON", "XML", "YAML", "TOML", "CSV", "TSV", "PDF", "HTML", "CSS",
  "SVG", "PNG", "JPG", "JPEG", "GIF", "WEBP", "ZIP", "MP3", "MP4", "SQL", "JWT", "SDK", "CLI", "DNS", "TCP", "UDP",
  "SKU", "UTF", "ASCII", "ID",
  "USD", "EUR", "GBP", "JPY", "CNY", "INR", "AUD", "CAD", "CHF", "HKD", "SGD", "SEK", "NOK", "DKK", "NZD", "KRW",
  "BRL", "MXN", "ZAR", "RUB", "PLN", "AED", "SAR", "THB", "IDR", "MYR", "VND", "TWD", "ILS", "CZK", "HUF", "RON",
  "UAH", "NGN", "KES", "EGP", "ARS", "CLP", "COP", "BTC", "ETH",
]);
// Tailwind-style utility classes. A token is a bare utility word (`flex`) or a
// prefix with a value (`p-4`, `bg-blue-500`, `w-[32rem]`), with optional
// variants (`md:`, `hover:`, `data-[state=open]:`, `has-[>svg]:`,
// `group-hover/item:`), an important marker (`!p-4`, `p-4!`) and a negative
// sign — or an arbitrary property (`[mask-type:luminance]`). The STRICT
// vocabulary (what a lone word must match) is the historical list; multi-token
// class lists may use the wider one.
const STRICT_BARE = "flex|grid|block|inline|hidden|relative|absolute|fixed|sticky|rounded|shadow|transition|animate|resize|appearance|outline|ring|truncate|sr-only|inline-block|inline-flex";
const EXTRA_BARE =
  "static|border|italic|underline|uppercase|lowercase|capitalize|container|contents|grow|shrink|visible|invisible|" +
  "group|peer|transform|antialiased|isolate|prose";
const STRICT_PREFIX = "p|px|py|pt|pb|pl|pr|m|mx|my|mt|mb|ml|mr|w|h|bg|text|border|font|items|justify|gap|space|overflow|z|opacity|cursor|select";
const EXTRA_PREFIX =
  "ps|pe|ms|me|size|min-w|max-w|min-h|max-h|content|self|place|top|left|right|bottom|inset|col|row|grid-cols|grid-rows|" +
  "leading|tracking|rounded|shadow|ring|outline|fill|stroke|from|via|to|order|basis|aspect|object|duration|ease|delay|" +
  "scale|rotate|translate-x|translate-y|divide|decoration|line-clamp|whitespace|break|list|align|blur|backdrop|pointer-events";
const VARIANT = String.raw`(?:(?:[a-z0-9-]*\[[^\]\s]*\][a-z0-9-]*|[a-z0-9-]+)(?:\/[\w-]+)?:)*`;
const VALUE = String.raw`(?:[\w./%#-]|\[[^\]\s]*\])+`;
const ARBITRARY_PROPERTY = String.raw`\[[a-z-]+:[^\]\s]+\]`;
const classToken = (bare: string, prefix: string) =>
  new RegExp(
    `^${VARIANT}!?-?(?:(?:${bare})(?:\\/[\\w-]+)?(?:-${VALUE})?|(?:${prefix})-${VALUE}|${ARBITRARY_PROPERTY})!?$`,
  );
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

  // Skip constant-shaped tokens (API_KEY, HTTP2) and technical all-caps words
  if (CONSTANT_REGEX.test(trimmed) || TECHNICAL_CAPS.has(trimmed)) return false;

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
