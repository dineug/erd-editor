import { Exit, type UnknownError } from '@/core/exit';
import { operator } from '@/stream/operator';
import type { Source } from '@/stream/types';

/**
 * Failure의 error만 f로 매핑한다(Interrupt/Success는 통과). 값 채널은 불변, E만 E2로. 상류 결함은
 * 선언된 E 밖의 UnknownError로 f에 도착하고, f가 던지면 그 구독은 Failure(UnknownError)로 끝나
 * 하류 catchAll이 잡는다.
 *
 * @example
 * ```ts
 * stream.mapError(err => new WrappedError(err))
 * ```
 */
export function mapError<E, E2>(f: (error: E | UnknownError) => E2) {
  return <A, R>(source: Source<A, E, R>): Source<A, E2, R> =>
    // EX=E2로 새 Failure를 선언한다. 상류 E는 f가 모두 소비하지만 operator의 E | EX로는 E의 교체를 못 적어 재브랜딩한다.
    operator<A, A, E2>(ctx => {
      ctx.subscribe({
        mode: 'passthrough',
        next: value => ctx.push(value),
        terminate: exit => {
          ctx.terminate(
            Exit.isFailure(exit) ? Exit.fail(f(exit.error as E)) : exit
          );
        },
      });
    })(source) as Source<A, E2, R>;
}
