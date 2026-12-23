import type { Env } from '@/core/env';
import type { Source } from '@/stream/types';

/** instruction 1회 실행 결과. 인터프리터가 이걸로 generator를 재개/단락/방출/정지한다. */
export type StepResult<A> =
  | { readonly _tag: 'Value'; readonly value: A } // gen 재개
  | { readonly _tag: 'Fail'; readonly error: unknown } // 타입드 실패 short-circuit
  | { readonly _tag: 'Emit'; readonly value: unknown }; // stream: 하류 방출 후 void로 재개

/**
 * 유니온 소진 증명 — 인터프리터가 마지막 태그까지 좁히고 남은 자리에 둔다. 태그가 늘면
 * 그 자리가 컴파일 에러로 붉는다(도달 불가 갈래라 런타임 비용 0 — 폴드 객체를 만들지 마라).
 */
export function assertNever(_value: never): never {
  throw new Error('unreachable: a union tag was left unhandled');
}

export interface EffectInstruction<A, E, R, EA = never> {
  readonly _A?: A;
  readonly _E?: E;
  readonly _R?: R;
  readonly _EA?: EA;
  /** 동기 실행 — 어떤 env든 받는 소거형이다(R 게이트는 터미널이 진다). */
  readonly exec: (env: Env<never>) => StepResult<A>;
  /** SingleShotGen — 자기를 1회 yield하고 주입값을 yield* 결과로 돌려준다(Effect.gen 트릭). */
  [Symbol.iterator](): Iterator<EffectInstruction<A, E, R, EA>, A, any>;
  /**
   * operator 합성 탈출구(withSpan/provide 등). Stream.pipe(Source→Source)와 동형으로
   * EffectInstruction → EffectInstruction만 받는다(EA 보존). class Effect는 반환을 Effect로 강화.
   */
  pipe(): EffectInstruction<A, E, R, EA>;
  pipe<A1, E1, R1>(
    op1: InstructionOperator<A, E, R, A1, E1, R1, EA>
  ): EffectInstruction<A1, E1, R1, EA>;
  pipe<A1, E1, R1, A2, E2, R2>(
    op1: InstructionOperator<A, E, R, A1, E1, R1, EA>,
    op2: InstructionOperator<A1, E1, R1, A2, E2, R2, EA>
  ): EffectInstruction<A2, E2, R2, EA>;
  pipe<A1, E1, R1, A2, E2, R2, A3, E3, R3>(
    op1: InstructionOperator<A, E, R, A1, E1, R1, EA>,
    op2: InstructionOperator<A1, E1, R1, A2, E2, R2, EA>,
    op3: InstructionOperator<A2, E2, R2, A3, E3, R3, EA>
  ): EffectInstruction<A3, E3, R3, EA>;
  pipe<A1, E1, R1, A2, E2, R2, A3, E3, R3, A4, E4, R4>(
    op1: InstructionOperator<A, E, R, A1, E1, R1, EA>,
    op2: InstructionOperator<A1, E1, R1, A2, E2, R2, EA>,
    op3: InstructionOperator<A2, E2, R2, A3, E3, R3, EA>,
    op4: InstructionOperator<A3, E3, R3, A4, E4, R4, EA>
  ): EffectInstruction<A4, E4, R4, EA>;
  pipe<A1, E1, R1, A2, E2, R2, A3, E3, R3, A4, E4, R4, A5, E5, R5>(
    op1: InstructionOperator<A, E, R, A1, E1, R1, EA>,
    op2: InstructionOperator<A1, E1, R1, A2, E2, R2, EA>,
    op3: InstructionOperator<A2, E2, R2, A3, E3, R3, EA>,
    op4: InstructionOperator<A3, E3, R3, A4, E4, R4, EA>,
    op5: InstructionOperator<A4, E4, R4, A5, E5, R5, EA>
  ): EffectInstruction<A5, E5, R5, EA>;
  pipe<A1, E1, R1, A2, E2, R2, A3, E3, R3, A4, E4, R4, A5, E5, R5, A6, E6, R6>(
    op1: InstructionOperator<A, E, R, A1, E1, R1, EA>,
    op2: InstructionOperator<A1, E1, R1, A2, E2, R2, EA>,
    op3: InstructionOperator<A2, E2, R2, A3, E3, R3, EA>,
    op4: InstructionOperator<A3, E3, R3, A4, E4, R4, EA>,
    op5: InstructionOperator<A4, E4, R4, A5, E5, R5, EA>,
    op6: InstructionOperator<A5, E5, R5, A6, E6, R6, EA>
  ): EffectInstruction<A6, E6, R6, EA>;
  // prettier-ignore
  pipe<A1, E1, R1, A2, E2, R2, A3, E3, R3, A4, E4, R4, A5, E5, R5, A6, E6, R6, A7, E7, R7>(
    op1: InstructionOperator<A, E, R, A1, E1, R1, EA>,
    op2: InstructionOperator<A1, E1, R1, A2, E2, R2, EA>,
    op3: InstructionOperator<A2, E2, R2, A3, E3, R3, EA>,
    op4: InstructionOperator<A3, E3, R3, A4, E4, R4, EA>,
    op5: InstructionOperator<A4, E4, R4, A5, E5, R5, EA>,
    op6: InstructionOperator<A5, E5, R5, A6, E6, R6, EA>,
    op7: InstructionOperator<A6, E6, R6, A7, E7, R7, EA>
  ): EffectInstruction<A7, E7, R7, EA>;
  // prettier-ignore
  pipe<A1, E1, R1, A2, E2, R2, A3, E3, R3, A4, E4, R4, A5, E5, R5, A6, E6, R6, A7, E7, R7, A8, E8, R8>(
    op1: InstructionOperator<A, E, R, A1, E1, R1, EA>,
    op2: InstructionOperator<A1, E1, R1, A2, E2, R2, EA>,
    op3: InstructionOperator<A2, E2, R2, A3, E3, R3, EA>,
    op4: InstructionOperator<A3, E3, R3, A4, E4, R4, EA>,
    op5: InstructionOperator<A4, E4, R4, A5, E5, R5, EA>,
    op6: InstructionOperator<A5, E5, R5, A6, E6, R6, EA>,
    op7: InstructionOperator<A6, E6, R6, A7, E7, R7, EA>,
    op8: InstructionOperator<A7, E7, R7, A8, E8, R8, EA>
  ): EffectInstruction<A8, E8, R8, EA>;
}

