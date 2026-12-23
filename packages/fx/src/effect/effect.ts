import type { Context, Reference } from '@/core/context';
import { type Env, makeRootEnv } from '@/core/env';
import { Exit, type UnknownError } from '@/core/exit';
import {
  assertNever,
  type EffectInstruction,
  type ErrorOf,
  type InstructionOperator,
  type RequirementOf,
  SingleShotGen,
  type StepResult,
  type SuccessOf,
} from '@/core/instruction';
import { reportUnhandledError } from '@/core/report';
import { makeLazyChildScope, type Scope } from '@/core/scope';
import { noOpSpan, type Span, type SpanOptions } from '@/core/tracer';
import { closeGenIterator } from '@/stream/_drive';
import { withSpan } from '@/stream/operators/withSpan';

export class Effect<A, E, R> implements EffectInstruction<A, E, R, never> {
  /** phantom — 채널을 타입에 고정한다(런타임 표현 없음). R은 공변이고 실행 게이트는 run의 R=never 매개변수가 진다. */
  declare readonly _A: A;
  declare readonly _E: E;
  declare readonly _R: R;

  /**
   * 동기 실행 — env(리소스·DI·관찰성)에 대고 1스텝 실행. 터미널(run)·브리지(fromEffect)가 위임한다.
   * R을 소거한 저수준 표면이라 R 게이트가 없다 — env가 R을 제공하는지는 호출부가 지고, 게이트는
   * Effect.run이 진다. 요구가 있는 효과를 루트 env로 exec하면 컴파일되고 ServiceNotProvidedError를 던진다.
   *
   * @example
   * ```ts
   * const inner = Effect.succeed(1);
   * Effect.make(env => inner.exec(env)); // 받은 env를 그대로 넘긴다
   * ```
   */
  readonly exec: (env: Env<never>) => StepResult<A>;

  private constructor(exec: (env: Env<never>) => StepResult<A>) {
    this.exec = exec;
  }

  /**
   * exec를 Effect 파사드로 감싸는 저수준 생성자다 — 클래스 생성자는 닫혀 있어 밖에서는 이것과 정적 생성자로만 짓는다.
   * gen과 pipe·provide·withSpan의 재포장이 이것을 거치고, 값 하나짜리 leaf(succeed·fail·context 등)는
   * 클로저 없는 프로토타입 팩토리(makeEffectLeaf)로 만든다.
   *
   * @example
   * ```ts
   * Effect.make(env => ({ _tag: 'Value', value: 1 }));
   * ```
   */
  static make<A, E, R>(exec: (env: Env<R>) => StepResult<A>): Effect<A, E, R> {
    // exec는 R을 제공하는 env에서만 불린다(R 게이트) — 인스턴스 필드는 호출부를 묻지 않는 소거형이다.
    return new Effect(exec as (env: Env<never>) => StepResult<A>);
  }

  /**
   * 현재 실행 scope에 finalizer를 등록한다 — 획득과 해제 등록을 분리한다. 범위 종료 시 LIFO로 해제된다.
   *
   * @example
   * ```ts
   * Effect.gen(function* () {
   *   const conn = openConnection();
   *   yield* Effect.addFinalizer(() => conn.close());
   *   return conn.run();
   * });
   * ```
   */
  static addFinalizer(
    finalizer: (exit: Exit<unknown, unknown>) => void
  ): Effect<void, never, never> {
    return makeFinalizer(finalizer) as Effect<void, never, never>;
  }

  /**
   * DI 조회 — R에 ctx(Context 타입)를 싣는다. 미provide면 throw → 터미널이 UnknownError로 감싼다.
   *
   * @example
   * ```ts
   * Effect.gen(function* () {
   *   const db = yield* Effect.context(Db);
   *   return db.query('select 1');
   * });
   * ```
   */
  static context<K extends string, T>(
    ctx: Context<K, T>
  ): Effect<T, never, Context<K, T>> {
    return makeContextGet(ctx) as Effect<T, never, Context<K, T>>;
  }

  /**
   * ambient Reference 조회 — 제공되지 않았으면 defaultValue다. 던지지 않고 R을 늘리지 않는다(Effect.context와 다른 점).
   *
   * @example
   * ```ts
   * Effect.gen(function* () {
   *   const verbose = yield* Effect.reference(Verbose);
   *   return verbose ? 'loud' : 'quiet';
   * });
   * ```
   */
  static reference<T>(ref: Reference<T>): Effect<T, never, never> {
    return makeReferenceGet(ref) as Effect<T, never, never>;
  }

