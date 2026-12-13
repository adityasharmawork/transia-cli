import { loadCredentials } from "../state/credentials.js";
import { TransiaError, ExitCode } from "../utils/errors.js";
import { logger } from "../utils/logger.js";
import { DEFAULT_TIMEOUT_MS } from "../utils/retry.js";
import { apiUrlFromOperator, ignoredTokenReason, operatorToken } from "../utils/env.js";
import { isHttpsBase, isLocalhost, withoutTrailingSlash } from "./origin.js";

/** Server error codes meaning "this CLI session is not valid" (→ re-login). */
const SESSION_CODES = new Set(["session_invalid", "auth_header_missing"]);
/** Server error codes that every later request would repeat — stop the run. */
const STOP_CODES = new Set(["project_forbidden", "public_key", "plan_required", "monthly_limit"]);
import { forgetVerification } from "../state/verify-cache.js";

const DEFAULT_API_URL = "https://transia.dev";

/**
 * Session verification is a tiny request that gates EVERY command; a blackholed
 * network must not hang `transia status` for the 2-minute translation timeout.
 */
export const VERIFY_TIMEOUT_MS = 15_000;

let _httpWarningShown = false;
let _overrideWarningShown = false;

function warnOnce(message: string): void {
  if (_overrideWarningShown) return;
  _overrideWarningShown = true;
  logger.warn(message);
}

/** The server a saved login was issued by (it is only ever sent there). */
function issuerUrl(): string {
  return withoutTrailingSlash(loadCredentials()?.apiUrl ?? DEFAULT_API_URL);
}

/**
 * Where this request goes. `envToken`: its bearer is the operator's
 * TRANSIA_TOKEN (not a saved login).
 *
 * TRANSIA_API_URL is honored for unauthenticated calls (dev flexibility) and,
 * for signed-in calls, when it is localhost. Any other host receives only an
 * operator TRANSIA_TOKEN, only over https, and only if no project .env file
 * defines the URL — a cloned repository must never decide where a token goes.
 * A refused override with a CI token stops the run (a staging job must not
 * quietly run against production); a saved login simply goes to its issuer.
 */
function getApiUrl(authenticated: boolean, envToken = false): string {
  const env = process.env.TRANSIA_API_URL;
  if (!env) return issuerUrl();
  if (!authenticated || isLocalhost(env)) {
    if (!_httpWarningShown && !env.startsWith("https://") && !isLocalhost(env)) {
      _httpWarningShown = true;
      logger.warn(
        "Warning: TRANSIA_API_URL is using HTTP (not HTTPS). Your auth tokens may be sent insecurely over the network.",
      );
    }
    return withoutTrailingSlash(env);
  }
  if (!envToken) {
    const issuer = issuerUrl();
    if (withoutTrailingSlash(env) !== issuer) {
      warnOnce(
        `Ignoring TRANSIA_API_URL for signed-in requests: your saved login is only sent to ${issuer}, where it was issued. To use another server, run \`transia login\` with TRANSIA_API_URL set, or use TRANSIA_TOKEN (CI).`,
      );
    }
    return issuer;
  }
  if (!isHttpsBase(env)) {
    throw new TransiaError(
      ExitCode.CONFIG_ERROR,
      `TRANSIA_TOKEN is not sent to TRANSIA_API_URL "${env.slice(0, 80)}": it must be an https:// URL (no query or fragment).`,
    );
  }
  if (!apiUrlFromOperator()) {
    throw new TransiaError(
      ExitCode.CONFIG_ERROR,
      "TRANSIA_TOKEN is not sent to TRANSIA_API_URL: a project .env file defines it, and project files never decide where a token goes. Remove it from the project's .env files and set it in the shell or CI environment.",
    );
  }
  return withoutTrailingSlash(env);
}

function getAuthToken(): string {
  // CI / non-interactive: a token supplied via the real environment takes
  // priority over the stored credential.
  // (Not one a project .env supplied: that must not swap the account in use.)
  const envToken = operatorToken();
  if (envToken) return envToken;

  const credentials = loadCredentials();
  if (!credentials?.authToken) {
    throw new TransiaError(
      ExitCode.AUTH_ERROR,
      ignoredTokenReason() ?? "Not logged in. Run `transia login` (or set TRANSIA_TOKEN for CI) to authenticate.",
    );
  }
  return credentials.authToken;
}

