import {
  type Context,
  type ContextRegistry,
  emptyContext,
  type Reference,
  type ServiceOf,
} from '@/core/context';
import { Exit, type UnknownError } from '@/core/exit';
import type { EffectInstruction } from '@/core/instruction';
import { makeScope, type Scope } from '@/core/scope';
import { execToExit } from '@/effect/effect';
import {
  buildLayer,
  foldEntries,
  type Layer,
  type ServiceEntry,
} from '@/layer/layer';

/**
 * ambient Reference 1개의 타입-안전 시딩 엔트리 — Runtime.seed(ref, value)로만 만든다
 * (값이 ref의 T에 시딩 지점에서 묶인다).
 */
export interface ReferenceSeed {
  /** build 전 base context에 폴드되는 (키, 값) 쌍. */
  readonly entry: ServiceEntry;
}

export interface RuntimeOptions {
  /**
   * build와 모든 run이 공유할 ambient Reference(Time·Tracer 등) 시딩 — Runtime.seed로
   * 만든 엔트리 목록. Layer build 이전에 적용되므로 빌더의 getReference에도 보인다.
   */
  readonly references?: ReadonlyArray<ReferenceSeed>;
}

export class Runtime<in R> {
  /** phantom — 제공 서비스 집합을 타입에 고정(런타임 표현 없음). 제공 집합이라 반공변이다. */
  declare readonly _R: (provided: R) => void;

  readonly #scope: Scope;
  readonly #context: ContextRegistry<any>;
  #disposed = false;

  private constructor(scope: Scope, context: ContextRegistry<any>) {
    this.#scope = scope;
    this.#context = context;
  }

  /**
   * RuntimeOptions.references용 타입-안전 시딩 엔트리 생성자 — 값 타입이 ref의 T에 묶인다.
   *
   * @example
   * ```ts
   * const ClockRef = createReference<() => number>(Date.now, 'Clock');
   * Runtime.make(appLayer, { references: [Runtime.seed(ClockRef, () => 0)] });
   * ```
   */
  static seed<T>(ref: Reference<T>, value: T): ReferenceSeed {
    return { entry: [ref, value] };
  }

  /**
   * Layer를 동기 build해 Runtime을 만든다. E=never·RIn=never만 받고, 빌더의 throw는 이미 등록된 finalizer를 LIFO로
   * 푼 뒤 defect로 전파된다. 서비스 수명 정리는 Effect.make(env => … env.scope.addFinalizer(…))로 build scope에
   * 등록해야 dispose() 때 돈다 — gen 본문의 Effect.addFinalizer는 build 완료 직후 닫힌다.
   *
   * @example
   * ```ts
   * const ClockRef = createReference<() => number>(Date.now, 'Clock');
   * const runtime = Runtime.make(appLayer, {
   *   references: [Runtime.seed(ClockRef, () => 0)],
   * });
   * ```
   */
  static make<ROut>(
    layer: Layer<ROut, never, never>,
    options: RuntimeOptions = {}
  ): Runtime<ROut> {
    const scope = makeScope();
    const base = foldEntries(
      emptyContext,
      (options.references ?? []).map(s => s.entry)
    );
    const built = buildLayer(layer, { context: base, scope, span: undefined });
    if (built._tag === 'Failed') {
      // 부분 build된 서비스 finalizer를 실패 Exit으로 LIFO 해제하고(Effect.run 동형) 원본 오류를 결함으로 전파한다.
      scope.close(Exit.fail(Exit.unknownError(built.error)));
      throw built.error;
    }
    return new Runtime<ROut>(scope, built.context);
  }

  /** dispose 이후 여부 — true면 run이 throw한다. */
  get disposed(): boolean {
    return this.#disposed;
  }

  /**
   * build된 서비스를 직접 꺼낸다(파사드 위임용). 미제공 키는 ServiceNotProvidedError throw.
   *
   * @example
   * ```ts
   * const db = runtime.get(Db);
   * ```
   */
  get<C extends R & Context<any, any>>(ctx: C): ServiceOf<C> {
    return this.#context.get(ctx) as ServiceOf<C>;
  }

  /**
   * build된 컨텍스트에 대고 Effect를 동기 실행하고 Exit 반환(Effect.run 동형).
   * run마다 자식 scope를 만들어 run 종료 시 닫는다 — 커맨드 내부 addFinalizer는 run 수명,
   * 서비스 finalizer는 Runtime 수명. dispose 이후 호출은 throw.
   *
   * @example
   * ```ts
   * const exit = runtime.run(Effect.succeed(1));
   * ```
   */
  run<A, E, R2 extends R>(
    effect: EffectInstruction<A, E, R2, never>
  ): Exit<A, E | UnknownError> {
    if (this.#disposed) {
      throw new Error('Runtime already disposed: it cannot run after dispose.');
    }
    return execToExit(
      effect,
      { context: this.#context, scope: this.#scope.fork(), span: undefined },
      'Runtime.run'
    );
  }

  /**
   * Runtime scope를 닫아 서비스 finalizer를 LIFO 실행한다. 멱등 — 두 번째부터는 no-op.
   *
   * @example
   * ```ts
   * runtime.dispose();
   * ```
   */
  dispose(): void {
    if (this.#disposed) {
      return;
    }
    this.#disposed = true;
    this.#scope.close(Exit.success);
  }
}
