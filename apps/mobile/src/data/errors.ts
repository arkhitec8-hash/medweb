/**
 * One error type for both repos. Database error codes (supabase/README.md):
 *   P0002 not found, 42501 not allowed, 22023 invalid input, 23514 constraint,
 *   MW001 future-dated, MW002 outside recorded limits and not acknowledged (check in DETAIL).
 */
import type { CheckResult } from '@medweb/dose-engine';

export type RepoErrorCode =
  | 'not_found' | 'not_allowed' | 'invalid' | 'future_dated' | 'needs_acknowledgement'
  | 'slot_already_logged' | 'slot_not_in_schedule' | 'not_signed_in' | 'network' | 'unknown';

export class RepoError extends Error {
  readonly code: RepoErrorCode;
  /** For needs_acknowledgement: the authoritative check result. */
  readonly check: CheckResult | null;
  constructor(code: RepoErrorCode, message: string, check: CheckResult | null = null) {
    super(message);
    this.name = 'RepoError';
    this.code = code;
    this.check = check;
  }
}

interface PgErrorLike {
  code?: string;
  message?: string;
  details?: string | null;
}

export function fromPostgrestError(e: PgErrorLike): RepoError {
  const message = e.message ?? 'Something went wrong.';
  switch (e.code) {
    case 'P0002':
      return new RepoError('not_found', 'That record could not be found.');
    case '42501':
      return new RepoError('not_allowed', 'You do not have permission to do that for this person.');
    case 'MW004':
      return new RepoError('slot_already_logged', 'Something is already recorded for this scheduled time. To replace it, correct that entry first.');
    case 'MW005':
      return new RepoError('slot_not_in_schedule', 'That scheduled time is not in this medicine\'s schedule, or is more than a day from the time given.');
    case '23503':
      return new RepoError('invalid', 'A linked record could not be found.');
    case '22023':
    case '23514':
    case '23502':
    case '22P02':
      return new RepoError('invalid', message);
    case 'MW001':
      return new RepoError('future_dated', 'That time is more than 5 minutes in the future.');
    case 'MW002': {
      let check: CheckResult | null = null;
      try {
        check = e.details ? (JSON.parse(e.details) as CheckResult) : null;
      } catch {
        check = null;
      }
      return new RepoError('needs_acknowledgement', 'This dose is outside a limit you have recorded.', check);
    }
    default:
      if (/fetch|network/i.test(message)) return new RepoError('network', 'Could not reach the server. Check the connection and try again.');
      return new RepoError('unknown', message);
  }
}

/** Plain-language message for any error thrown by a repo. */
export function errorMessage(e: unknown): string {
  if (e instanceof RepoError) return e.message;
  if (e instanceof Error) return e.message;
  return 'Something went wrong.';
}
