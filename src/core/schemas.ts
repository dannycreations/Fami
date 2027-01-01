import { Context, Schema } from 'effect';

import type { StoreClient } from '../structures/StoreClient.js';

const Preferences = Schema.Struct({
  fetchFreeGames: Schema.optional(Schema.Boolean),
  whitelistGameIds: Schema.optional(Schema.Array(Schema.Finite)),
  blacklistGameIds: Schema.optional(Schema.Array(Schema.Finite)),
  family: Schema.optional(Schema.Array(Schema.String)),
});

export const GameSchema = Schema.Struct({
  name: Schema.String,
  appId: Schema.Finite,
});

export type Game = Schema.Schema.Type<typeof GameSchema>;

export const UserSchema = Schema.Struct({
  id: Schema.optional(Schema.String),
  username: Schema.String,
  password: Schema.optional(Schema.String),
  secret: Schema.optional(Schema.String),
  refreshToken: Schema.optional(Schema.String),
  ...Preferences.fields,
});

export type User = Schema.Schema.Type<typeof UserSchema>;

export const ConfigSchema = Schema.Struct({
  refreshGames: Schema.Finite,
  skipBannedGames: Schema.Boolean,
  ...Preferences.fields,
  users: Schema.Array(UserSchema),
});

export type Config = Schema.Schema.Type<typeof ConfigSchema>;

export const INITIAL_CONFIG: Config = {
  refreshGames: 3_600_000,
  fetchFreeGames: false,
  skipBannedGames: true,
  whitelistGameIds: [],
  blacklistGameIds: [],
  family: [],
  users: [],
};

export class ConfigStoreTag extends Context.Service<ConfigStoreTag, StoreClient<Config>>()('@schemas/ConfigStore') {}

export const SessionSchema = Schema.Struct({
  lastLoop: Schema.Finite,
  lastPage: Schema.Finite,
  lastOwnGamesScan: Schema.Finite,
  lastFreeGamesScan: Schema.Finite,
  freeGameIds: Schema.Array(Schema.Finite),
  freeGameList: Schema.Array(GameSchema),
  forceRegister: Schema.Boolean,
  ownedGameList: Schema.Array(GameSchema),
  bannedGameIds: Schema.Array(Schema.Finite),
});

export type Session = Schema.Schema.Type<typeof SessionSchema>;

export const INITIAL_SESSION: Session = {
  lastLoop: 0,
  lastPage: 1,
  lastOwnGamesScan: 0,
  lastFreeGamesScan: 0,
  freeGameIds: [],
  freeGameList: [],
  forceRegister: false,
  ownedGameList: [],
  bannedGameIds: [],
};

export class SessionStoreTag extends Context.Service<SessionStoreTag, StoreClient<Session>>()('@schemas/SessionStore') {}
