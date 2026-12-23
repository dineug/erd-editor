import { type EffectInstruction, makeEmit } from '@/core/instruction';

/**
 * 하류로 1개 방출한다 — Stream.gen 본문 전용이다(Effect.gen에서 쓰면 EA≠never라 거부된다).
 * 클로저 없는 makeEmit(공유 EmitProto와 슬롯 i0)로 값마다 exec 클로저를 만들지 않는다.
 * 일찍 끝나 정리 중인 본문 finally에서 부르면 값은 버려지고 본문은 이어진다.
 *
 * @example
 * ```ts
 * Stream.gen(function* () { yield* Stream.emit(1) })
 * ```
 */
export function emit<A>(value: A): EffectInstruction<void, never, never, A> {
  return makeEmit(value);
}
