import { createInterface } from 'node:readline';
import { chalk } from '@vegapunk/utilities';
import { Deferred, Effect } from 'effect';
import SteamTotp from 'steam-totp';
import SteamUser from 'steam-user';

import { ConfigStoreTag, SessionStore } from '../core/schemas.js';
import { getRateLimitSleep } from '../core/utils.js';
import { waitForConnection } from '../structures/HttpClient.js';

import type { User } from '../core/schemas.js';
import type { SteamClient, SteamEvent } from '../services/SteamService.js';

const USER_OFFLINE_STATE: readonly number[] = [SteamUser.EPersonaState.Offline, SteamUser.EPersonaState.Invisible];

export const isFamilyOnline = (family: Record<string, number>): boolean =>
  Object.values(family).some((status) => !USER_OFFLINE_STATE.includes(status));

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
  readonly setGamesPlayed: (appIds: ReadonlyArray<number>) => Effect.Effect<void>;
  readonly reset: Effect.Effect<void>;
}

export const handleLoggedOn = (user: User, steamClient: SteamClient, state: UserWorkflowState) =>
  Effect.gen(function* () {
    const configStore = yield* ConfigStoreTag;
    const sessionStore = yield* SessionStore;
    const config = yield* configStore.get;

    const steamId = yield* steamClient.steamID;

    yield* Effect.logInfo(chalk`{bold.yellow ${user.username} logged on!}`);
    yield* steamClient.updatePersonaAndGames(SteamUser.EPersonaState.Invisible, []);

    yield* configStore.update((cfg) => ({
      ...cfg,
      users: cfg.users.map((u) =>
        u.username === user.username ? { ...u, id: steamId!.toString(), password: u.refreshToken ? undefined : u.password } : u,
      ),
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

    yield* Effect.forkDetach(
      Effect.gen(function* () {
        while (true) {
          const { family } = yield* state.get;
          if (!Object.values(family).some((status) => status === -1)) {
            break;
          }
          yield* Effect.sleep('100 millis');
        }

        yield* Effect.sleep('2 seconds');

        while (true) {
          if (!isFamilyOnline((yield* state.get).family)) {
            break;
          }
          yield* Effect.sleep('5 seconds');
        }

        yield* succeedLoggedOn;
      }),
    );
  });

export const handleSteamGuard = (user: User, event: Extract<SteamEvent, { _tag: 'SteamGuard' }>) =>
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
    });
  });

export const handleError = (user: User, error: Error & { eresult?: number }, state: UserWorkflowState) =>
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
        const configStore = yield* ConfigStoreTag;
        yield* Effect.logError(`${user.username} Invalid credentials/token. Clearing refresh token.`);
        yield* configStore.update((cfg) => ({
          ...cfg,
          users: cfg.users.map((u) => (u.username === user.username ? { ...u, refreshToken: undefined } : u)),
        }));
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

export const handleVacBans = (user: User, event: Extract<SteamEvent, { _tag: 'VacBans' }>) =>
  Effect.gen(function* () {
    const configStore = yield* ConfigStoreTag;
    const sessionStore = yield* SessionStore;

    if (event.numBans === 0) {
      yield* sessionStore.update((data) => ({ ...data, bannedGameIds: [] }));
      yield* Effect.logInfo(`${user.username} has no VAC bans`);
      return;
    }

    yield* Effect.logInfo(chalk`{bold.red ${user.username} has ${event.numBans} VAC_ban(s)}`);
    yield* Effect.logInfo(`- ${event.appids.join(', ')}`);

    const config = yield* configStore.get;

    if (config.skipBannedGames) {
      yield* sessionStore.update((data) => ({
        ...data,
        bannedGameIds: [...event.appids],
        lastOwnGamesScan: 0,
      }));
    }
  });

export const handleUserUpdate = (user: User, event: Extract<SteamEvent, { _tag: 'User' }>, steamClient: SteamClient, state: UserWorkflowState) =>
  Effect.gen(function* () {
    const userId = event.steamId.toString();
    const steamId = yield* steamClient.steamID;

    if (steamId?.toString() === userId) {
      return;
    }

    const { family, isEnabled, isPlaying } = yield* state.get;

    if (!(userId in family)) {
      return;
    }

    if (family[userId] !== -1 && event.user.persona_state === null) {
      return;
    }

    const persona = event.user.persona_state ?? SteamUser.EPersonaState.Offline;
    yield* state.setFamilyStatus(userId, persona);

    if (USER_OFFLINE_STATE.includes(persona)) {
      return;
    }

    if (!isEnabled && !isPlaying) {
      return;
    }

    if (isPlaying) {
      yield* state.setGamesPlayed([]);
      yield* Effect.logInfo(chalk`{yellow ${user.username} paused: ${event.user.player_name || 'FamilyMember'} is online}`);
    }
  });

export const handleSteamEvent = (event: SteamEvent, user: User, steamClient: SteamClient, state: UserWorkflowState) =>
  Effect.gen(function* () {
    switch (event._tag) {
      case 'LoggedOn': {
        yield* handleLoggedOn(user, steamClient, state);
        break;
      }
      case 'RefreshToken': {
        const configStore = yield* ConfigStoreTag;
        yield* configStore.update((cfg) => ({
          ...cfg,
          users: cfg.users.map((u) => (u.username === user.username ? { ...u, refreshToken: event.token } : u)),
        }));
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
