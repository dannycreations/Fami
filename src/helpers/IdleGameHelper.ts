import { humanizeDuration } from '@vegapunk/utilities/time';
import { Clock, Effect, Random } from 'effect';
import SteamUser from 'steam-user';

import { SessionStore } from '../core/schemas.js';
import { SteamClientTag } from '../services/SteamService.js';

const MAX_IDLE_GAMES = 32;

export const startIdleGames = (username: string): Effect.Effect<number, never, SteamClientTag | SessionStore> =>
  Effect.gen(function* () {
    const steamClient = yield* SteamClientTag;
    const sessionStore = yield* SessionStore;
    const session = yield* sessionStore.get;

    const idleMinutes = yield* Random.nextIntBetween(60, 180);
    const idleMs = idleMinutes * 60_000;
    const now = yield* Clock.currentTimeMillis;
    const nextIdleAt = now + idleMs;

    if (session.ownedGameList.length === 0) {
      return nextIdleAt;
    }

    const count = Math.min(MAX_IDLE_GAMES, session.ownedGameList.length);
    const indices = Array.from({ length: session.ownedGameList.length }, (_, i) => i);

    for (let i = 0; i < count; i++) {
      const j = yield* Random.nextIntBetween(i, session.ownedGameList.length - 1);
      [indices[i], indices[j]] = [indices[j], indices[i]];
    }

    const ids = indices.slice(0, count).map((idx) => session.ownedGameList[idx].appId);

    yield* steamClient.updatePersonaAndGames(SteamUser.EPersonaState.Online, ids);

    yield* Effect.logInfo(`${username} idling ${ids.length} games for ${humanizeDuration(idleMs, { units: ['h', 'm'], round: true })}`);
    yield* Effect.logInfo(`- ${ids.join(', ')}`);

    return nextIdleAt;
  });
