import { ChildProcess, fork } from 'node:child_process';
import process from 'node:process';
import { chalk } from '@vegapunk/utilities';
import { isObjectLike } from '@vegapunk/utilities/common';
import { Cause, Data, Effect, Exit, Fiber, Layer } from 'effect';

export interface RuntimeBridge {
  readonly runFork: <A, E, R>(effect: Effect.Effect<A, E, R>) => Fiber.Fiber<A, E>;
  readonly runSync: <A, E, R>(effect: Effect.Effect<A, E, R>) => A;
  readonly runPromise: <A, E, R>(effect: Effect.Effect<A, E, R>) => Promise<A>;
}

export const makeRuntimeBridge = Effect.gen(function* () {
  const services = yield* Effect.context<unknown>();
  return {
    runFork: Effect.runForkWith(services),
    runSync: Effect.runSyncWith(services),
    runPromise: Effect.runPromiseWith(services),
  } satisfies RuntimeBridge;
});

class RuntimeRestartSignal extends Data.TaggedError('RuntimeRestartSignal') {}
class RuntimeShutdownSignal extends Data.TaggedError('RuntimeShutdownSignal') {}

export interface RuntimeCycleOptions {
  readonly maxRestarts?: number;
  readonly intervalMs?: number;
  readonly restartDelayMs?: number;
  readonly logger?: Layer.Layer<never, never>;
}

export const restartMainCycle: Effect.Effect<never, RuntimeRestartSignal> = Effect.fail(new RuntimeRestartSignal());

export const shutdownMainCycle: Effect.Effect<never, RuntimeShutdownSignal> = Effect.fail(new RuntimeShutdownSignal());

export const cycleUntilMidnight = Effect.gen(function* () {
  const msUntilMidnight = yield* Effect.sync(() => {
    const now = new Date();
    const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 0, 0);
    return tomorrow.getTime() - now.getTime();
  });

  yield* Effect.sleep(`${msUntilMidnight} millis`);
  yield* Effect.logInfo(chalk`{bold.yellow It's midnight time. Restarting system...}`);
  return yield* restartMainCycle;
});