  /**
   * 타입드 실패(short-circuit) — E 채널에 적재.
   *
   * @example
   * ```ts
   * Effect.fail({ _tag: 'NotFound' });
   * ```
   */
  static fail<E>(error: E): Effect<never, E, never> {
    return makeFail(error) as Effect<never, E, never>;
  }

  /**
   * 단일값 빌더 — Effect.gen 스타일 코루틴. yield* op로 시퀀싱하고 return이 결과값이며, 예상 못한 throw는 터미널
   * 경계가 감싼다. 조기 종료(Fail·throw)에도 본문 finally 안의 yield*는 완주하되 정해진 답을 바꾸지 않고, 정리 중
   * throw와 타입드 Fail은 훅으로 보고된다.
   *
   * @example
   * ```ts
   * Effect.gen(function* () {
   *   const x = yield* Effect.succeed(1);
   *   return x + 1;
   * });
   * ```
   */
  static gen<Y extends EffectInstruction<any, any, any, never>, A>(
    genFn: () => Generator<Y, A, any>
  ): Effect<A, ErrorOf<Y>, RequirementOf<Y>> {
    return Effect.make<A, ErrorOf<Y>, RequirementOf<Y>>(env => {
      // 이 gen 본문의 (lazy) child scope. addFinalizer 최초 호출 시에만 실체화(비용 0).
      const childScope = makeLazyChildScope(env.scope);
      const childEnv = { ...env, scope: childScope };
      const iterator = genFn();
      let input: any = undefined;
      while (true) {
        let result: StepResult<any>;
        try {
          // 본문 재개(iterator.next)도 정리 경계 안이다 — 비-yield 코드의 throw도 본문 종료다.
          const step = iterator.next(input);
          if (step.done) {
            // done = 성공값 → child scope를 Success로 닫는다(finalizer LIFO 해제).
            childScope.close(Exit.succeed(step.value));
            return { _tag: 'Value', value: step.value };
          }
          result = step.value.exec(childEnv);
          if (result._tag === 'Emit') {
            // 스트림 전용 방출 — Effect는 sync-leaf다. 정리·전파는 아래 catch가 그대로 진다.
            throw new Error('Stream.emit() is not allowed in Effect.gen');
          }
        } catch (error) {
          // throw → body scope를 Failure(unknown)로 닫고 finally를 완주한 뒤 전파한다.
          finishGenEarly(
            childScope,
            iterator,
            childEnv,
            Exit.fail(Exit.unknownError(error))
          );
          throw error;
        }
        if (result._tag === 'Fail') {
          finishGenEarly(
            childScope,
            iterator,
            childEnv,
            Exit.fail(result.error)
          );
          return result;
        }
        if (result._tag === 'Value') {
          input = result.value;
          continue;
        }
        assertNever(result); // 태그가 늘면 여기가 컴파일 에러로 붉는다
      }
    });
  }

  /**
   * 발화점(터미널 경계) — root env+scope로 Effect를 동기 실행하고 Exit<A, E | UnknownError> 반환.
   * 예상 못한 throw는 여기서 Failure(UnknownError)로 잡고, 완료 후 root scope를 닫아 finalizer를 LIFO 실행한다.
   *
   * @example
   * ```ts
   * const exit = Effect.run(Effect.succeed(1));
   * ```
   */
  static run<A, E>(
    effect: EffectInstruction<A, E, never, never>
  ): Exit<A, E | UnknownError> {
    return execToExit(effect, makeRootEnv(), 'Effect.run');
  }

  /**
   * 즉시 성공값.
   *
   * @example
   * ```ts
   * Effect.succeed(42);
   * ```
   */
  static succeed<A>(value: A): Effect<A, never, never> {
    return makeSucceed(value) as Effect<A, never, never>;
  }

  /**
   * 공용 operator withSpan(채널 불변) — Stream.withSpan과 같은 함수 참조다.
   * 직접 적용 결과는 원시 EffectInstruction이다.
   *
   * @example
   * ```ts
   * effect.pipe(Effect.withSpan('span'));
   * ```
   */
  static withSpan = withSpan;

