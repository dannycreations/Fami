import { Data, Effect, Schedule } from 'effect';

import { isTimeoutError } from '../structures/HttpClient.js';

export class SteamError extends Data.TaggedError('SteamError')<{
  readonly message: string;
  readonly eresult?: number;
  readonly cause?: unknown;
}> {}

export const retryOnTimeout = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.retry(effect, { schedule: Schedule.recurs(3), while: isTimeoutError });

export const catchAndLogUnlessTimeout =
  <B>(prefix: string, defaultValue: B) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A | B, never, R> =>
    Effect.catch(effect, (cause) => {
      if (isTimeoutError(cause)) {
        return Effect.succeed(defaultValue);
      }

      const message = cause instanceof Error ? cause.message : String(cause);

      return Effect.logError(message, { prefix, cause }).pipe(Effect.as(defaultValue));
    });