export const runMainCycle = <A, E, R>(program: Effect.Effect<A, E, R>, options: RuntimeCycleOptions = {}): void => {
  const { maxRestarts = 3, intervalMs = 60_000, restartDelayMs = 5_000 } = options;

  if (typeof process.send === 'function') {
    const childMain = Effect.gen(function* () {
      const { runFork, runPromise } = yield* makeRuntimeBridge;

      const fiber = runFork(Effect.scoped(program));

      let cleaningUp = false;
      const cleanUp = () => {
        if (cleaningUp) {
          return;
        }

        cleaningUp = true;
        runPromise(Fiber.interrupt(fiber))
          .then(() => process.exit(0))
          .catch(() => process.exit(1));
      };

      process.once('SIGINT', cleanUp);
      process.once('SIGTERM', cleanUp);

      const exitValue = yield* Fiber.join(fiber).pipe(Effect.exit);

      process.off('SIGINT', cleanUp);
      process.off('SIGTERM', cleanUp);

      if (cleaningUp) {
        return;
      }

      if (Exit.isSuccess(exitValue)) {
        process.exit(0);
      }

      const sendAndExit = (type: 'restart' | 'shutdown') => {
        if (!process.connected || !process.send) {
          process.exit(0);
        }

        process.send({ type }, undefined, undefined, () => {
          process.exit(0);
        });
      };

      for (const reason of exitValue.cause.reasons) {
        if (!Cause.isFailReason(reason)) {
          continue;
        }

        if (reason.error instanceof RuntimeRestartSignal) {
          sendAndExit('restart');
          return;
        }

        if (reason.error instanceof RuntimeShutdownSignal) {
          sendAndExit('shutdown');
          return;
        }
      }

      yield* Effect.logError(chalk`{bold.red System encountered an error}`, exitValue.cause);
      process.exit(1);
    });

    const childMainWithLogger = options.logger ? childMain.pipe(Effect.provide(options.logger)) : childMain;
    Effect.runPromise(childMainWithLogger as Effect.Effect<never, never, never>);
    return;
  }

  const runChildProcess = (currentChildRef: { current: ChildProcess | null }) => {
    return Effect.callback<{ code: number | null; signal: NodeJS.Signals | null; action: 'restart' | 'shutdown' | null }>((resume) => {
      const cleanUp = () => {
        if (currentChildRef.current) {
          try {
            currentChildRef.current.kill('SIGTERM');
          } catch {}
          currentChildRef.current = null;
        }
      };

      cleanUp();

      const child = fork(process.argv[1], process.argv.slice(2), {
        execPath: process.execPath,
        stdio: 'inherit',
      });
      currentChildRef.current = child;

      let action: 'restart' | 'shutdown' | null = null;
      let resolved = false;

      const handleMessage = (message: unknown) => {
        if (isObjectLike(message) && 'type' in message && (message.type === 'restart' || message.type === 'shutdown')) {
          action = message.type;
        }
      };

      const handleExit = (code: number | null, signal: NodeJS.Signals | null) => {
        if (resolved) {
          return;
        }

        resolved = true;
        currentChildRef.current = null;
        resume(Effect.succeed({ code, signal, action }));
      };

      const handleError = () => handleExit(1, null);

      child.on('message', handleMessage);
      child.once('exit', handleExit);
      child.once('error', handleError);

      return Effect.sync(() => {
        child.off('message', handleMessage);
        child.off('exit', handleExit);
        child.off('error', handleError);
        cleanUp();
      });
    });
  };

  const parentMain = Effect.gen(function* () {
    let restartTimes: number[] = [];
    const currentChildRef = { current: null as ChildProcess | null };
    let cooldownHours = 1;

    let isShuttingDown = false;
    const cleanUp = (signal: NodeJS.Signals) => {
      if (isShuttingDown) {
        return;
      }

      isShuttingDown = true;
      if (currentChildRef.current) {
        try {
          currentChildRef.current.kill(signal);
        } catch {}
      } else {
        process.exit(0);
      }
    };

    const onSigInt = () => cleanUp('SIGINT');
    const onSigTerm = () => cleanUp('SIGTERM');

    process.once('SIGINT', onSigInt);
    process.once('SIGTERM', onSigTerm);

    try {
      while (true) {
        const { code, signal, action } = yield* runChildProcess(currentChildRef);

        if (isShuttingDown) {
          process.exit(0);
        }

        if (signal === 'SIGINT' || signal === 'SIGTERM') {
          yield* Effect.logInfo(chalk`{bold.yellow Child process requested ${signal}. Parent exiting.}`);
          process.exit(0);
        }

        if (action === 'shutdown') {
          yield* Effect.logInfo(chalk`{bold.green Child process requested SHUTDOWN. Parent exiting.}`);
          process.exit(0);
        }

        if (action === 'restart' || code === 0) {
          restartTimes = [];
          cooldownHours = 1;
          continue;
        }

        const now = Date.now();
        restartTimes = restartTimes.filter((t) => now - t < intervalMs);
        restartTimes.push(now);

        if (restartTimes.length >= maxRestarts) {
          yield* Effect.logWarning(
            chalk`{bold.red System crashed ${restartTimes.length} times. Cooling down for ${cooldownHours}h before restarting...}`,
          );
          yield* Effect.sleep(`${cooldownHours} hours`);
          restartTimes = [];
          cooldownHours = Math.min(cooldownHours * 2, 24);
          continue;
        }

        yield* Effect.logInfo(chalk`{bold.yellow Restarting in ${restartDelayMs / 1000}s (${restartTimes.length}/${maxRestarts})...}`);
        yield* Effect.sleep(`${restartDelayMs} millis`);
      }
    } finally {
      process.off('SIGINT', onSigInt);
      process.off('SIGTERM', onSigTerm);
    }
  });

  const parentMainWithLogger = options.logger ? parentMain.pipe(Effect.provide(options.logger)) : parentMain;
  Effect.runPromise(parentMainWithLogger as Effect.Effect<never, never, never>);
};