  /**
   * 타입드 실패를 값으로 거둔다 — 성공은 Exit.succeed(값), Effect.fail은 Exit.fail(오류)로 담아 E를 never로 비운다.
   * 결함(throw)은 거두지 않고 그대로 던진다. 오류 하나의 행방은 하나라서, 결함은 터미널이 UnknownError로 접는다.
   *
   * @example
   * ```ts
   * Effect.gen(function* () {
   *   const exit = yield* Effect.exit(loadUser(id));
   *   return Exit.isFailure(exit) ? fallback(exit.error) : exit.value;
   * });
   * ```
   */
  static exit<Y extends EffectInstruction<any, any, any, never>>(
    effect: Y
  ): Effect<Exit<SuccessOf<Y>, ErrorOf<Y>>, never, RequirementOf<Y>> {
    return makeExit(effect) as Effect<
      Exit<SuccessOf<Y>, ErrorOf<Y>>,
      never,
      RequirementOf<Y>
    >;
  }

  /**
   * 현재 실행 중인 span 조회 — withSpan 안이면 그 span(중첩이면 가장 안쪽), 밖이면 noOpSpan.
   * 실행 후 결과를 속성으로 남기려는 본문이 쓴다. undefined를 주지 않으므로 소비자는 ?. 없이 부르고,
   * 관측을 건너뛸지는 span === noOpSpan 항등 비교로 묻는다. withSpan은 noOpSpan 부모를 뿌리로 읽는다.
   *
   * @example
   * ```ts
   * Effect.gen(function* () {
   *   const span = yield* Effect.currentSpan;
   *   span.setAttribute('rejected', 'unsupported-shape');
   *   return false;
   * }).withSpan('intent.paste');
   * ```
   */
  static readonly currentSpan: Effect<Span, never, never> = new Effect<
    Span,
    never,
    never
  >(env => ({
    _tag: 'Value',
    value: env.span ?? noOpSpan,
  }));

  /** yield* 진입점 — 공유 SingleShotGen(자기를 1회 yield하고 주입값을 yield* 결과로 돌려준다). */
  [Symbol.iterator](): Iterator<EffectInstruction<A, E, R, never>, A, any> {
    return new SingleShotGen<EffectInstruction<A, E, R, never>, A>(this);
  }

