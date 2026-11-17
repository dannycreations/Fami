import { Cause, Context, Duration, Effect, Layer, Queue, Scope, Stream } from 'effect';
import SteamUser from 'steam-user';
import SteamCommunity from 'steamcommunity';

import { isSteamErrorTimeout, retryOnTimeout, SteamError } from '../core/errors.js';

import type CSteamUser from 'steamcommunity/classes/CSteamUser.js';
import type { UserStatus } from '../core/schemas.js';

export type SteamEvent =
  | {
      readonly _tag: 'LoggedOn';
    }
  | {
      readonly _tag: 'Error';
      readonly error: Error & { readonly eresult?: number };
    }
  | {
      readonly _tag: 'RefreshToken';
      readonly token: string;
    }
  | {
      readonly _tag: 'SteamGuard';
      readonly domain: string | null;
      readonly callback: (code: string) => void;
      readonly lastCodeWrong: boolean;
    }
  | {
      readonly _tag: 'User';
      readonly steamId: NonNullable<SteamUser['steamID']>;
      readonly user: UserStatus;
    }
  | {
      readonly _tag: 'VacBans';
      readonly numBans: number;
      readonly appids: ReadonlyArray<number>;
    };

export interface SteamClient {
  readonly user: SteamUser;
  readonly community: SteamCommunity;
  readonly events: Stream.Stream<SteamEvent, never>;
  readonly steamID: Effect.Effect<NonNullable<SteamUser['steamID']> | null>;
  readonly logOn: (details: Parameters<SteamUser['logOn']>[0]) => Effect.Effect<void, SteamError | Cause.TimeoutError>;
  readonly getCommunityUser: (id: NonNullable<SteamUser['steamID']>) => Effect.Effect<CSteamUser | null>;
  readonly getUserOwnedApps: (
    id: NonNullable<SteamUser['steamID']>,
    options: SteamUser.GetUserOwnedAppsOptions,
  ) => Effect.Effect<SteamUser.UserOwnedApps, SteamError | Cause.TimeoutError>;
  readonly getProductInfo: (
    apps: ReadonlyArray<number>,
    packages: ReadonlyArray<number>,
  ) => Effect.Effect<SteamUser.ProductInfo, SteamError | Cause.TimeoutError>;
  readonly requestFreeLicense: (appIDs: ReadonlyArray<number>) => Effect.Effect<void, SteamError | Cause.TimeoutError>;
  readonly updatePersonaAndGames: (state: SteamUser.EPersonaState, appIds: ReadonlyArray<number>) => Effect.Effect<void>;
}

const createEventStream = (user: SteamUser, community: SteamCommunity): Stream.Stream<SteamEvent, never> =>
  Stream.callback<SteamEvent>((queue) =>
    Effect.gen(function* () {
      const emit = (event: SteamEvent) => Queue.offerUnsafe(queue, event);

      const onWebSession = (_sessionID: string, cookies: string[]) => community.setCookies(cookies);
      const onLoggedOn = () => emit({ _tag: 'LoggedOn' });
      const onError = (error: Error & { readonly eresult?: number }) => emit({ _tag: 'Error', error });
      const onRefreshToken = (token: string) => emit({ _tag: 'RefreshToken', token });
      const onSteamGuard = (domain: string | null, callback: (code: string) => void, lastCodeWrong: boolean) =>
        emit({ _tag: 'SteamGuard', domain, callback, lastCodeWrong });
      const onUser = (steamId: NonNullable<SteamUser['steamID']>, user: Record<string, unknown>) => {
        const personaStateRaw = user?.persona_state as number | undefined;
        const playerNameRaw = user?.player_name as string | undefined;

        const persona_state = personaStateRaw ?? null;
        const player_name = playerNameRaw ?? null;

        emit({
          _tag: 'User',
          steamId,
          user: {
            persona_state,
            player_name,
          },
        });
      };
      const onVacBans = (numBans: number, appids: number[]) => emit({ _tag: 'VacBans', numBans, appids });

      user.on('webSession', onWebSession);
      user.on('loggedOn', onLoggedOn);
      user.on('error', onError);
      user.on('refreshToken', onRefreshToken);
      user.on('steamGuard', onSteamGuard);
      user.on('user', onUser);
      user.on('vacBans', onVacBans);

      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          user.once('error', () => {});
          user.removeListener('webSession', onWebSession);
          user.removeListener('loggedOn', onLoggedOn);
          user.removeListener('error', onError);
          user.removeListener('refreshToken', onRefreshToken);
          user.removeListener('steamGuard', onSteamGuard);
          user.removeListener('user', onUser);
          user.removeListener('vacBans', onVacBans);
        }),
      );
    }),
  ).pipe(
    Stream.tap((event) => Effect.logTrace(`Steam Event: ${event._tag}`, event)),
    Stream.tapError((error) => Effect.logError('Steam event stream error', error)),
  );

