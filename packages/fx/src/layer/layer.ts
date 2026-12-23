import type { Context, ContextRegistry } from '@/core/context';
import type { Env } from '@/core/env';
import { Exit } from '@/core/exit';
import {
  assertNever,
  dispatchSourceOrInstruction,
  type DualTarget,
  type EffectInstruction,
  makeInstruction,
} from '@/core/instruction';
import type { Effect } from '@/effect/effect';
import { fail } from '@/stream/source/fail';
import type { Source } from '@/stream/types';

/** build된 (키, 값) 1쌍. */
export type ServiceEntry = readonly [{ readonly id: symbol }, unknown];

/** build 결과 entries를 레지스트리에 폴드한다(clone-on-write, 뒤쪽 entry 승). */
export function foldEntries<R>(
  ctx: ContextRegistry<R>,
  entries: ReadonlyArray<ServiceEntry>
): ContextRegistry<any> {
  return entries.reduce<ContextRegistry<any>>((c, [k, v]) => c.add(k, v), ctx);
}

/** 동기 build → 이 Layer의 출력 entries. env.scope는 program scope이고 env.span은 부모 span이다. */
export type LayerBuild = (
  memo: MemoMap,
  env: Env<never>
) => ReadonlyArray<ServiceEntry>;

/** run-로컬 메모 — Layer 정체성 키로 diamond 의존을 1회 build·공유(전역 금지). */
export class MemoMap {
  readonly #m = new Map<Layer<any, any, any>, ReadonlyArray<ServiceEntry>>();

  getOrBuild(
    layer: Layer<any, any, any>,
    build: () => ReadonlyArray<ServiceEntry>
  ): ReadonlyArray<ServiceEntry> {
    const hit = this.#m.get(layer);
    if (hit) {
      return hit;
    }
    const built = build();
    this.#m.set(layer, built);
    return built;
  }
}

/** 빌더 타입드 Fail의 단락 센티넬 — buildLayer만 잡는다. */
class LayerBuildFailure {
  readonly error: unknown;
  constructor(error: unknown) {
    this.error = error;
  }
}

/** 빌더를 program env에 동기 exec해 값을 뽑는다. Fail이면 센티넬을 던져 바깥 build까지 단락한다. */
function execBuilder<A>(builder: Effect<A, any, any>, env: Env<never>): A {
  const result = builder.exec(env);
  if (result._tag === 'Value') {
    return result.value;
  }
  if (result._tag === 'Fail') {
    throw new LayerBuildFailure(result.error);
  }
  if (result._tag === 'Emit') {
    throw new Error('unexpected emit in layer builder'); // 단일값 빌더에 Emit은 불법
  }
  return assertNever(result);
}

/** build 결과 — 실패는 빌더의 타입드 Fail(typed)과 그 밖의 throw를 가른다. */
export type LayerBuildResult =
  | { readonly _tag: 'Built'; readonly context: ContextRegistry<any> }
  | {
      readonly _tag: 'Failed';
      readonly error: unknown;
      readonly typed: boolean;
    };

/**
 * Layer를 env에 대고 run-로컬 memo로 build해 env.context에 폴드한다. 센티넬 판정은 여기 하나다 —
 * provideTo의 두 갈래와 Runtime.make는 결과를 자기 종료 모양으로만 바꾼다.
 */
export function buildLayer(
  layer: Layer<any, any, any>,
  env: Env<never>
): LayerBuildResult {
  try {
    return {
      _tag: 'Built',
      context: foldEntries(env.context, layer.build(new MemoMap(), env)),
    };
  } catch (e) {
    return e instanceof LayerBuildFailure
      ? { _tag: 'Failed', error: e.error, typed: true }
      : { _tag: 'Failed', error: e, typed: false };
  }
}

/**
 * program 형태별 provideTo 결과 — R에서 LO 소거 + E에 LE union + 잔여 LR.
 * Effect 축은 원시 EffectInstruction으로 내려간다(런타임이 돌려주는 것이 그것이다 —
 * 파사드 복원은 .pipe가 진다).
 */
type ProvideToResult<S, LO, LE, LR> =
  S extends Source<infer A, infer E, infer R>
    ? Source<A, E | LE, Exclude<R, LO> | LR>
    : S extends EffectInstruction<infer A, infer E, infer R, infer EA>
      ? EffectInstruction<A, E | LE, Exclude<R, LO> | LR, EA>
      : never;

export class Layer<in ROut, out E = never, out RIn = never> {
  /** phantom — 채널을 타입에 고정(런타임 표현 없음). ROut은 제공 집합이라 반공변이다. */
  declare readonly _ROut: (provided: ROut) => void;
  declare readonly _E: E;
  declare readonly _RIn: RIn;

  /**
   * 동기 build — run-로컬 memo와 program env(scope·context·부모 span)에 대고 이 Layer의 출력 ServiceEntry[]를
   * 만든다. Layer.provideTo와 Runtime.make만 부르는 내부 프로토콜이고, 실패 해석은 buildLayer 하나가 진다.
   */
  readonly build: LayerBuild;