/**
 * EffectInstruction operator — data-last EffectInstruction → EffectInstruction 변환.
 * Stream의 Operator<A,E,R,B,E2,R2>와 동형이며, 방출 채널 EA만 추가로 통과시킨다(보존).
 */
export type InstructionOperator<A, E, R, B, E2, R2, EA = never> = (
  self: EffectInstruction<A, E, R, EA>
) => EffectInstruction<B, E2, R2, EA>;

// yield union(Y)에서 채널 추출 ([Y] 튜플 래핑 = 분배 방지)
export type SuccessOf<Y> = [Y] extends [
  EffectInstruction<infer A, any, any, any>,
]
  ? A
  : never;
export type ErrorOf<Y> = [Y] extends [EffectInstruction<any, infer E, any, any>]
  ? E
  : never;
export type RequirementOf<Y> = [Y] extends [
  EffectInstruction<any, any, infer R, any>,
]
  ? R
  : never;
export type EmitOf<Y> = [Y] extends [EffectInstruction<any, any, any, infer EA>]
  ? EA
  : never;

/**
 * SingleShotGen — 인스트럭션을 1회 yield하고 주입값을 yield* 결과로 돌려주는 공유 이터레이터(Effect.gen 트릭).
 * [Symbol.iterator]가 매 호출마다 3개(next/return/throw) 클로저를 새로 만드는 대신, next가
 * 자기 #done만 읽는 프로토타입 메서드로 승격해 인스턴스당 객체 1개로 줄인다(effect의 SingleShotGen 동형).
 */
export class SingleShotGen<T, A> implements Iterator<T, A, any> {
  #done = false;
  readonly #value: T;

  constructor(value: T) {
    this.#value = value;
  }