const createSteamClient = (dataDirectory: string): Effect.Effect<SteamClient, never, Scope.Scope> =>
  Effect.gen(function* () {
    const user = new SteamUser({
      dataDirectory,
      renewRefreshTokens: true,
      autoRelogin: false,
    });
    const community = new SteamCommunity({
      timeout: 10_000,
    });

    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        user.logOff();
        user.removeAllListeners();
        community.removeAllListeners();
      }),
    );

    const wrapPromise = <A>(promise: () => Promise<A>, timeout: Duration.Input = '30 seconds'): Effect.Effect<A, SteamError | Cause.TimeoutError> => {
      const effect = Effect.tryPromise({
        try: promise,
        catch: (error): SteamError | Cause.TimeoutError => {
          const err = error as Error & { readonly eresult?: number };
          const isTimeout = isSteamErrorTimeout(err);

          if (isTimeout) {
            return new Cause.TimeoutError();
          }

          const steamError = new SteamError({
            message: err.message,
            eresult: err.eresult,
            cause: error,
          });

          return steamError;
        },
      });

      return retryOnTimeout(effect.pipe(Effect.timeout(timeout)));
    };

    return {
      user,
      community,
      events: createEventStream(user, community),
      steamID: Effect.sync(() => user.steamID),
      logOn: (details) =>
        Effect.callback<void, SteamError>((resume) => {
          const cleanup = () => {
            user.removeListener('loggedOn', onLoggedOn);
            user.removeListener('error', onError);
          };

          const onLoggedOn = () => {
            cleanup();
            resume(Effect.void);
          };

          const onError = (error: Error & { readonly eresult?: number }) => {
            cleanup();
            resume(
              Effect.fail(
                new SteamError({
                  message: error.message || 'Login failed',
                  cause: error,
                  eresult: error.eresult,
                }),
              ),
            );
          };

          user.once('loggedOn', onLoggedOn);
          user.once('error', onError);
          user.logOn(details);

          return Effect.sync(cleanup);
        }).pipe(Effect.timeout('1 minute')),
      getCommunityUser: (id) =>
        Effect.callback<CSteamUser | null>((resume) => {
          community.getSteamUser(id, (error, user) => {
            resume(Effect.succeed(error ? null : user));
          });
        }).pipe(
          Effect.timeoutOrElse({
            duration: '10 seconds',
            orElse: () => Effect.succeed(null),
          }),
        ),
      getUserOwnedApps: (steamID, options) => wrapPromise(() => user.getUserOwnedApps(steamID, options), '1 minute'),
      getProductInfo: (apps, packages) => wrapPromise(() => user.getProductInfo(apps as number[], packages as number[])),
      requestFreeLicense: (appIDs) => wrapPromise(() => user.requestFreeLicense(appIDs as number[])),
      updatePersonaAndGames: (state, appIds) =>
        Effect.sync(() => {
          user.setPersona(state);
          user.gamesPlayed(appIds as number[]);
        }),
    } satisfies SteamClient;
  });

export class SteamClientTag extends Context.Service<SteamClientTag, SteamClient>()('@services/SteamClient') {}

export const SteamClientLayer = (dataDirectory: string): Layer.Layer<SteamClientTag> =>
  Layer.effect(SteamClientTag, createSteamClient(dataDirectory));
