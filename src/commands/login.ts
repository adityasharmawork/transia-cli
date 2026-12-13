import { execFileSync } from "node:child_process";
import { platform } from "node:os";
import ora from "ora";
import chalk from "chalk";
import { saveCredentials, loadCredentials, deleteCredentials } from "../state/credentials.js";
import { initCliSession, pollCliSession, verifyAuth } from "../api/client.js";
import { isDefinitiveRejection } from "../api/auth-guard.js";
import { recordVerification, forgetVerification } from "../state/verify-cache.js";
import { TransiaError, ExitCode } from "../utils/errors.js";
import { logger } from "../utils/logger.js";
import { isHttpsBase, isLocalhost, withoutTrailingSlash } from "../api/origin.js";
import { apiUrlFromOperator } from "../utils/env.js";

function openBrowser(url: string): void {
  const os = platform();
  try {
    if (os === "darwin") {
      execFileSync("open", [url]);
    } else if (os === "win32") {
      execFileSync("cmd", ["/c", "start", "", url]);
    } else {
      execFileSync("xdg-open", [url]);
    }
  } catch {
    // If automatic open fails, user will use the manual link
  }
}

export interface LoginOptions {
  /** Test seams — production polls every 5s for up to 5 minutes. */
  pollIntervalMs?: number;
  maxAttempts?: number;
}

/**
 * Is a poll failure worth retrying? A transport failure / timeout (no status),
 * a server-side 5xx, or a 408/429 is transient — one network blip must not abort
 * a login the user is completing in the browser (audit BS-10).
 */
function isTransientPollError(error: unknown): boolean {
  if (!(error instanceof TransiaError)) return true;
  if (error.code === ExitCode.AUTH_ERROR) return false;
  const status = typeof error.details?.status === "number" ? error.details.status : undefined;
  return status === undefined || status >= 500 || status === 408 || status === 429;
}

export async function loginCommand(options: LoginOptions = {}): Promise<void> {
  const { pollIntervalMs = 5000, maxAttempts = 60 } = options;

  if (process.env.TRANSIA_TOKEN) {
    logger.warn(
      "TRANSIA_TOKEN is set in your environment — it overrides this login for every command. Unset it to use the login below.",
    );
  }

  // Already logged in? Re-check the SAVED token (not TRANSIA_TOKEN): a session
  // the server has revoked must not trap the user behind "run logout first".
  const existing = loadCredentials();
  if (existing) {
    let rejected = false;
    try {
      const result = await verifyAuth(existing.authToken);
      rejected = !result.valid;
    } catch (error) {
      rejected = isDefinitiveRejection(error);
      // Unreachable → keep the saved login; the next command re-checks it.
    }
    if (!rejected) {
      logger.info(
        `Already logged in as ${chalk.bold(existing.email)}. Run ${chalk.cyan("transia logout")} first to switch accounts.`,
      );
      return;
    }
    // Remove the rejected login first, so the new session is created on the same
    // host the browser opens (not a stale saved apiUrl).
    forgetVerification(existing.authToken);
    deleteCredentials();
    logger.info(
      `Your saved session for ${chalk.bold(existing.email)} is no longer valid — starting a new login.`,
    );
  }

  // The login is saved for this server and only ever sent to it: it must be
  // https (or local, for development).
  const override = process.env.TRANSIA_API_URL;
  if (override && !isLocalhost(override)) {
    if (!isHttpsBase(override)) {
      throw new TransiaError(
        ExitCode.CONFIG_ERROR,
        `TRANSIA_API_URL must be an https:// URL (or localhost) to log in — got "${override.slice(0, 80)}".`,
      );
    }
    // `bun run` / dotenv-cli would load a cloned repo's .env before Transia
    // starts: it must not choose the login page (phishing) or the server the
    // saved login is then sent to.
    if (!apiUrlFromOperator()) {
      throw new TransiaError(
        ExitCode.CONFIG_ERROR,
        "TRANSIA_API_URL is defined in a project .env file, and a repository must not choose where you log in. To log in to another server, set it in your shell.",
      );
    }
  }
  const apiUrl = withoutTrailingSlash(override ?? "https://transia.dev");
  if (apiUrl !== "https://transia.dev") logger.info(`Logging in to ${apiUrl} (from TRANSIA_API_URL).`);

  // Create a CLI auth session
  const spinner = ora("Initializing login...").start();

  let sessionToken: string;
  try {
    const result = await initCliSession();
    sessionToken = result.sessionToken;
  } catch (error) {
    spinner.fail("Failed to initialize login session");
    throw error;
  }

  spinner.stop();

  const authUrl = `${apiUrl}/auth/cli?session=${sessionToken}`;

  console.log("");
  console.log(
    `  Open this URL in your browser to log in:\n\n  ${chalk.cyan.underline(authUrl)}`,
  );
  console.log("");

  openBrowser(authUrl);

  const pollSpinner = ora("Waiting for browser confirmation...").start();

  for (let i = 0; i < maxAttempts; i++) {
    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));

    let result: Awaited<ReturnType<typeof pollCliSession>>;
    try {
      result = await pollCliSession(sessionToken);
    } catch (error) {
      if (isTransientPollError(error)) {
        logger.debug(`Login poll failed transiently; retrying: ${(error as Error)?.message}`);
        continue;
      }
      pollSpinner.fail("Login failed");
      throw new TransiaError(
        ExitCode.AUTH_ERROR,
        `Login failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    if (result.status === "confirmed" && result.authToken && result.email) {
      saveCredentials({
        authToken: result.authToken,
        email: result.email,
        apiUrl,
      });
      // The server just confirmed this token: the next command needn't re-verify.
      recordVerification(result.authToken, result.email);

      pollSpinner.succeed(
        `Logged in as ${chalk.bold(result.email)}`,
      );
      console.log("");
      return;
    }

    if (result.status === "expired") {
      pollSpinner.fail("Login session ended.");
      throw new TransiaError(
        ExitCode.AUTH_ERROR,
        `The login session ended before this terminal received it (the link expired, or the confirmation ` +
          `was lost in transit). Run ${chalk.cyan("transia login")} to try again.`,
      );
    }
  }

  pollSpinner.fail("Login timed out.");
  throw new TransiaError(
    ExitCode.AUTH_ERROR,
    `Login wasn't confirmed in the browser in time. Run ${chalk.cyan("transia login")} to try again.`,
  );
}
