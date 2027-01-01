import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { parseJsonc } from '@vegapunk/utilities';
import { defaultsDeep } from '@vegapunk/utilities/common';
import { isErrorLike } from '@vegapunk/utilities/result';
import { Context, Data, Effect, Layer, Ref, Schedule, Schema, Scope, Struct } from 'effect';

type StoredSchema<A, E, RD, RE> = Schema.Codec<A, E, RD, RE> & {
  readonly mapFields?: (mapping: (fields: Schema.Struct.Fields) => Schema.Struct.Fields) => Schema.Codec<A, E, RD, RE>;
};

const withOptionalFields = <A, E, RD, RE>(schema: StoredSchema<A, E, RD, RE>): Schema.Codec<A, E, RD, RE> =>
  typeof schema.mapFields === 'function' ? schema.mapFields(Struct.map(Schema.optional)) : schema;

export class StoreClientError extends Data.TaggedError('StoreClientError')<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

export interface StoreClient<in out T> {
  readonly get: Effect.Effect<T>;
  readonly set: (data: Partial<T>) => Effect.Effect<void>;
  readonly update: (f: (data: T) => T) => Effect.Effect<void>;
  readonly setDelay: (delayMs: number) => Effect.Effect<void>;
}

const loadStore = (filePath: string): Effect.Effect<unknown> =>
  // @effect-diagnostics-next-line unknownInEffectCatch:off
  Effect.tryPromise({
    try: () => readFile(filePath, 'utf-8'),
    catch: (cause) => cause,
  }).pipe(
    Effect.flatMap((content) =>
      // @effect-diagnostics-next-line unknownInEffectCatch:off
      Effect.try({
        try: () => parseJsonc<unknown>(content),
        catch: (cause) => cause,
      }),
    ),
    Effect.catch((cause) => {
      if (isErrorLike<{ readonly code?: string }>(cause) && cause.code === 'ENOENT') {
        return Effect.succeed({});
      }

      return Effect.logWarning(`Failed to load store file ${filePath}, using defaults`, cause).pipe(Effect.as({}));
    }),
  );

const saveStore = <A, E, EE, RE>(filePath: string, encode: (a: A) => Effect.Effect<E, EE, RE>, data: A): Effect.Effect<void, StoreClientError, RE> =>
  Effect.gen(function* () {
    yield* Effect.tryPromise({
      try: () => mkdir(dirname(filePath), { recursive: true }),
      catch: (cause) => new StoreClientError({ message: `Failed to ensure directory: ${dirname(filePath)}`, cause }),
    });

    const encoded = yield* encode(data).pipe(
      Effect.mapError((cause) => new StoreClientError({ message: `Failed to encode store: ${filePath}`, cause })),
    );

    const tempPath = `${filePath}.tmp`;
    const content = JSON.stringify(encoded);

    yield* Effect.tryPromise({
      try: () => writeFile(tempPath, content),
      catch: (cause) => new StoreClientError({ message: `Failed to write temp store: ${tempPath}`, cause }),
    });

    yield* Effect.tryPromise({
      try: () => rename(tempPath, filePath),
      catch: (cause) => new StoreClientError({ message: `Failed to rename store: ${tempPath} -> ${filePath}`, cause }),
    });
  });

export const makeStoreClient = <A extends object, E, RD, RE>(
  filePath: string,
  schema: Schema.Codec<A, E, RD, RE>,
  initialData: A,
  initialDelay = 1000,
  isReadOnly = false,
): Effect.Effect<StoreClient<A>, never, Scope.Scope | RD | RE> =>
  Effect.gen(function* () {
    const delayRef = yield* Ref.make(Math.max(1000, initialDelay));
    const dirtyRef = yield* Ref.make(false);

    const decode = Schema.decodeUnknownEffect(withOptionalFields(schema));
    const rawData = yield* loadStore(filePath);
    const validatedData = yield* decode(rawData).pipe(
      Effect.map((partial) => defaultsDeep<A>({}, partial, initialData)),
      Effect.catch((error) =>
        Effect.gen(function* () {
          yield* Effect.logWarning(`Store validation failed for ${filePath}, using defaults`);
          yield* Effect.logDebug(error);

          return defaultsDeep<A>({}, initialData);
        }),
      ),
    );

    const dataRef = yield* Ref.make(validatedData);

    if (!isReadOnly) {
      const encode = Schema.encodeEffect(schema);
      const save = Effect.gen(function* () {
        const isDirty = yield* Ref.getAndSet(dirtyRef, false);

        if (!isDirty) {
          return;
        }

        const data = yield* Ref.get(dataRef);

        yield* saveStore(filePath, encode, data).pipe(
          Effect.catch((error) =>
            Effect.gen(function* () {
              yield* Ref.set(dirtyRef, true);
              yield* Effect.logError(`Store auto-save failed for ${filePath}`, error);
            }),
          ),
        );
      });

      yield* Effect.forkScoped(
        Effect.gen(function* () {
          yield* Effect.sleep(`${yield* Ref.get(delayRef)} millis`);
          yield* save;
        }).pipe(Effect.repeat(Schedule.forever)),
      );

      yield* Effect.addFinalizer(() => save);
    }

    return {
      get: Ref.get(dataRef),
      set: (partial) => Ref.update(dataRef, (current) => ({ ...current, ...partial })).pipe(Effect.andThen(Ref.set(dirtyRef, true))),
      update: (f) => Ref.update(dataRef, f).pipe(Effect.andThen(Ref.set(dirtyRef, true))),
      setDelay: (delayMs) => Ref.set(delayRef, Math.max(1000, delayMs)),
    } satisfies StoreClient<A>;
  });

export const StoreClientLayer = <I, S extends StoreClient<A>, A extends object, E, RD, RE>(
  tag: Context.Key<I, S>,
  filePath: string,
  schema: Schema.Codec<A, E, RD, RE>,
  initialData: A,
  initialDelay = 1000,
  isReadOnly = false,
): Layer.Layer<I, never, RD | RE> =>
  Layer.effect(tag, makeStoreClient(filePath, schema, initialData, initialDelay, isReadOnly).pipe(Effect.map((client) => client as unknown as S)));
