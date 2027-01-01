import { createInterface } from 'node:readline';
import { chalk } from '@vegapunk/utilities';
import { Deferred, Effect } from 'effect';
import SteamTotp from 'steam-totp';
import SteamUser from 'steam-user';

import { ConfigStoreTag, SessionStoreTag } from '../core/schemas.js';
import { getRateLimitSleep } from '../core/utils.js';
import { waitForConnection } from '../structures/HttpClient.js';

import type { User } from '../core/schemas.js';
import type { SteamClient, SteamEvent, SteamNativeError } from '../services/SteamService.js';

const USER_OFFLINE_STATES: ReadonlySet<number> = new Set([SteamUser.EPersonaState.Offline, SteamUser.EPersonaState.Invisible]);

export const isFamilyOnline = (family: Record<string, number>): boolean =>
  Object.values(family).some((status) => status !== -1 && !USER_OFFLINE_STATES.has(status));

export interface InternalState {
  readonly isEnabled: boolean;
  readonly isPlaying: boolean;
  readonly family: Record<string, number>;
}

export interface UserWorkflowState {
  readonly loggedOn: Deferred.Deferred<void, never>;
  readonly get: Effect.Effect<InternalState>;
  readonly setFamilyStatus: (steamId: string, status: number) => Effect.Effect<void>;
  readonly setEnabled: (enabled: boolean) => Effect.Effect<void>;
  readonly setPlaying: (playing: boolean) => Effect.Effect<void>;
  readonly stopPlaying: Effect.Effect<void>;
  readonly reset: Effect.Effect<void>;
}

const updateUserConfig = (username: string, update: (user: User) => User) =>
  Effect.flatMap(ConfigStoreTag, (configStore) =>
    configStore.update((cfg) => ({
      ...cfg,
      users: cfg.users.map((u) => (u.username === username ? update(u) : u)),
    })),
  );

const handleLoggedOn = (user: User, steamClient: SteamClient, state: UserWorkflowState) =>
  Effect.gen(function* () {
    const configStore = yield* ConfigStoreTag;
    const sessionStore = yield* SessionStoreTag;
    const config = yield* configStore.get;

    const steamId = yield* steamClient.steamID;

    yield* Effect.logInfo(chalk`{bold.yellow ${user.username} logged on!}`);
    yield* steamClient.updatePersonaAndGames(SteamUser.EPersonaState.Invisible, []);

    yield* updateUserConfig(user.username, (u) => ({
      ...u,
      id: steamId?.toString() ?? u.id,
      password: u.refreshToken ? undefined : u.password,
    }));
    yield* sessionStore.setDelay(config.refreshGames);

    const succeedLoggedOn = Effect.gen(function* () {
      const session = yield* sessionStore.get;
      yield* Effect.logInfo(`${user.username} owns ${session.ownedGameList.length} games`);
      yield* Deferred.succeed(state.loggedOn, undefined);
    });

    if (!user.family?.length) {
      yield* succeedLoggedOn;
      return;
    }

    yield* steamClient.getPersonas(user.family);

    yield* Effect.forkScoped(
      Effect.gen(function* () {
        while (Object.values((yield* state.get).family).includes(-1)) {
          yield* Effect.sleep('100 millis');
        }

        yield* Effect.sleep('2 seconds');

        while (isFamilyOnline((yield* state.get).family)) {
          yield* Effect.sleep('5 seconds');
        }

        yield* succeedLoggedOn;
      }),
    );
  });

const handleSteamGuard = (user: User, event: Extract<SteamEvent, { _tag: 'SteamGuard' }>) =>
  Effect.gen(function* () {
    if (event.lastCodeWrong) {
      yield* Effect.logInfo(`${user.username} Steam Guard wrong`);
      yield* Effect.sleep('10 seconds');
    }

    yield* Effect.logInfo(`${user.username} needs Steam Guard`);

    if (user.secret) {
      const code = SteamTotp.generateAuthCode(user.secret);
      yield* Effect.logInfo(`${user.username} used ${code} as Steam Guard`);
      event.callback(code);
      return;
    }

    yield* Effect.callback<void>((resume) => {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      const prompt = `${user.username} Steam Guard${!event.domain ? ' App' : ''} Code: `;

      rl.question(prompt, (code) => {
        rl.close();
        event.callback(code);
        resume(Effect.void);
      });

      return Effect.sync(() => rl.close());
    });
  });

