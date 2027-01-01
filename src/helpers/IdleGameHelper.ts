import { humanizeDuration } from '@vegapunk/utilities/time';
import { Clock, Effect, Random } from 'effect';
import SteamUser from 'steam-user';

import { SessionStoreTag } from '../core/schemas.js';
import { SteamClientTag } from '../services/SteamService.js';

const MAX_IDLE_GAMES = 32;

export const startIdleGames = (username: string): Effect.Effect<number, never, SteamClientTag | SessionStoreTag> =>
  Effect.gen(function* () {
    const sessionStore = yield* SessionStoreTag;
    const session = yield* sessionStore.get;

    const idleMinutes = yield* Random.nextIntBetween(60, 180);
    const idleMs = idleMinutes * 60_000;
    const now = yield* Clock.currentTimeMillis;
    const nextIdleAt = now + idleMs;

    if (session.ownedGameList.length === 0) {
      return nextIdleAt;
    }

    const count = Math.min(MAX_IDLE_GAMES, session.ownedGameList.length);
    const pool = session.ownedGameList.map((game) => game.appId);
    const ids = new Array<number>(count);

    for (let i = 0; i < count; i++) {
      const j = yield* Random.nextIntBetween(i, pool.length - 1);
      ids[i] = pool[j];
      pool[j] = pool[i];
    }

    const steamClient = yield* SteamClientTag;
    yield* steamClient.updatePersonaAndGames(SteamUser.EPersonaState.Online, ids);

    yield* Effect.logInfo(`${username} idling ${ids.length} games for ${humanizeDuration(idleMs, { units: ['h', 'm'], round: true })}`);
    yield* Effect.logInfo(`- ${ids.join(', ')}`);

    return nextIdleAt;
  });
