import type { Config, User } from './schemas.js';

const RATE_LIMIT_MIN_MS = 1_800_000;
const EXCLUDED_GAME_NAME_PATTERN = /\b(?:Beta|Demo|P(?:laytest|TS)|Public (?:Beta|Test)|Test|Unstable)\b/i;

export const getUserPreferences = (
  config: Config,
  user: User,
  excludedIds?: Iterable<number>,
): { readonly whitelist: Set<number>; readonly blacklist: Set<number> } => {
  const whitelist = new Set(config.whitelistGameIds);
  for (const id of user.whitelistGameIds ?? []) {
    whitelist.add(id);
  }

  const blacklist = new Set(config.blacklistGameIds);
  for (const id of user.blacklistGameIds ?? []) {
    blacklist.add(id);
  }
  for (const id of excludedIds ?? []) {
    blacklist.add(id);
  }

  return { whitelist, blacklist };
};

export const isExcludedGameName = (name: string): boolean => EXCLUDED_GAME_NAME_PATTERN.test(name);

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
