import {
  dispatchSourceOrInstruction,
  type DualTarget,
  type EffectInstruction,
  type Lowered,
  makeInstruction,
} from '@/core/instruction';
import type { Source } from '@/stream/types';

/** 환경 레지스트리 — 구독을 따라 흐르는 clone-on-write 서비스 맵(내부 표현). */
export class ContextRegistry<in R = never> {
  /** phantom — R은 제공된 서비스 집합이라 반공변이다. 더 많이 제공하는 레지스트리만 적게 요구하는 자리에 들어간다. */
  declare readonly _R: (provided: R) => void;
  private readonly values: ReadonlyMap<symbol, unknown>;

  constructor(values?: ReadonlyMap<symbol, unknown>) {
    this.values = values ?? new Map();
  }

  /**
   * 서비스 조회 — 없으면 ServiceNotProvidedError를 던진다. R로 제약하지 않는 저수준 조회라
   * Stream.make·Effect.make 안에서 직접 부르면 선언한 R과 실제 조회가 맞는지는 저자가 진다.
   */
  get<T>(ctx: Context<any, T>): T {
    if (!this.values.has(ctx.id)) {
      throw new ServiceNotProvidedError(ctx.key);
    }
    return this.values.get(ctx.id) as T;
  }

  /** Reference 조회 — 미제공 시 defaultValue. 절대 throw 안 하고 R도 안 바꾼다(ambient). */
  getReference<T>(ref: Reference<T>): T {
    return this.values.has(ref.id)
      ? (this.values.get(ref.id) as T)
      : ref.defaultValue;
  }

  /**
   * clone-on-write — 새 레지스트리 반환, 원본 불변. .id만 쓰므로 Context·Reference 공용이다. value를 검사하지
   * 않으므로 C(더해지는 Context 타입)는 명시할 때만 R에 실린다 — 문맥에서 추론되면 R 게이트를 세탁한다.
   */
  add<C = never>(
    key: { readonly id: symbol },
    value: unknown
  ): ContextRegistry<R | NoInfer<C>> {
    const next = new Map(this.values);
    next.set(key.id, value);
    return new ContextRegistry<R | C>(next);
  }
}

/** 빈 레지스트리 — 루트 env의 초기 context. */
export const emptyContext: ContextRegistry<never> = new ContextRegistry();

/**
 * self(Stream Source · Effect 파사드 · 원시 EffectInstruction)에서 요구 C를 소거한 타입.
 * Effect 축은 파사드가 아니라 원시 EffectInstruction으로 내려간다 — 런타임이 실제로 돌려주는
 * 것이 그것이라서다(.withSpan·.provide가 없다). 파사드 복원은 .pipe와 메서드가 이미 진다.
 */
type ProvideResult<S, C> =
  S extends Source<infer A, infer E, infer R>
    ? Source<A, E, Exclude<R, C>>
    : S extends EffectInstruction<infer A, infer E, infer R, infer EA>
      ? EffectInstruction<A, E, Exclude<R, C>, EA>
      : never;

/** data-last provide(value)의 반환 — Effect·Stream 양쪽 .pipe operator. */
interface ProvidePipe<C> {
  <S extends DualTarget>(self: S): ProvideResult<S, C>;
}

/**
 * 서비스 식별자 — createContext(key)<T>()로 만든다. R 채널에는 값 타입이 아니라 이 타입 자체가
 * 실리므로 key가 다르면 값 타입이 같아도 서로를 지우지 못한다. key와 T는 불변이다.
 */
export interface Context<in out K extends string, in out T> {
  readonly id: symbol;
  readonly key: K;
  /** phantom — T를 불변으로 고정한다(런타임 표현 없음). */
  readonly _T?: (value: T) => T;
  /** Ctx.provide(value) — Effect·Stream(Source) 양쪽 .pipe operator. 메서드 체인은 effect.provide(Ctx, value)다. */
  provide(value: T): ProvidePipe<Context<K, T>>;
}

/** Context의 서비스 값 타입. */
export type ServiceOf<C> = C extends Context<any, infer T> ? T : never;

/**
 * 기본값을 갖는 ambient Reference. createReference<T>()로 만든다 — 조회는 절대 throw 안 하고
 * 주입·조회 모두 R을 바꾸지 않는다(Context와 달리 Exclude<R,T> 없음 — 채널은 그대로다).
 */
