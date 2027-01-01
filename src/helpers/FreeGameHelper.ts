import { isObjectLike } from '@vegapunk/utilities/common';
import { Cache, Clock, Context, Effect, Semaphore } from 'effect';
import SteamUser from 'steam-user';

import { catchAndLogUnlessTimeout, SteamError } from '../core/errors.js';
import { ConfigStoreTag, SessionStoreTag } from '../core/schemas.js';
import { getRateLimitSleep, getUserPreferences, isExcludedGameName } from '../core/utils.js';
import { SteamClientTag } from '../services/SteamService.js';
import { request } from '../structures/HttpClient.js';

import type { Config, Game, Session, User } from '../core/schemas.js';
import type { SteamClient } from '../services/SteamService.js';
import type { HttpClientError, HttpClientTag } from '../structures/HttpClient.js';
import type { StoreClient } from '../structures/StoreClient.js';

const MAX_FREE_GAMES_BATCH = 50;
const FREE_GAMES_SCAN_INTERVAL_MS = 60_000;
const MAX_EMPTY_PAGE_RETRIES = 5;
const APP_ID_ATTRIBUTE_PATTERN = /data-ds-appid="([\d,]+)"/g;

export class RegistrationSemaphoreTag extends Context.Service<RegistrationSemaphoreTag, Semaphore.Semaphore>()('@helpers/RegistrationSemaphore') {}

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

export const makeFreeGamesPageCache: Effect.Effect<Cache.Cache<number, string, HttpClientError>, never, HttpClientTag> = Cache.make({
  capacity: 100,
  timeToLive: '2 minutes',
  lookup: fetchSearchPage,
});

const registerFreeGames = (
  user: User,
  config: Config,
  steamClient: SteamClient,
  sessionStore: StoreClient<Session>,
  freeGameList: ReadonlyArray<Game>,
  lastPage: number,
): Effect.Effect<void, never, RegistrationSemaphoreTag> =>
  Effect.gen(function* () {
    const semaphore = yield* RegistrationSemaphoreTag;

    yield* semaphore.withPermits(1)(
      Effect.gen(function* () {
        const games = freeGameList.slice(0, MAX_FREE_GAMES_BATCH);
        const ids = games.map((g) => g.appId);

        yield* steamClient.requestFreeLicense(ids).pipe(
          Effect.tapError((error) =>
            error instanceof SteamError && error.eresult === SteamUser.EResult.RateLimitExceeded
              ? Effect.gen(function* () {
                  const sleepMs = getRateLimitSleep(config.refreshGames);
                  yield* Effect.logWarning(`${user.username} FreeGame rate limit exceeded. Waiting ${sleepMs / 60000}m...`);
                  yield* Effect.sleep(`${sleepMs} millis`);
                })
              : Effect.void,
          ),
          catchAndLogUnlessTimeout(`${user.username} FreeGame registration failed`, undefined),
        );

        yield* Effect.logInfo(`${user.username} added ${games.length}/${freeGameList.length}/${lastPage} new games`);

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
): Effect.Effect<void, never, ConfigStoreTag | SessionStoreTag | SteamClientTag | RegistrationSemaphoreTag | FreeGamesPageCacheTag> =>
  Effect.gen(function* () {
    const configStore = yield* ConfigStoreTag;
    const config = yield* configStore.get;

    if (!config.fetchFreeGames && !user.fetchFreeGames) {
      return;
    }

    const sessionStore = yield* SessionStoreTag;
    const session = yield* sessionStore.get;

    const now = yield* Clock.currentTimeMillis;

    if (now - session.lastFreeGamesScan < FREE_GAMES_SCAN_INTERVAL_MS) {
      return;
    }

    yield* sessionStore.update((data) => ({ ...data, lastFreeGamesScan: now }));

    const pageCache = yield* FreeGamesPageCacheTag;
    const html = yield* Cache.get(pageCache, session.lastPage).pipe(catchAndLogUnlessTimeout(`${user.username} FreeGame collection failed`, ''));

    const steamClient = yield* SteamClientTag;

    if (html.length === 0) {
      const shouldReset = session.lastLoop + 1 >= MAX_EMPTY_PAGE_RETRIES;

      yield* sessionStore.update((data) =>
        shouldReset ? { ...data, lastLoop: 0, lastPage: 1, forceRegister: true, freeGameIds: [] } : { ...data, lastLoop: data.lastLoop + 1 },
      );

      if (session.freeGameList.length > 0 && (session.freeGameList.length >= MAX_FREE_GAMES_BATCH || shouldReset || session.forceRegister)) {
        yield* registerFreeGames(user, config, steamClient, sessionStore, session.freeGameList, shouldReset ? 1 : session.lastPage);
      }

      return;
    }

    const { whitelist, blacklist } = getUserPreferences(config, user, session.bannedGameIds);
    for (const game of session.ownedGameList) {
      blacklist.add(game.appId);
    }

    const knownIds = new Set(session.freeGameIds);
    const appIds: number[] = [];

    for (const [, rawIds] of html.matchAll(APP_ID_ATTRIBUTE_PATTERN)) {
      for (const part of rawIds.split(',')) {
        const appId = Number.parseInt(part, 10);

        if (appId > 0 && !blacklist.has(appId) && !knownIds.has(appId)) {
          knownIds.add(appId);
          appIds.push(appId);
        }
      }
    }

    const filtered: Game[] = [];

    if (appIds.length > 0) {
      const productInfo = yield* steamClient.getProductInfo(appIds, []).pipe(Effect.orElseSucceed(() => ({ apps: null })));

      if (isObjectLike(productInfo.apps)) {
        for (const appId of appIds) {
          const common = productInfo.apps[appId]?.appinfo?.common as Record<string, unknown> | undefined;

          if (!common || common.releasestate !== 'released' || String(common.type).toLowerCase() !== 'game' || typeof common.name !== 'string') {
            continue;
          }

          if (whitelist.has(appId) || !isExcludedGameName(common.name)) {
            filtered.push({ name: common.name, appId });
          }
        }
      }
    }

    const nextPage = session.lastPage + 1;
    const nextFreeGameList = filtered.length > 0 ? [...session.freeGameList, ...filtered] : session.freeGameList;

    yield* sessionStore.update((data) =>
      filtered.length > 0
        ? {
            ...data,
            freeGameIds: [...data.freeGameIds, ...filtered.map((g) => g.appId)],
            freeGameList: [...data.freeGameList, ...filtered],
            lastPage: data.lastPage + 1,
          }
        : { ...data, lastPage: data.lastPage + 1 },
    );

    if (nextFreeGameList.length > 0 && (nextFreeGameList.length >= MAX_FREE_GAMES_BATCH || session.forceRegister)) {
      yield* registerFreeGames(user, config, steamClient, sessionStore, nextFreeGameList, nextPage);
    }
  });