  /**
   * 메서드에 없는 공용 operator(Effect.withSpan/Ctx.provide 등)를 순서대로 적용하는 탈출구.
   * operator는 원시 EffectInstruction → EffectInstruction(Stream.pipe가 Operator(Source→Source)를
   * 받는 것과 동형). facade 메서드 클로저(e => e.withSpan(...))는 타입에서 거부된다.
   *
   * @example
   * ```ts
   * Effect.gen(function* () { return 1; }).pipe(TracerRef.provide(tracer));
   * ```
   */
  pipe(): Effect<A, E, R>;
  pipe<A1, E1, R1>(
    op1: InstructionOperator<A, E, R, A1, E1, R1>
  ): Effect<A1, E1, R1>;
  pipe<A1, E1, R1, A2, E2, R2>(
    op1: InstructionOperator<A, E, R, A1, E1, R1>,
    op2: InstructionOperator<A1, E1, R1, A2, E2, R2>
  ): Effect<A2, E2, R2>;
  pipe<A1, E1, R1, A2, E2, R2, A3, E3, R3>(
    op1: InstructionOperator<A, E, R, A1, E1, R1>,
    op2: InstructionOperator<A1, E1, R1, A2, E2, R2>,
    op3: InstructionOperator<A2, E2, R2, A3, E3, R3>
  ): Effect<A3, E3, R3>;
  pipe<A1, E1, R1, A2, E2, R2, A3, E3, R3, A4, E4, R4>(
    op1: InstructionOperator<A, E, R, A1, E1, R1>,
    op2: InstructionOperator<A1, E1, R1, A2, E2, R2>,
    op3: InstructionOperator<A2, E2, R2, A3, E3, R3>,
    op4: InstructionOperator<A3, E3, R3, A4, E4, R4>
  ): Effect<A4, E4, R4>;
  pipe<A1, E1, R1, A2, E2, R2, A3, E3, R3, A4, E4, R4, A5, E5, R5>(
    op1: InstructionOperator<A, E, R, A1, E1, R1>,
    op2: InstructionOperator<A1, E1, R1, A2, E2, R2>,
    op3: InstructionOperator<A2, E2, R2, A3, E3, R3>,
    op4: InstructionOperator<A3, E3, R3, A4, E4, R4>,
    op5: InstructionOperator<A4, E4, R4, A5, E5, R5>
  ): Effect<A5, E5, R5>;
  pipe<A1, E1, R1, A2, E2, R2, A3, E3, R3, A4, E4, R4, A5, E5, R5, A6, E6, R6>(
    op1: InstructionOperator<A, E, R, A1, E1, R1>,
    op2: InstructionOperator<A1, E1, R1, A2, E2, R2>,
    op3: InstructionOperator<A2, E2, R2, A3, E3, R3>,
    op4: InstructionOperator<A3, E3, R3, A4, E4, R4>,
    op5: InstructionOperator<A4, E4, R4, A5, E5, R5>,
    op6: InstructionOperator<A5, E5, R5, A6, E6, R6>
  ): Effect<A6, E6, R6>;
  // prettier-ignore
  pipe<A1, E1, R1, A2, E2, R2, A3, E3, R3, A4, E4, R4, A5, E5, R5, A6, E6, R6, A7, E7, R7>(
    op1: InstructionOperator<A, E, R, A1, E1, R1>,
    op2: InstructionOperator<A1, E1, R1, A2, E2, R2>,
    op3: InstructionOperator<A2, E2, R2, A3, E3, R3>,
    op4: InstructionOperator<A3, E3, R3, A4, E4, R4>,
    op5: InstructionOperator<A4, E4, R4, A5, E5, R5>,
    op6: InstructionOperator<A5, E5, R5, A6, E6, R6>,
    op7: InstructionOperator<A6, E6, R6, A7, E7, R7>
  ): Effect<A7, E7, R7>;
  // prettier-ignore
  pipe<A1, E1, R1, A2, E2, R2, A3, E3, R3, A4, E4, R4, A5, E5, R5, A6, E6, R6, A7, E7, R7, A8, E8, R8>(
    op1: InstructionOperator<A, E, R, A1, E1, R1>,
    op2: InstructionOperator<A1, E1, R1, A2, E2, R2>,
    op3: InstructionOperator<A2, E2, R2, A3, E3, R3>,
    op4: InstructionOperator<A3, E3, R3, A4, E4, R4>,
    op5: InstructionOperator<A4, E4, R4, A5, E5, R5>,
    op6: InstructionOperator<A5, E5, R5, A6, E6, R6>,
    op7: InstructionOperator<A6, E6, R6, A7, E7, R7>,
    op8: InstructionOperator<A7, E7, R7, A8, E8, R8>
  ): Effect<A8, E8, R8>;
  pipe(...operators: Array<(self: any) => any>): Effect<any, any, any> {
    return toEffect(
      operators.reduce<EffectInstruction<any, any, any, never>>(
        (instruction, fn) => fn(instruction),
        this
      )
    );
  }

  /**
   * R의 서비스 ctx를 value로 해소한다(R에서 ctx의 Context 타입을 Exclude).
   *
   * @example
   * ```ts
   * Effect.context(Config).provide(Config, { name: 'a' });
   * ```
   */
  provide<K extends string, T>(
    ctx: Context<K, T>,
    value: NoInfer<T>
  ): Effect<A, E, Exclude<R, Context<K, T>>> {
    return toEffect(ctx.provide(value)(this));
  }

  /**
   * 실행을 span으로 감싼다 — span은 TracerRef의 Tracer가 만든다(타입에 투명 — A/E/R 불변).
   *
   * @example
   * ```ts
   * Effect.succeed(1).withSpan('leaf');
   * ```
   */
  withSpan(name: string, options?: SpanOptions): Effect<A, E, R> {
    return toEffect(withSpan(name, options)(this));
  }
}

/**
 * 터미널 경계 공용 실행 — env에 대고 동기 exec하고 결과를 Exit로 정산한 뒤 env.scope를 닫는다. Effect.run과
 * Runtime.run이 이걸 공유해 두 터미널의 의미론이 갈라지지 않는다. site는 도달 불가한 Emit 방어 메시지에 실리는
 * 호출부 이름이다.
 */
export function execToExit<A, E>(
  effect: EffectInstruction<A, E, any, never>,
  env: Env<never>,
  site: string
): Exit<A, E | UnknownError> {
  let exit: Exit<A, E | UnknownError>;
  try {
    const result = effect.exec(env);
    if (result._tag === 'Value') {
      exit = Exit.succeed(result.value);
    } else if (result._tag === 'Fail') {
      exit = Exit.fail(result.error as E);
    } else if (result._tag === 'Emit') {
      // 동기 단일값 Effect에서 Emit은 나올 수 없다 — 경계 방어.
      exit = Exit.fail(
        Exit.unknownError(new Error(`unexpected emit in ${site}`))
      );
    } else {
      assertNever(result); // 태그가 늘면 여기가 컴파일 에러로 붉는다
    }
  } catch (error) {
    exit = Exit.fail(Exit.unknownError(error)); // 경계: 전파된 throw → UnknownError
  }
  env.scope.close(exit);
  return exit;
}