  private constructor(build: LayerBuild) {
    this.build = build;
  }

  /**
   * 빌더 Effect로 서비스를 만든다. RIn/E는 빌더에서 추론된다. 서비스 수명 정리는 Effect.make(env => …
   * env.scope.addFinalizer(…))로 build scope에 등록해야 program 종료 때 돈다 — gen 본문의 Effect.addFinalizer는
   * build 완료 직후 닫힌다.
   *
   * @example
   * ```ts
   * Layer.effect(Store, Effect.gen(function* () {
   *   const cfg = yield* Effect.context(Config);
   *   return makeStore(cfg);
   * }));
   * ```
   */
  static effect<K extends string, A, E, RIn>(
    out: Context<K, A>,
    builder: Effect<NoInfer<A>, E, RIn>
  ): Layer<Context<K, A>, E, RIn> {
    const self: Layer<Context<K, A>, E, RIn> = new Layer((memo, env) =>
      memo.getOrBuild(self, () => [[out, execBuilder(builder, env)]])
    );
    return self;
  }

  /**
   * Layer를 program(Effect·Stream)에 주입하는 operator. R에서 ROut 소거, E에 Layer E union.
   *
   * @example
   * ```ts
   * program.pipe(Layer.provideTo(AppL));
   * ```
   */
  static provideTo<LO, LE, LR>(layer: Layer<LO, LE, LR>) {
    return <S extends DualTarget>(self: S): ProvideToResult<S, LO, LE, LR> =>
      dispatchSourceOrInstruction(
        self,
        // Stream (Source)
        source => (env, sink) => {
          const built = buildLayer(layer, env);
          if (built._tag === 'Failed') {
            fail(
              built.typed ? built.error : Exit.unknownError(built.error)
            ).run(env, sink);
            return;
          }
          source({ ...env, context: built.context }, sink);
        },
        // Effect (EffectInstruction)
        instruction =>
          makeInstruction(env => {
            const built = buildLayer(layer, env);
            if (built._tag === 'Failed') {
              if (built.typed) {
                return { _tag: 'Fail', error: built.error };
              }
              throw built.error; // 터미널이 UnknownError로 감쌈
            }
            return instruction.exec({ ...env, context: built.context });
          })
      ) as unknown as ProvideToResult<S, LO, LE, LR>;
  }

  /**
   * 상수 값을 서비스로 넣는 설탕(E=never·RIn=never).
   *
   * @example
   * ```ts
   * Layer.succeed(Theme, defaultTheme);
   * ```
   */
  static succeed<K extends string, A>(
    out: Context<K, A>,
    value: NoInfer<A>
  ): Layer<Context<K, A>, never, never> {
    const self: Layer<Context<K, A>, never, never> = new Layer(memo =>
      memo.getOrBuild(self, () => [[out, value]])
    );
    return self;
  }

  /**
   * 출력을 합친다(수평). 키 충돌 시 인자(other) 승.
   *
   * @example
   * ```ts
   * CommandsL.merge(SelectionL);
   * ```
   */
  merge<BO, BE, BR>(
    other: Layer<BO, BE, BR>
  ): Layer<ROut | BO, E | BE, RIn | BR> {
    return new Layer<ROut | BO, E | BE, RIn | BR>((memo, env) => [
      ...this.build(memo, env),
      ...other.build(memo, env),
    ]);
  }

  /**
   * dep 출력을 입력으로 먹이고 숨긴다(수직, Exclude<RIn, DO>).
   *
   * @example
   * ```ts
   * CommandsL.provide(DocStoreL); // DocStore 숨김
   * ```
   */
  provide<DO, DE, DR>(
    dep: Layer<DO, DE, DR>
  ): Layer<ROut, E | DE, Exclude<RIn, DO> | DR> {
    return new Layer<ROut, E | DE, Exclude<RIn, DO> | DR>((memo, env) => {
      const depEntries = dep.build(memo, env);
      return this.build(memo, {
        ...env,
        context: foldEntries(env.context, depEntries),
      });
    });
  }

  /**
   * dep 출력을 입력으로 먹이고 노출한다(수직, 출력에 DO union).
   *
   * @example
   * ```ts
   * CommandsL.provideMerge(DocStoreL); // DocStore 노출
   * ```
   */
  provideMerge<DO, DE, DR>(
    dep: Layer<DO, DE, DR>
  ): Layer<ROut | DO, E | DE, Exclude<RIn, DO> | DR> {
    return new Layer<ROut | DO, E | DE, Exclude<RIn, DO> | DR>((memo, env) => {
      const depEntries = dep.build(memo, env);
      const seeded = foldEntries(env.context, depEntries);
      return [...depEntries, ...this.build(memo, { ...env, context: seeded })];
    });
  }
}
