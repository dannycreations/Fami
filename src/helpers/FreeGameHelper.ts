import { isObjectLike } from '@vegapunk/utilities/common';
import { Cache, Clock, Context, Effect, Layer, Semaphore } from 'effect';
import SteamUser from 'steam-user';

import { catchAndLogUnlessTimeout } from '../core/errors.js';
import { ConfigStoreTag, SessionStore } from '../core/schemas.js';
import { filterGames, getRateLimitSleep, getUserPreferences, parseAppIdsFromHtml } from '../core/utils.js';
import { SteamClientTag } from '../services/SteamService.js';
import { HttpClientTag, request } from '../structures/HttpClient.js';

import type { Game, User } from '../core/schemas.js';
import type { HttpClientError } from '../structures/HttpClient.js';

const MAX_FREE_GAMES_BATCH = 50;

export class RegistrationSemaphore extends Context.Service<RegistrationSemaphore, Semaphore.Semaphore>()('RegistrationSemaphore') {}

export class FreeGamesPageCacheTag extends Context.Service<FreeGamesPageCacheTag, Cache.Cache<number, string, HttpClientError>>()(
  '@helpers/FreeGamesPageCache',
) {}

const fetchSearchPage = (page: number): Effect.Effect<string, HttpClientError, HttpClientTag> =>
  request<string>({
    url: 'https://store.steampowered.com/search/results',
    searchParams: {
      sort_by: 'Released_DESC',
      force_infinite: 1,
      maxprice: 'free',
      category1: '998,10',
      os: 'win',
      page,
    },
    retry: -1,
  }).pipe(Effect.map((res) => res.body));

export const FreeGamesPageCacheLayer = Layer.effect(
  FreeGamesPageCacheTag,
  Cache.make({ capacity: 100, timeToLive: '2 minutes', lookup: fetchSearchPage }),
);

export const registerFreeGames = (user: User): Effect.Effect<void, never, SteamClientTag | ConfigStoreTag | SessionStore | RegistrationSemaphore> =>
  Effect.gen(function* () {
    const semaphore = yield* RegistrationSemaphore;

    yield* semaphore.withPermits(1)(
      Effect.gen(function* () {
        const sessionStore = yield* SessionStore;
        const session = yield* sessionStore.get;

        if (session.freeGameList.length === 0) {
          return;
        }

        if (session.freeGameList.length < MAX_FREE_GAMES_BATCH && !session.forceRegister) {
          return;
        }

        const steamClient = yield* SteamClientTag;
        const configStore = yield* ConfigStoreTag;
        const config = yield* configStore.get;

        const games = session.freeGameList.slice(0, MAX_FREE_GAMES_BATCH);
        const ids = games.map((g) => g.appId);

        yield* steamClient.requestFreeLicense(ids).pipe(
          Effect.tapError((error) =>
            'eresult' in error && error.eresult === SteamUser.EResult.RateLimitExceeded
              ? Effect.gen(function* () {
                  const sleepMs = getRateLimitSleep(config.refreshGames);
                  yield* Effect.logWarning(`${user.username} FreeGame rate limit exceeded. Waiting ${sleepMs / 60000}m...`);
                  yield* Effect.sleep(`${sleepMs} millis`);
                })
              : Effect.void,
          ),
          catchAndLogUnlessTimeout(`${user.username} FreeGame registration failed`, undefined),
        );

        yield* Effect.logInfo(`${user.username} added ${games.length}/${session.freeGameList.length}/${session.lastPage} new games`);

        const registered = new Set(ids);
        yield* sessionStore.update((data) => ({
          ...data,
          freeGameList: data.freeGameList.filter((g) => !registered.has(g.appId)),
          lastLoop: 0,
          forceRegister: false,
        }));
      }),
    );
  });

export const collectFreeGames = (
  user: User,
): Effect.Effect<void, never, ConfigStoreTag | SessionStore | SteamClientTag | RegistrationSemaphore | FreeGamesPageCacheTag | HttpClientTag> =>
  Effect.gen(function* () {
    const configStore = yield* ConfigStoreTag;
    const sessionStore = yield* SessionStore;
    const config = yield* configStore.get;

    if (!config.fetchFreeGames && !user.fetchFreeGames) {
      return;
    }

    const session = yield* sessionStore.get;

    const now = yield* Clock.currentTimeMillis;

    if (now - session.lastFreeGamesScan < 60_000) {
      return;
    }

    yield* sessionStore.update((data) => ({ ...data, lastFreeGamesScan: now }));

    const steamClient = yield* SteamClientTag;

    const bannedAndOwned = new Set([...session.bannedGameIds, ...session.ownedGameList.map((g) => g.appId)]);
    const { whitelist, blacklist } = getUserPreferences(config, user, bannedAndOwned);

    const pageCache = yield* FreeGamesPageCacheTag;
    const html = yield* Cache.get(pageCache, session.lastPage).pipe(catchAndLogUnlessTimeout(`${user.username} FreeGame collection failed`, ''));

    if (html.length === 0) {
      yield* sessionStore.update((data) => {
        if (data.lastLoop + 1 >= 5) {
          return { ...data, lastLoop: 0, lastPage: 1, forceRegister: true, freeGameIds: [] };
        }

        return { ...data, lastLoop: data.lastLoop + 1 };
      });

      return yield* registerFreeGames(user);
    }

    const knownIds = new Set(session.freeGameIds);
    const appIds = parseAppIdsFromHtml(html).filter((id) => !blacklist.has(id) && !knownIds.has(id));

    if (appIds.length === 0) {
      yield* sessionStore.update((data) => ({ ...data, lastPage: data.lastPage + 1 }));

      return yield* registerFreeGames(user);
    }

    const productInfo = yield* steamClient.getProductInfo(appIds, []).pipe(Effect.orElseSucceed(() => ({ apps: null })));

    if (!isObjectLike(productInfo.apps)) {
      yield* sessionStore.update((data) => ({ ...data, lastPage: data.lastPage + 1 }));

      return yield* registerFreeGames(user);
    }

    const games: Game[] = [];

    for (const appId of appIds) {
      const common = productInfo.apps[appId]?.appinfo?.common as Record<string, unknown> | undefined;

      if (!common) {
        continue;
      }

      if (common.releasestate !== 'released') {
        continue;
      }

      if (String(common.type).toLowerCase() !== 'game') {
        continue;
      }

      if (typeof common.name !== 'string') {
        continue;
      }

      games.push({ name: common.name, appId });
    }

    const filtered = filterGames(games, { whitelist, blacklist: new Set<number>() });

    yield* sessionStore.update((data) => ({
      ...data,
      freeGameIds: filtered.length > 0 ? [...data.freeGameIds, ...filtered.map((g) => g.appId)] : data.freeGameIds,
      freeGameList: filtered.length > 0 ? [...data.freeGameList, ...filtered] : data.freeGameList,
      lastPage: data.lastPage + 1,
    }));

    yield* registerFreeGames(user);
  });
