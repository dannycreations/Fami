import 'dotenv/config';

import { join } from 'node:path';
import { Effect, Layer, Semaphore } from 'effect';

import { ConfigSchema, ConfigStoreTag, INITIAL_CONFIG } from './core/schemas.js';
import { FreeGamesPageCacheTag, makeFreeGamesPageCache, RegistrationSemaphoreTag } from './helpers/FreeGameHelper.js';
import { HttpClientLayer } from './structures/HttpClient.js';
import { LoggerClientLayer } from './structures/LoggerClient.js';
import { cycleUntilMidnight, runMainCycle, shutdownMainCycle } from './structures/RuntimeClient.js';
import { StoreClientLayer } from './structures/StoreClient.js';
import { runUserWorkflow } from './workflows/UserWorkflow.js';

const program = Effect.gen(function* () {
  const configStore = yield* ConfigStoreTag;
  const config = yield* configStore.get;

  if (config.users.length === 0) {
    yield* Effect.logWarning('No users found in settings.json. Please add users to the configuration.');
    return yield* shutdownMainCycle;
  }

  yield* configStore.setDelay(config.refreshGames);

  const registrationSemaphore = yield* Semaphore.make(1);
  const freeGamesPageCache = yield* makeFreeGamesPageCache;

  yield* Effect.all([cycleUntilMidnight, ...config.users.map((user) => runUserWorkflow(user))], {
    concurrency: 'unbounded',
  }).pipe(Effect.provideService(RegistrationSemaphoreTag, registrationSemaphore), Effect.provideService(FreeGamesPageCacheTag, freeGamesPageCache));
});

const logger = LoggerClientLayer();
const configPath = join(process.cwd(), 'sessions', 'settings.json');

runMainCycle(
  program.pipe(Effect.provide(Layer.mergeAll(HttpClientLayer, StoreClientLayer(ConfigStoreTag, configPath, ConfigSchema, INITIAL_CONFIG, 60_000)))),
  { logger },
);
