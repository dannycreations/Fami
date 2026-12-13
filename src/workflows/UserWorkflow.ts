import { join } from 'node:path';
import { chalk } from '@vegapunk/utilities';
import { Cause, Clock, Data, Deferred, Effect, Layer, Ref, Schedule, Stream } from 'effect';
import SteamUser from 'steam-user';

import { ConfigStoreTag, INITIAL_SESSION, SessionSchema, SessionStore } from '../core/schemas.js';
import { collectFreeGames, FreeGamesPageCacheLayer } from '../helpers/FreeGameHelper.js';
import { startIdleGames } from '../helpers/IdleGameHelper.js';
import { collectOwnGames } from '../helpers/OwnGameHelper.js';
import { SteamClientLayer, SteamClientTag } from '../services/SteamService.js';
import { waitForConnection } from '../structures/HttpClient.js';
import { StoreClientLayer } from '../structures/StoreClient.js';
import { handleSteamEvent, isFamilyOnline } from './UserEvents.js';

import type { User } from '../core/schemas.js';
import type { SteamClient } from '../services/SteamService.js';
import type { InternalState, UserWorkflowState } from './UserEvents.js';

class AuthError extends Data.TaggedError('AuthError')<{ readonly message: string }> {}

const FAMILY_OFFLINE_GRACE_MS = 60_000;
const COMMUNITY_CHECK_COOLDOWN_MS = 120_000;

const whenLoggedOn =
  (state: UserWorkflowState) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Deferred.await(state.loggedOn).pipe(Effect.andThen(effect));

const cycleCollector = (user: User, state: UserWorkflowState) =>
  whenLoggedOn(state)(
    Effect.gen(function* () {
      yield* collectOwnGames(user);
      yield* collectFreeGames(user);
      yield* Effect.sleep('1 minute');
    }),
  ).pipe(Effect.repeat(Schedule.forever));

const cycleIdler = (user: User, steamClient: SteamClient, state: UserWorkflowState) =>
  Effect.gen(function* () {
    const nextIdleTimeRef = yield* Ref.make(0);
    const lastCommunityCheckRef = yield* Ref.make(0);

    return yield* whenLoggedOn(state)(
      Effect.gen(function* () {
        const s = yield* state.get;
        const now = yield* Clock.currentTimeMillis;

        if (isFamilyOnline(s.family)) {
          yield* Ref.set(nextIdleTimeRef, now + FAMILY_OFFLINE_GRACE_MS);
          if (s.isPlaying) {
            yield* state.setGamesPlayed([]);
          }
          return;
        }

        let isEnabled = s.isEnabled;

        if (!isEnabled && !s.isPlaying && now - (yield* Ref.get(lastCommunityCheckRef)) >= COMMUNITY_CHECK_COOLDOWN_MS) {
          yield* Ref.set(lastCommunityCheckRef, now);

          const steamId = yield* steamClient.steamID;
          const communityUser = steamId ? yield* steamClient.getCommunityUser(steamId) : null;

          if (communityUser && typeof communityUser.onlineState === 'string') {
            isEnabled = communityUser.onlineState === 'offline';
            yield* state.setEnabled(isEnabled);
          }
        }

        if (!isEnabled) {
          yield* Ref.set(nextIdleTimeRef, 0);
          if (s.isPlaying) {
            yield* state.setGamesPlayed([]);
          }
          return;
        }

        if (now > (yield* Ref.get(nextIdleTimeRef))) {
          const nextTime = yield* startIdleGames(user.username);
          yield* Ref.set(nextIdleTimeRef, nextTime);
          yield* state.setPlaying(true);
        }
      }),
    ).pipe(Effect.repeat(Schedule.spaced('30 seconds')));
  });

const tryLogin = (user: User, steamClient: SteamClient) =>
  Effect.gen(function* () {
    const loginDetails = user.refreshToken
      ? ({ refreshToken: user.refreshToken } satisfies SteamUser.LogOnDetailsRefresh)
      : user.password
        ? ({ accountName: user.username, password: user.password } satisfies SteamUser.LogOnDetailsNamePass)
        : null;

    if (!loginDetails) {
      return yield* new AuthError({ message: `No credentials found for ${user.username}` });
    }

    yield* waitForConnection();
    yield* Effect.logInfo(`${user.username} logging in with ${user.refreshToken ? 'refresh token' : 'password'}`);
    yield* steamClient.logOn(loginDetails);
  });