const handleError = (user: User, error: SteamNativeError, state: UserWorkflowState) =>
  Effect.gen(function* () {
    yield* state.reset;
    yield* Effect.logError(chalk`{red ${user.username} disconnected}`, error);

    switch (error.eresult) {
      case SteamUser.EResult.RateLimitExceeded: {
        const configStore = yield* ConfigStoreTag;
        const config = yield* configStore.get;
        const sleepMs = getRateLimitSleep(config.refreshGames);
        yield* Effect.logWarning(`${user.username} Rate Limit Exceeded. Sleeping for ${sleepMs / 60000}m...`);
        yield* Effect.sleep(`${sleepMs} millis`);
        break;
      }
      case SteamUser.EResult.LoggedInElsewhere:
      case SteamUser.EResult.LogonSessionReplaced:
      case SteamUser.EResult.AlreadyLoggedInElsewhere: {
        yield* Effect.logWarning(`${user.username} Logged in elsewhere. Sleeping for 10m...`);
        yield* Effect.sleep('10 minutes');
        break;
      }
      case SteamUser.EResult.AccessDenied:
      case SteamUser.EResult.InvalidPassword: {
        yield* Effect.logError(`${user.username} Invalid credentials/token. Clearing refresh token.`);
        yield* updateUserConfig(user.username, (u) => ({ ...u, refreshToken: undefined }));
        break;
      }
      case SteamUser.EResult.NoConnection:
      case SteamUser.EResult.ServiceUnavailable: {
        yield* waitForConnection();
        break;
      }
    }

    yield* Effect.logInfo(chalk`{yellow ${user.username} session ended, restarting...}`);
    return yield* Effect.fail(error);
  });

const handleVacBans = (user: User, event: Extract<SteamEvent, { _tag: 'VacBans' }>) =>
  Effect.gen(function* () {
    const sessionStore = yield* SessionStoreTag;

    if (event.numBans === 0) {
      const session = yield* sessionStore.get;
      if (session.bannedGameIds.length > 0) {
        yield* sessionStore.update((data) => ({ ...data, bannedGameIds: [] }));
      }
      yield* Effect.logInfo(`${user.username} has no VAC bans`);
      return;
    }

    yield* Effect.logInfo(chalk`{bold.red ${user.username} has ${event.numBans} VAC_ban(s)}`);
    yield* Effect.logInfo(`- ${event.appids.join(', ')}`);

    const configStore = yield* ConfigStoreTag;
    const config = yield* configStore.get;

    if (config.skipBannedGames) {
      yield* sessionStore.update((data) => ({
        ...data,
        bannedGameIds: [...event.appids],
        lastOwnGamesScan: 0,
      }));
    }
  });

const handleUserUpdate = (user: User, event: Extract<SteamEvent, { _tag: 'User' }>, steamClient: SteamClient, state: UserWorkflowState) =>
  Effect.gen(function* () {
    const { family, isPlaying } = yield* state.get;
    const userId = event.steamId.toString();

    if (!Object.hasOwn(family, userId)) {
      return;
    }

    const steamId = yield* steamClient.steamID;

    if (steamId?.toString() === userId) {
      return;
    }

    if (family[userId] !== -1 && event.user.persona_state === null) {
      return;
    }

    const persona = event.user.persona_state ?? SteamUser.EPersonaState.Offline;
    if (family[userId] !== persona) {
      yield* state.setFamilyStatus(userId, persona);
    }

    if (USER_OFFLINE_STATES.has(persona) || !isPlaying) {
      return;
    }

    yield* state.stopPlaying;
    yield* Effect.logInfo(chalk`{yellow ${user.username} paused: ${event.user.player_name || 'FamilyMember'} is online}`);
  });

export const handleSteamEvent = (event: SteamEvent, user: User, steamClient: SteamClient, state: UserWorkflowState) =>
  Effect.gen(function* () {
    switch (event._tag) {
      case 'LoggedOn': {
        yield* handleLoggedOn(user, steamClient, state);
        break;
      }
      case 'RefreshToken': {
        yield* updateUserConfig(user.username, (u) => ({ ...u, refreshToken: event.token }));
        break;
      }
      case 'SteamGuard': {
        yield* handleSteamGuard(user, event);
        break;
      }
      case 'Error': {
        return yield* handleError(user, event.error, state);
      }
      case 'VacBans': {
        yield* handleVacBans(user, event);
        break;
      }
      case 'User': {
        yield* handleUserUpdate(user, event, steamClient, state);
        break;
      }
    }
  });