/**
 * 일찍 끝난 Effect.gen 본문을 정리한다 — body scope를 먼저 닫고 본문 finally를 완주한다. 정리 실패는 이미
 * 정해진 답을 못 바꾸므로 보고한다. childScope.close와 closeGenIterator는 던지지 않아 호출부의 되던짐 순서는 그대로다.
 */
function finishGenEarly<R>(
  childScope: Scope,
  iterator: Iterator<any, any, any>,
  childEnv: Env<R>,
  exit: Exit<unknown, unknown>
): void {
  childScope.close(exit);
  const failure = closeGenIterator(iterator, childEnv);
  if (failure !== undefined) {
    reportUnhandledError(failure.error);
  }
}

/**
 * operator 결과(원시 EffectInstruction)를 다시 Effect 파사드로 감싼다 — pipe/provide/withSpan 공용.
 * 결과의 exec는 프로토타입 메서드(this.i0를 읽는다)일 수 있어 분리 참조하면 this가 끊긴다.
 * 그래서 수신자에 묶어 위임하는 얇은 래퍼로 감싼다(cold 합성 경로 — 값당 아님).
 */
function toEffect(
  reduced: EffectInstruction<any, any, any, never>
): Effect<any, any, any> {
  return Effect.make(env => reduced.exec(env));
}

/**
 * 클로저-프리 Effect leaf 팩토리 — op별 exec를 프로토타입에 1회 정의하고 인스턴스는 Object.create와 슬롯 i0만
 * 채워 인스턴스당 할당이 하나다. 프로토타입 체인이 Effect.prototype을 포함하므로 파사드(withSpan/provide/pipe)를
 * 그대로 상속한다.
 */
function makeEffectLeaf(
  exec: (this: { i0: unknown }, env: Env<never>) => StepResult<unknown>
): (i0: unknown) => unknown {
  const proto = Object.assign(Object.create(Effect.prototype), { exec });
  return (i0: unknown): unknown => {
    const instruction = Object.create(proto) as { i0: unknown };
    instruction.i0 = i0;
    // 반환은 unknown — 호출부(각 static 생성자)가 정확한 Effect<A,E,R>로 단언한다.
    return instruction;
  };
}

/** 즉시 성공값 — 슬롯 i0가 값. */
const makeSucceed = makeEffectLeaf(function () {
  return { _tag: 'Value', value: this.i0 };
});

/** 타입드 실패 — 슬롯 i0가 에러. */
const makeFail = makeEffectLeaf(function () {
  return { _tag: 'Fail', error: this.i0 };
});

/** DI 조회 — 슬롯 i0가 Context(미제공 시 env.context.get이 throw → 터미널이 UnknownError로 감쌈). */
const makeContextGet = makeEffectLeaf(function (env) {
  return {
    _tag: 'Value',
    value: env.context.get(this.i0 as Context<any, unknown>),
  };
});

/** Reference 조회 — 슬롯 i0가 Reference. 미제공이면 defaultValue(throw 없음). */
const makeReferenceGet = makeEffectLeaf(function (env) {
  return {
    _tag: 'Value',
    value: env.context.getReference(this.i0 as Reference<unknown>),
  };
});

/** 타입드 실패 거두기 — 슬롯 i0가 감쌀 instruction. Fail만 Exit.fail로 담고 throw·Emit은 그대로 둔다. */
const makeExit = makeEffectLeaf(function (env) {
  const step = (
    this.i0 as EffectInstruction<unknown, unknown, unknown, never>
  ).exec(env);
  if (step._tag === 'Value') {
    return { _tag: 'Value', value: Exit.succeed(step.value) };
  }
  if (step._tag === 'Fail') {
    return { _tag: 'Value', value: Exit.fail(step.error) };
  }
  return step; // Emit — Effect.gen이 결함으로 던진다
});

/** finalizer 등록 — 슬롯 i0가 finalizer. 현재 scope에 실어 범위 종료 시 LIFO 해제. */
const makeFinalizer = makeEffectLeaf(function (env) {
  env.scope.addFinalizer(this.i0 as (exit: Exit<unknown, unknown>) => void);
  return { _tag: 'Value', value: undefined };
});
