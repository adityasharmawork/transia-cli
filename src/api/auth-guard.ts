import chalk from "chalk";
import { loadCredentials } from "../state/credentials.js";
import { verifyAuth } from "./client.js";
import {
  FRESH_MS,
  OFFLINE_GRACE_MS,
  readVerifyCache,
  recordVerification,
  clearVerificationCache,
  verificationAge,
} from "../state/verify-cache.js";
import { TransiaError, ExitCode } from "../utils/errors.js";
import { logger } from "../utils/logger.js";

/**
 * Every command requires a Transia account the SERVER has confirmed (product
 * decision; audit R6). One policy for all commands:
 *
 *   1. A login must exist — a stored credential or a TRANSIA_TOKEN (CI).
 *   2. If the server confirmed THIS token within 72h, proceed with no network
 *      call — so the common case (local-only commands, repeated runs) stays
 *      offline-friendly.
 *   3. Otherwise verify with the server. A definitive "no" (401 / 4xx / invalid)
 *      fails and drops the cached confirmation.
 *   4. If the server can't be reached (transport failure, timeout, 5xx), proceed
 *      only if THIS token was confirmed within the 7-day offline grace. A
 *      credential that was never confirmed — e.g. a hand-made credentials file,
 *      or an arbitrary TRANSIA_TOKEN — gets no grace (audit BS-7).
 *
 * The local credential and cache can't be cryptographically protected on the
 * user's own machine; the guarantee is that nothing the CLI writes for one login
 * vouches for another, and that offline trust always expires.
 */
export async function requireAuth(): Promise<void> {
  const credentials = loadCredentials();
  // Same precedence as the API client's bearer: a real-env TRANSIA_TOKEN wins.
  const envToken = process.env.TRANSIA_TOKEN || undefined;
  const token = envToken ?? credentials?.authToken;

  if (!token) {
    throw new TransiaError(
      ExitCode.AUTH_ERROR,
      `Not logged in. Run ${chalk.cyan("transia login")} (or set TRANSIA_TOKEN for CI) to authenticate.`,
    );
  }

  const age = verificationAge(readVerifyCache(), token);
  if (age !== null && age < FRESH_MS) {
    logger.debug("Session verified recently — skipping network check.");
    return;
  }

  try {
    const result = await verifyAuth();
    if (!result.valid) {
      clearVerificationCache();
      throw new TransiaError(
        ExitCode.AUTH_ERROR,
        `Session expired. Run ${chalk.cyan("transia login")} to re-authenticate.`,
      );
    }
    recordVerification(token, result.email);
    logger.debug(`Authenticated as ${result.email}`);
  } catch (error) {
    if (isDefinitiveRejection(error)) {
      clearVerificationCache();
      throw error;
    }

    // No definitive answer — the server was unreachable or erroring server-side.
    if (age !== null && age < OFFLINE_GRACE_MS) {
      const daysLeft = Math.max(1, Math.ceil((OFFLINE_GRACE_MS - age) / (24 * 60 * 60 * 1000)));
      logger.warn(
        `Could not reach Transia to verify your session; proceeding offline ` +
          `(allowed for ${daysLeft} more day${daysLeft === 1 ? "" : "s"} without a connection).`,
      );
      return;
    }
    throw new TransiaError(
      ExitCode.NETWORK_ERROR,
      age === null
        ? `Could not reach Transia to verify your account. Check your internet connection and try again.`
        : `Could not reach Transia to verify your account, and it hasn't been verified in the last ` +
          `${Math.round(OFFLINE_GRACE_MS / (24 * 60 * 60 * 1000))} days. Connect to the internet and try again.`,
    );
  }
}

/**
 * A reachable server's definitive "no": an AUTH_ERROR (incl. 401 / invalid) or
 * any other client rejection (4xx, e.g. 403 for a deactivated account). A
 * transport failure / timeout carries no status; a 5xx is not a session verdict.
 */
export function isDefinitiveRejection(error: unknown): boolean {
  if (!(error instanceof TransiaError)) return false;
  if (error.code === ExitCode.AUTH_ERROR) return true;
  const status = typeof error.details?.status === "number" ? error.details.status : undefined;
  return status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429;
}
