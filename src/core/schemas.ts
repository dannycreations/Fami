import { Context, HashSet, Schema, SchemaGetter, Semaphore } from 'effect';

import type { StoreClient } from '../structures/StoreClient.js';

const GameIdSet = Schema.Array(Schema.Finite).pipe(
  Schema.decodeTo(Schema.HashSet(Schema.Finite), {
    decode: SchemaGetter.transform((values: ReadonlyArray<number>) => HashSet.fromIterable(values)),
    encode: SchemaGetter.transform((set: HashSet.HashSet<number>) => Array.from(set)),
  }),
);

export class RegistrationSemaphore extends Context.Service<RegistrationSemaphore, Semaphore.Semaphore>()('RegistrationSemaphore') {}

export const GameContext = Schema.Struct({
  name: Schema.String,
  appId: Schema.Finite,
});

export type GameContext = Schema.Schema.Type<typeof GameContext>;

export const PreferenceSchema = Schema.Struct({
  fetchFreeGames: Schema.optional(Schema.Boolean),
  whitelistGameIds: Schema.optional(Schema.Array(Schema.Finite)),
  blacklistGameIds: Schema.optional(Schema.Array(Schema.Finite)),
  family: Schema.optional(Schema.Array(Schema.String)),
});

export type PreferenceSchema = Schema.Schema.Type<typeof PreferenceSchema>;

export const UserContext = Schema.Struct({
  id: Schema.optional(Schema.String),
  username: Schema.String,
  password: Schema.optional(Schema.String),
  secret: Schema.optional(Schema.String),
  refreshToken: Schema.optional(Schema.String),
  ...PreferenceSchema.fields,
});

export type UserContext = Schema.Schema.Type<typeof UserContext>;

export const ConfigContext = Schema.Struct({
  refreshGames: Schema.Finite,
  skipBannedGames: Schema.Boolean,
  ...PreferenceSchema.fields,
  users: Schema.Array(UserContext),
});

export type ConfigContext = Schema.Schema.Type<typeof ConfigContext>;

export const INITIAL_CONFIG: ConfigContext = {
  refreshGames: 3_600_000,
  fetchFreeGames: false,
  skipBannedGames: true,
  whitelistGameIds: [],
  blacklistGameIds: [],
  family: [],
  users: [],
};

export class ConfigStoreTag extends Context.Service<ConfigStoreTag, StoreClient<ConfigContext>>()('@schemas/ConfigStore') {}

export const SessionContext = Schema.Struct({
  lastLoop: Schema.Finite,
  lastPage: Schema.Finite,
  lastOwnGamesScan: Schema.Finite,
  lastFreeGamesScan: Schema.Finite,
  freeGameIds: GameIdSet,
  freeGameList: Schema.Array(GameContext),
  forceRegister: Schema.Boolean,
  ownedGameList: Schema.Array(GameContext),
  bannedGameIds: GameIdSet,
});

export type SessionContext = Schema.Schema.Type<typeof SessionContext>;

export const INITIAL_SESSION: SessionContext = {
  lastLoop: 0,
  lastPage: 1,
  lastOwnGamesScan: 0,
  lastFreeGamesScan: 0,
  freeGameIds: HashSet.empty(),
  freeGameList: [],
  forceRegister: false,
  ownedGameList: [],
  bannedGameIds: HashSet.empty(),
};

export const getOwnedGameIds = (session: SessionContext): HashSet.HashSet<number> =>
  HashSet.fromIterable(session.ownedGameList.map((game) => game.appId));

export class SessionStore extends Context.Service<SessionStore, StoreClient<SessionContext>>()('@schemas/SessionStore') {}

export const UserStatus = Schema.Struct({
  persona_state: Schema.NullOr(Schema.Finite),
  player_name: Schema.NullOr(Schema.String),
});

export type UserStatus = Schema.Schema.Type<typeof UserStatus>;