  next(input?: any): IteratorResult<T, A> {
    if (this.#done) return { done: true, value: input as A };
    this.#done = true;
    return { done: false, value: this.#value };
  }

  return(value?: A): IteratorResult<T, A> {
    this.#done = true;
    return { done: true, value: value as A };
  }

  throw(error?: unknown): IteratorResult<T, A> {
    this.#done = true;
    throw error;
  }
}

/**
 * 모든 raw EffectInstruction leaf의 공유 프로토타입 — pipe/[Symbol.iterator]를 인스턴스가 아니라
 * 여기서 1회 정의한다(프로토타입 상속). 인스턴스는 데이터 슬롯(exec/i0 등)만 채우므로 클로저 할당이
 * makeInstruction당 3개(exec+pipe+iterator)에서 1개(exec)로, 데이터 primitive는 0개로 준다.
 */
export const InstructionProto: Pick<
  EffectInstruction<unknown, unknown, unknown, unknown>,
  'pipe' | typeof Symbol.iterator
> = {
  pipe(...ops: Array<(value: any) => any>): any {
    return ops.reduce<any>((acc, fn) => fn(acc), this);
  },
  [Symbol.iterator]() {
    return new SingleShotGen<
      EffectInstruction<unknown, unknown, unknown, unknown>,
      unknown
    >(this as EffectInstruction<unknown, unknown, unknown, unknown>);
  },
};

/**
 * 순환 차단용 leaf 팩토리 — exec만 받아 EffectInstruction을 만든다(공용 operator·layer.provideTo 전용).
 * exec는 인스턴스 소유 필드(동적 클로저), pipe/[Symbol.iterator]는 InstructionProto 상속(무할당).
 * class Effect가 이 인터페이스를 직접 구현하므로 source/공개 API는 Effect.make(exec)를 쓰고 이 함수를 거치지 않는다.
 */
export function makeInstruction<A, E, R, EA = never>(
  exec: (env: Env<never>) => StepResult<A>
): EffectInstruction<A, E, R, EA> {
  const instruction = Object.create(InstructionProto) as {
    exec: (env: Env<never>) => StepResult<A>;
  };
  instruction.exec = exec;
  return instruction as unknown as EffectInstruction<A, E, R, EA>;
}

/** Emit(하류 방출) 전용 클로저-프리 프로토타입 — exec가 슬롯 i0만 읽는다(값당 재할당 0). */
const EmitProto: EffectInstruction<void, never, never, unknown> = Object.assign(
  Object.create(InstructionProto),
  {
    exec(this: { i0: unknown }): StepResult<void> {
      return { _tag: 'Emit', value: this.i0 };
    },
  }
);

/**
 * 클로저 없는 방출 primitive — Stream.emit 전용. makeInstruction(() => ({_tag:'Emit', value}))는
 * 값마다 exec 클로저를 새로 만들지만, 이 leaf는 클로저 없이 공유 EmitProto에 슬롯 i0만 실어
 * 인스턴스당 객체 1개로 줄인다.
 */
export function makeEmit<A>(
  value: A
): EffectInstruction<void, never, never, A> {
  const instruction = Object.create(EmitProto) as { i0: A };
  instruction.i0 = value;
  return instruction as unknown as EffectInstruction<void, never, never, A>;
}

/**
 * 공용 operator가 직접 적용에서 받는 두 형태 — Source(함수)와 원시 EffectInstruction(객체).
 * Stream 인스턴스를 넘기면 dispatch가 객체를 instruction으로 오인하니 타입으로 막는다.
 * 함수 갈래를 Source<any, any, any>로 적지 마라 — 인자 반공변이라 실제 Source가 거부된다.
 */
export type DualTarget =
  | ((env: never, sink: never) => void)
  | EffectInstruction<any, any, any, any>;

/** 채널을 그대로 둔 원시 꼴 — 직접 적용 결과는 파사드가 아니다. 파사드는 .pipe와 메서드가 되감는다. */
export type Lowered<S> =
  S extends Source<infer A, infer E, infer R>
    ? Source<A, E, R>
    : S extends EffectInstruction<infer A, infer E, infer R, infer EA>
      ? EffectInstruction<A, E, R, EA>
      : never;

/**
 * Effect·Stream 공용 operator의 형태 dispatch — self가 함수면 Source, 객체면 EffectInstruction으로
 * 가른다(typeof self === 'function'). 두 변환을 받아 입력 형태를 보존해 돌려준다(withSpan·provide 공유).
 */
export function dispatchSourceOrInstruction<S>(
  self: S,
  onSource: (
    source: Source<unknown, unknown, unknown>
  ) => Source<unknown, unknown, unknown>,
  onInstruction: (
    instruction: EffectInstruction<unknown, unknown, unknown, unknown>
  ) => EffectInstruction<unknown, unknown, unknown, unknown>
): S {
  if (typeof self === 'function') {
    return onSource(self as Source<unknown, unknown, unknown>) as S;
  }
  return onInstruction(
    self as EffectInstruction<unknown, unknown, unknown, unknown>
  ) as S;
}
