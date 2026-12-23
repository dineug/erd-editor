import { Exit, type UnknownError } from '@/core/exit';
import { start, terminate } from '@/stream/sink-signal';
import { Stream } from '@/stream/stream';
import { type Sink, TalkbackKind } from '@/stream/types';

/**
 * 타입드 실패로 즉시 종료하는 스트림(short-circuit) — E 채널에 적재. catchAll/catchTag로 복구.
 *
 * @example
 * ```text
 * Stream.fail(new Error('boom')):   // 즉시 실패
 * #
 * ```
 * ```ts
 * Stream.fail({ _tag: 'NotFound' });
 * ```
 */
export function fail<E>(error: E): Stream<never, E, never> {
  return Stream.make<never, E, never>((_env, sink) => {
    endAtOnce(sink, Exit.fail(error));
  });
}

/**
 * 배달 전 구간(접근자·make·서비스 조회)의 throw를 이 구독의 Failure(UnknownError)로 끝낸다. 날것으로 던지면 하류
 * catchAll을 건너뛰어 터미널만 받는다.
 */
export function failDefect<A, E>(sink: Sink<A, E>, error: unknown): void {
  endAtOnce(sink, Exit.fail(Exit.unknownError(error)));
}

/** 핸드셰이크 뒤 곧장 끝낸다. Start 중 Cancel한 하류에는 종료를 보내지 않는다. */
export function endAtOnce<A, E>(
  sink: Sink<A, E>,
  exit: Exit<void, E | UnknownError>
): void {
  let closed = false;
  sink(
    start(signal => {
      if (signal === TalkbackKind.Cancel) {
        closed = true;
      }
    })
  );
  if (!closed) {
    sink(terminate<E>(exit));
  }
}
