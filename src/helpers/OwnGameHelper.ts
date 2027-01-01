import { Clock, Effect } from 'effect';

import { catchAndLogUnlessTimeout } from '../core/errors.js';
import { ConfigStoreTag, SessionStoreTag } from '../core/schemas.js';
import { getUserPreferences, isExcludedGameName } from '../core/utils.js';
import { SteamClientTag } from '../services/SteamService.js';

import type { Game, User } from '../core/schemas.js';

export const collectOwnGames = (user: User): Effect.Effect<void, never, SteamClientTag | ConfigStoreTag | SessionStoreTag> =>
  Effect.gen(function* () {
    const steamClient = yield* SteamClientTag;
    const steamId = yield* steamClient.steamID;

    if (!steamId) {
      return;
    }

    const configStore = yield* ConfigStoreTag;
    const sessionStore = yield* SessionStoreTag;
    const config = yield* configStore.get;
    const session = yield* sessionStore.get;

    const now = yield* Clock.currentTimeMillis;

    if (now - session.lastOwnGamesScan < config.refreshGames) {
      return;
    }

    const apps = yield* steamClient.getUserOwnedApps(steamId, { includeFreeSub: true, includePlayedFreeGames: true }).pipe(
      Effect.map((r) => r.apps ?? []),
      catchAndLogUnlessTimeout(`${user.username} OwnGame scanning failed`, null),
    );

    if (!apps) {
      return;
    }

    const preferences = getUserPreferences(config, user, session.bannedGameIds);
    const seenIds = new Set(session.ownedGameList.map((game) => game.appId));
    const newGames: Game[] = [];

    for (const app of apps) {
      if (seenIds.has(app.appid)) {
        continue;
      }
      seenIds.add(app.appid);

      const name = app.name || 'unknown';
      if (preferences.whitelist.has(app.appid) || (!preferences.blacklist.has(app.appid) && !isExcludedGameName(name))) {
        newGames.push({ appId: app.appid, name });
      }
    }

    for (const appId of preferences.whitelist) {
      if (!seenIds.has(appId)) {
        newGames.push({ appId, name: 'unknown' });
      }
    }

    yield* sessionStore.update((data) =>
      newGames.length > 0
        ? { ...data, ownedGameList: [...data.ownedGameList, ...newGames], lastOwnGamesScan: now }
        : { ...data, lastOwnGamesScan: now },
    );
  });
