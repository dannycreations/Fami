import { unionBy } from '@vegapunk/utilities/common';
import { Clock, Effect } from 'effect';

import { catchAndLogUnlessTimeout } from '../core/errors.js';
import { ConfigStoreTag, SessionStore } from '../core/schemas.js';
import { filterGames, getUserPreferences } from '../core/utils.js';
import { SteamClientTag } from '../services/SteamService.js';

import type { User } from '../core/schemas.js';

export const collectOwnGames = (user: User): Effect.Effect<void, never, SteamClientTag | ConfigStoreTag | SessionStore> =>
  Effect.gen(function* () {
    const steamClient = yield* SteamClientTag;
    const configStore = yield* ConfigStoreTag;
    const sessionStore = yield* SessionStore;

    const steamId = yield* steamClient.steamID;

    if (!steamId) {
      return;
    }

    const config = yield* configStore.get;
    const session = yield* sessionStore.get;

    const now = yield* Clock.currentTimeMillis;

    if (now - session.lastOwnGamesScan < config.refreshGames) {
      return;
    }

    const preferences = getUserPreferences(config, user, session.bannedGameIds);

    const apps = yield* steamClient.getUserOwnedApps(steamId, { includeFreeSub: true, includePlayedFreeGames: true }).pipe(
      Effect.map((r) => r.apps ?? []),
      catchAndLogUnlessTimeout(`${user.username} OwnGame scanning failed`, null),
    );

    if (!apps) {
      return;
    }

    const ownedGames = apps.map((a) => ({ appId: a.appid, name: a.name || 'unknown' }));
    const whitelistGames = Array.from(preferences.whitelist).map((appId) => ({ appId, name: 'unknown' }));

    const filtered = filterGames(
      unionBy(ownedGames, whitelistGames, (game) => game.appId),
      preferences,
    );

    const ownedIds = new Set(session.ownedGameList.map((game) => game.appId));
    const newGames = filtered.filter((g) => !ownedIds.has(g.appId));

    yield* sessionStore.update((data) => ({
      ...data,
      ownedGameList: [...data.ownedGameList, ...newGames],
      lastOwnGamesScan: now,
    }));
  });