const createUserSession = (user: User) =>
  Effect.gen(function* () {
    const steamClient = yield* SteamClientTag;

    const stateRef = yield* Ref.make<InternalState>({
      isEnabled: false,
      isPlaying: false,
      family: Object.fromEntries((user.family ?? []).map((r) => [r, -1])),
    });

    const setGamesPlayed = (appIds: ReadonlyArray<number>) =>
      Effect.gen(function* () {
        if (appIds.length === 0 && !(yield* Ref.get(stateRef)).isPlaying) {
          return;
        }

        yield* steamClient.updatePersonaAndGames(appIds.length > 0 ? SteamUser.EPersonaState.Online : SteamUser.EPersonaState.Invisible, appIds);
        yield* Ref.update(stateRef, (s) => ({ ...s, isPlaying: appIds.length > 0 }));
      });

    const state: UserWorkflowState = {
      loggedOn: yield* Deferred.make<void>(),
      get: Ref.get(stateRef),
      setFamilyStatus: (steamId, status) => Ref.update(stateRef, (s) => ({ ...s, family: { ...s.family, [steamId]: status } })),
      setEnabled: (enabled) => Ref.update(stateRef, (s) => ({ ...s, isEnabled: enabled })),
      setPlaying: (playing) => Ref.update(stateRef, (s) => ({ ...s, isPlaying: playing })),
      setGamesPlayed,
      reset: Effect.gen(function* () {
        yield* Ref.update(stateRef, (s) => ({ ...s, isEnabled: false }));
        yield* setGamesPlayed([]);
      }),
    };

    // We use a manual pull loop instead of Stream.runForEach to bypass internal stream supervision.
    // This fix "Fiber terminated with an unhandled error" problem until found better way to suppress.
    const handleEvents = Effect.scoped(
      steamClient.events.pipe(
        Stream.toPull,
        Effect.flatMap((pull) =>
          pull.pipe(
            Effect.flatMap((chunk) => Effect.forEach(chunk, (event) => handleSteamEvent(event, user, steamClient, state))),
            Effect.repeat(Schedule.forever),
          ),
        ),
      ),
    );

    const watchdog = Effect.gen(function* () {
      yield* Deferred.await(state.loggedOn);
      yield* Effect.sleep('1 minute');
      const s = yield* state.get;

      if (s.isEnabled && !s.isPlaying && !isFamilyOnline(s.family)) {
        yield* Effect.logInfo(chalk`${user.username} not playing games after 1 minute of login`);
        return yield* new Cause.TimeoutError();
      }
    });

    yield* Effect.all(
      [
        handleEvents,
        cycleCollector(user, state),
        cycleIdler(user, steamClient, state),
        tryLogin(user, steamClient).pipe(Effect.andThen(Effect.never)),
        watchdog,
      ],
      { concurrency: 'unbounded' },
    );
  });

export const runUserWorkflow = (user: User) =>
  Effect.gen(function* () {
    const sessionDir = join(process.cwd(), 'sessions', user.username);
    const sessionPath = join(sessionDir, 'session.json');

    const configStore = yield* ConfigStoreTag;
    const currentUser = yield* configStore.get.pipe(Effect.map((cfg) => cfg.users.find((u) => u.username === user.username) ?? user));

    yield* createUserSession(currentUser).pipe(
      Effect.provide(
        Layer.mergeAll(
          SteamClientLayer(sessionDir),
          StoreClientLayer(SessionStore, sessionPath, SessionSchema, INITIAL_SESSION, 600_000),
          FreeGamesPageCacheLayer,
        ),
      ),
      Effect.tapError((error) =>
        Effect.gen(function* () {
          if (error instanceof AuthError) {
            yield* Effect.logError(chalk`{bold.red ${user.username} authentication failed: ${error.message}. Stopping workflow.}`);
          } else {
            yield* Effect.logInfo(chalk`{yellow Retrying workflow for ${user.username}...}`);
          }
        }),
      ),
      Effect.retry({
        schedule: Schedule.spaced('10 seconds'),
        while: (error) => !(error instanceof AuthError),
      }),
    );
  });
