import { requireCount } from '@/stream/operators/_count';
import { skip } from '@/stream/operators/skip';
import { take } from '@/stream/operators/take';
import type { Source } from '@/stream/types';

/**
 * [start, end) 반열린 구간의 값만 흘린다(상류 인덱스 기준). skip(start) + take(end - start) 합성.
 * start·end는 0 이상의 정수이고 어기면 생성 시점 RangeError다. end가 start 이하이면 빈 구간이다.
 * end 생략 시 start부터 끝까지 흘린다.
 *
 * @example
 * ```ts
 * Stream.of(1, 2, 3, 4).slice(1, 3); // 2, 3
 * ```
 * ```text
 * source: -1-2-3-4-|
 *         slice(1, 3)
 * result: ---2-(3|)
 * ```
 */
export function slice(start: number, end?: number) {
  const from = requireCount('slice', 'start', start, {
    min: 0,
    infinite: false,
  });
  const until =
    end === undefined
      ? undefined
      : requireCount('slice', 'end', end, { min: 0, infinite: false });
  return <A, E, R>(source: Source<A, E, R>): Source<A, E, R> => {
    const dropped = skip(from)(source);
    if (until === undefined) {
      return dropped;
    }
    return take(until > from ? until - from : 0)(dropped);
  };
}