export async function apiRequest<T>(
  path: string,
  options: {
    method?: string;
    body?: Record<string, unknown>;
    auth?: boolean;
    /** Bearer to send instead of the active one (login re-checking a saved credential). */
    token?: string;
    timeoutMs?: number;
  } = {},
): Promise<T> {
  const { method = "GET", body, auth = true, token, timeoutMs = DEFAULT_TIMEOUT_MS } = options;
  const bearer = auth ? (token ?? getAuthToken()) : undefined;
  // The override may only receive a token from the same (real) environment.
  const envToken = bearer !== undefined && token === undefined && bearer === operatorToken();
  const url = `${getApiUrl(auth, envToken)}${path}`;

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (bearer) {
    headers["Authorization"] = `Bearer ${bearer}`;
  }

  let res: Response;
  try {
    res = await fetch(url, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
      // Never follow a redirect on an authenticated call: a 3xx to another host
      // (e.g. apex→www) would strip or forward the bearer token. Fail loudly.
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const name = (err as Error)?.name;
    if (name === "TimeoutError") {
      throw new TransiaError(
        ExitCode.NETWORK_ERROR,
        `API request to ${path} timed out after ${Math.round(timeoutMs / 1000)}s.`,
      );
    }
    throw new TransiaError(
      ExitCode.NETWORK_ERROR,
      `Could not reach the API at ${path} (redirect refused or network error). ` +
        `If the server redirects (e.g. apex→www), point TRANSIA at the canonical host.`,
    );
  }

  if (!res.ok) {
    if (res.status === 401) {
      const body = (await res.json().catch(() => ({}))) as { error?: string; code?: string };
      // Managed translate also answers 401 for a bad PROJECT key — that's a config
      // problem, not a logout: keep the session's verification (audit C3-7). The
      // server says which credential failed in `code`; older servers only in
      // prose, so the message match stays as the fallback.
      // Only codes this CLI knows decide; an unknown one (a newer server's
      // project_key_revoked, say) falls back to the message.
      const byMessage = typeof body.error === "string" && /\bAPI key\b/i.test(body.error) && !/authentication token/i.test(body.error);
      const projectKey =
        typeof body.code === "string" && /^project_key/.test(body.code)
          ? true
          : typeof body.code === "string" && SESSION_CODES.has(body.code)
            ? false
            : byMessage;
      if (projectKey) {
        throw new TransiaError(
          ExitCode.CONFIG_ERROR,
          "Transia rejected this project's API key. Check TRANSIA_PROJECT_API_KEY in .env.local (re-run `transia init` to register the project again).",
          { status: 401 },
        );
      }
      // The server just rejected this session: a cached "verified recently"
      // marker must not let the next command skip the check (audit R6).
      if (bearer) forgetVerification(bearer);
      throw new TransiaError(
        ExitCode.AUTH_ERROR,
        "Authentication failed. Run `transia login` to re-authenticate.",
        { status: 401 },
      );
    }
    const error = (await res.json().catch(() => ({ error: "Unknown error" }))) as { error?: string; code?: string };
    // Refusals that every later request would repeat (no access, no plan, quota
    // used up) stop the run instead of failing each batch of each locale.
    if (typeof error.code === "string" && STOP_CODES.has(error.code)) {
      throw new TransiaError(ExitCode.CONFIG_ERROR, error.error || `Transia refused the request (${error.code}).`, {
        status: res.status,
        code: error.code,
      });
    }
    // Carry the HTTP status so callers can tell a reachable server's definitive
    // rejection (4xx) from a server-side/transport failure (5xx / fetch threw),
    // and the server's machine-readable code when it sends one.
    throw new TransiaError(
      ExitCode.NETWORK_ERROR,
      `API error (${res.status}): ${error.error || res.statusText}`,
      typeof error.code === "string" ? { status: res.status, code: error.code } : { status: res.status },
    );
  }

  return res.json();
}

export async function initCliSession(): Promise<{ sessionToken: string }> {
  return apiRequest("/api/auth/cli/init", {
    method: "POST",
    auth: false,
  });
}

export async function pollCliSession(
  sessionToken: string,
): Promise<{ status: string; authToken?: string; email?: string }> {
  // Send session token in POST body instead of query params to avoid
  // leaking tokens in server access logs, CDN logs, and browser history.
  return apiRequest("/api/auth/cli/status", {
    method: "POST",
    body: { session: sessionToken },
    auth: false,
  });
}

export async function verifyAuth(token?: string): Promise<{ valid: boolean; email: string }> {
  return apiRequest("/api/auth/verify", { method: "POST", token, timeoutMs: VERIFY_TIMEOUT_MS });
}

export async function createProject(data: {
  name: string;
  sourceLocale: string;
  targetLocales: string[];
  outputFormat: string;
}): Promise<{
  project: {
    _id: string;
    name: string;
    publicKey: string;
    apiKey: string;
  };
}> {
  return apiRequest("/api/cli/projects", {
    method: "POST",
    body: data,
  });
}

export async function listProjects(): Promise<{
  projects: Array<{
    _id: string;
    name: string;
    publicKey: string;
    apiKeyPrefix: string;
  }>;
}> {
  return apiRequest("/api/cli/projects");
}

export async function logUsage(data: {
  projectApiKey?: string;
  stringsTranslated: number;
  tokensUsed: number;
  provider: string;
  locale: string;
}): Promise<void> {
  try {
    await apiRequest("/api/usage/log", {
      method: "POST",
      body: data,
    });
  } catch {
    // Usage logging is best-effort; don't block the user
  }
}