export interface Reference<T> {
  readonly id: symbol;
  /** 미제공 시 getReference가 돌려주는 기본값. */
  readonly defaultValue: T;
  /** Ref.provide(value) — Effect·Stream 양쪽 .pipe operator(채널 불변, 직접 적용 결과는 원시 꼴). */
  provide(value: T): <S extends DualTarget>(self: S) => Lowered<S>;
}

/**
 * ctx/ref+value를 self(Effect의 EffectInstruction 또는 Stream의 Source)에 주입 — 구독/실행 시 childEnv로 thread.
 * Context·Reference 공용 경로(둘 다 .id 키로 write; add가 { id }만 받는다).
 */
const provideInto = <T>(
  key: { readonly id: symbol },
  value: T,
  self: unknown
): unknown =>
  dispatchSourceOrInstruction(
    self,
    source => (env, sink) =>
      source({ ...env, context: env.context.add(key, value) }, sink),
    instruction =>
      makeInstruction(env =>
        instruction.exec({
          ...env,
          context: env.context.add(key, value),
        })
      )
  );

/**
 * Context·Reference가 공유하는 data-last provide 구현. 돌려준 operator는 원시 instruction을 낸다 —
 * Effect 파사드 복원은 .pipe와 effect.provide가 진다(context는 effect 값에 의존하지 않는다, 순환 금지).
 */
function makeProvide<T>(key: { readonly id: symbol }) {
  return (value: T) => (self: unknown) => provideInto(key, value, self);
}

/**
 * 서비스 식별자를 만든다. key가 타입 정체성이라 프로그램 안에서 유일하게 짓는다 — 같은 key·같은 T로
 * 두 번 만들면 타입은 같은 서비스로, 런타임은 다른 서비스로 본다(provide가 통과해도 조회는 실패한다).
 * 넓은 string key는 받지 않는다. 조회는 Effect.context(Ctx), 주입은 Ctx.provide(value)다.
 *
 * @example
 * ```ts
 * const Config = createContext('Config')<{ url: string }>();
 * Stream.fromEffect(Effect.context(Config)).provide(Config, { url: '/x' });
 * // R 자리에는 typeof Config를 쓴다: Effect<string, never, typeof Config>
 * ```
 */
export function createContext<const K extends string>(
  key: string extends K ? never : K
): <T>() => Context<K, T> {
  return <T>(): Context<K, T> => {
    const id = Symbol(key);
    return {
      id,
      key,
      provide: makeProvide<T>({ id }) as Context<K, T>['provide'],
    };
  };
}

/**
 * 기본값을 갖는 ambient Reference<T>를 만든다 — 조회는 Effect.reference(Ref)(미제공 시 defaultValue), 주입은
 * Ref.provide(value)이고 둘 다 R을 안 바꾼다. 순서 미스는 타입으로 안 잡힌다 — provide는 소비자보다 바깥(.pipe에서
 * 더 나중)이어야 하고 안쪽이면 조용히 defaultValue로 떨어진다.
 *
 * @example
 * ```ts
 * const VerboseRef = createReference(false, 'Verbose');
 * effect.pipe(VerboseRef.provide(true)); // R 불변(미주입 조회는 false)
 * ```
 */
export function createReference<T>(
  defaultValue: T,
  description?: string
): Reference<T> {
  const id = Symbol(description);
  return {
    id,
    defaultValue,
    provide: makeProvide<T>({ id }) as Reference<T>['provide'],
  };
}

/** R에 없는 서비스를 조회할 때 던지는 결함. key는 빠진 서비스의 key다. */
export class ServiceNotProvidedError extends Error {
  name = 'ServiceNotProvidedError';
  readonly key: string;

  constructor(key: string) {
    super(`Service not provided: ${key}`);
    this.key = key;
  }
}

/**
 * ServiceNotProvidedError 판별 가드. 결함이라 fx 경계를 지나면 UnknownError의 defect로 오고(subscribe·Effect.run·
 * Runtime.run·catchAll handler), 외래 터미널은 풀린 값을 넘기며 Runtime.get은 날것을 던진다. 태그가 없어
 * catchTag로는 잡지 못한다.
 *
 * @example
 * ```ts
 * stream.subscribe({
 *   terminate: exit => {
 *     if (Exit.isFailure(exit) && Exit.isUnknownError(exit.error) && isServiceNotProvidedError(exit.error.defect)) {
 *       console.warn(exit.error.defect.key);
 *     }
 *   },
 * });
 * ```
 */
export function isServiceNotProvidedError(
  value: unknown
): value is ServiceNotProvidedError {
  return value instanceof ServiceNotProvidedError;
}
