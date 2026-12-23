import type {
  EffectInstruction,
  EmitOf,
  ErrorOf,
  RequirementOf,
} from '@/core/instruction';
import { driveAsyncGen, driveSyncGen } from '@/stream/_drive';
import { failDefect } from '@/stream/source/fail';
import { isAsyncIterable } from '@/stream/source/fromAsyncIterable';
import { Stream } from '@/stream/stream';

/** 본문에 주입하는 옵션 — 구독을 밖에서 끝낼 때 abort되는 AbortSignal. */
export interface GenOptions {
  /**
   * 하류 Cancel과 scope 강제 종료에서 abort된다 — 본문의 진행 중 await를 끊을 수단이 이것뿐이다. 본문이 스스로
   * 끝내는 경로(정상 종료·타입드 Fail·본문 throw)에서는 abort하지 않는다 — 본문 finally에서 정상 종료가 취소로
   * 보이지 않게.
   */
  readonly signal: AbortSignal;
}

/**
 * 다중값 빌더 — sync/async 생성기 코루틴을 Stream으로 컴파일한다(Effect.gen의 Stream 대응). Stream.emit은 1개 방출
 * 후 pull까지 정지하고 값-op는 즉시 재개하며, async 본문은 밖에서 끝낼 때 abort되는 signal을 받는다(GenOptions).
 * 일찍 끝나면 본문 finally를 끝까지 돌리고(그 안 emit 값은 버린다), 스스로 끝낼 때는 그 정리 뒤 하류에 알린다.
 *
 * @example
 * ```ts
 * Stream.gen(async function* ({ signal }) {
 *   const res = await fetch('/x', { signal });
 *   yield* Stream.emit(await res.json());
 * });
 * ```
 * ```text
 * Stream.gen(function* () { yield* ... }):
 * -1-2-3-|
 * ```
 */
export function gen<Y extends EffectInstruction<any, any, any, any>>(
  genFn: (options: GenOptions) => AsyncGenerator<Y, void, any>
): Stream<EmitOf<Y>, ErrorOf<Y>, RequirementOf<Y>>;
export function gen<Y extends EffectInstruction<any, any, any, any>>(
  genFn: (options: GenOptions) => Generator<Y, void, any>
): Stream<EmitOf<Y>, ErrorOf<Y>, RequirementOf<Y>>;
export function gen<Y extends EffectInstruction<any, any, any, any>>(
  genFn: (
    options: GenOptions
  ) => Generator<Y, void, any> | AsyncGenerator<Y, void, any>
): Stream<EmitOf<Y>, ErrorOf<Y>, RequirementOf<Y>> {
  return Stream.make<EmitOf<Y>, ErrorOf<Y>, RequirementOf<Y>>((env, sink) => {
    // signal은 lazy — 본문이 처음 접근할 때만 controller를 만든다(미사용 gen은 비용 0).
    let controller: AbortController | null = null;
    // 바깥 종료가 controller보다 먼저 오면 래치로 남겨, 늦게 처음 읽은 신호도 abort된 채로 준다.
    let aborted = false;
    const options: GenOptions = {
      get signal() {
        if (!controller) {
          controller = new AbortController();
          if (aborted) {
            controller.abort();
          }
        }
        return controller.signal;
      },
    };
    const abort = () => {
      aborted = true;
      controller?.abort();
    };
    let startDriver: () => void;
    try {
      const iterator = genFn(options);
      if (isAsyncIterable(iterator)) {
        startDriver = () => driveAsyncGen<Y>(env, sink, iterator, abort);
      } else if (
        typeof (iterator as Partial<Iterator<Y>> | null | undefined)?.next ===
        'function'
      ) {
        startDriver = () => driveSyncGen<Y>(env, sink, iterator, abort);
      } else {
        throw new TypeError(
          'Stream.gen: genFn must return a Generator or AsyncGenerator'
        );
      }
    } catch (error) {
      // genFn 호출과 판별은 배달 전 저자 코드다 — 본문 throw와 같은 Failure(UnknownError)로 접는다.
      failDefect(sink, error);
      return;
    }
    startDriver();
  });
}
