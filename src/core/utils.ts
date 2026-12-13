import type { Config, Game, User } from './schemas.js';

const RATE_LIMIT_MIN_MS = 1_800_000;
const EXCLUDED_GAME_NAME_PATTERN = /\b(?:Beta|Demo|P(?:laytest|TS)|Public (?:Beta|Test)|Test|Unstable)\b/i;

export interface GameFilter {
  readonly whitelist: ReadonlySet<number>;
  readonly blacklist: ReadonlySet<number>;
}

export const getUserPreferences = (config: Config, user: User, bannedIds: Iterable<number> = []): GameFilter => ({
  whitelist: new Set([...(config.whitelistGameIds ?? []), ...(user.whitelistGameIds ?? [])]),
  blacklist: new Set([...(config.blacklistGameIds ?? []), ...(user.blacklistGameIds ?? []), ...bannedIds]),
});

export const filterGames = (games: ReadonlyArray<Game>, filter: GameFilter): ReadonlyArray<Game> =>
  games.filter((game) => {
    if (filter.whitelist.has(game.appId)) {
      return true;
    }

    if (filter.blacklist.has(game.appId)) {
      return false;
    }

    return !EXCLUDED_GAME_NAME_PATTERN.test(game.name);
  });

export const parseAppIdsFromHtml = (html: string): ReadonlyArray<number> => {
  const ids = new Set<number>();

  for (const [, rawIds] of html.matchAll(/data-ds-appid="([\d,]+)"/g)) {
    for (const part of rawIds.split(',')) {
      const appId = Number.parseInt(part, 10);

      if (appId > 0) {
        ids.add(appId);
      }
    }
  }

  return Array.from(ids);
};

export const getRateLimitSleep = (refreshGames: number): number => Math.max(refreshGames, RATE_LIMIT_MIN_MS);
