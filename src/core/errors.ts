import { isErrorLike } from '@vegapunk/utilities/result';
import { Data, Effect, Schedule } from 'effect';

import { isTimeoutError } from '../structures/HttpClient.js';

export interface SteamBaseError {
  readonly message: string;
  readonly eresult?: number;
  readonly cause?: unknown;
}

export class FreeGameError extends Data.TaggedError('FreeGameError')<SteamBaseError> {}

export class SteamError extends Data.TaggedError('SteamError')<SteamBaseError> {}

export class AuthError extends Data.TaggedError('AuthError')<SteamBaseError> {}

export const isSteamErrorTimeout = (error: unknown) =>
  isTimeoutError(error) ||
  (isErrorLike<{ readonly message?: string }>(error) && typeof error.message === 'string' && error.message.toLowerCase().includes('timed out'));

export const retryOnTimeout = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.retry(effect, { schedule: Schedule.recurs(3), while: isSteamErrorTimeout });

export const catchAndLogUnlessTimeout =
  <B>(prefix: string, defaultValue: B) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A | B, never, R> =>
    Effect.catch(effect, (cause) => {
      const isTimeout = isSteamErrorTimeout(cause);

      if (isTimeout) {
        return Effect.succeed(defaultValue);
      }

      const message = cause instanceof Error ? cause.message : String(cause);

      return Effect.logError(message, { prefix, cause }).pipe(Effect.as(defaultValue));
    });
