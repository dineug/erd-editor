import { flatMap } from '@/stream/operators/flatMap';
import { fromIterable } from '@/stream/source/fromIterable';
import type { Stream } from '@/stream/stream';

type AnyStream = Stream<any, any, any>;

/**
 * 여러 스트림을 동시에 구독해 도착 순서대로 인터리브 병합한다. 채널은 입력들의 union.
 * 한 소스의 실패는 나머지를 동반 취소하며 전파하고, 모두 Success로 끝나야 전체가 Success다.
 * 인자가 없으면 즉시 Success로 끝나는 빈 스트림이다.
 *
 * @example
 * ```ts
 * Stream.merge(Stream.interval(100), Stream.interval(150)).subscribe({
 *   next: x => console.log(x),
 * });
 * ```
 * ```text
 * a:   -1---3---5-...
 * b:   ---2---4---...
 *      merge(a, b)
 * out: -1-2-3-4-5-...
 * ```
 */
export function merge(): Stream<never, never, never>;
export function merge<A1, E1, R1>(s1: Stream<A1, E1, R1>): Stream<A1, E1, R1>;
export function merge<A1, E1, R1, A2, E2, R2>(
  s1: Stream<A1, E1, R1>,
  s2: Stream<A2, E2, R2>
): Stream<A1 | A2, E1 | E2, R1 | R2>;
export function merge<A1, E1, R1, A2, E2, R2, A3, E3, R3>(
  s1: Stream<A1, E1, R1>,
  s2: Stream<A2, E2, R2>,
  s3: Stream<A3, E3, R3>
): Stream<A1 | A2 | A3, E1 | E2 | E3, R1 | R2 | R3>;
// prettier-ignore
export function merge<A1, E1, R1, A2, E2, R2, A3, E3, R3, A4, E4, R4>(
  s1: Stream<A1, E1, R1>,
  s2: Stream<A2, E2, R2>,
  s3: Stream<A3, E3, R3>,
  s4: Stream<A4, E4, R4>
): Stream<A1 | A2 | A3 | A4, E1 | E2 | E3 | E4, R1 | R2 | R3 | R4>;
// prettier-ignore
export function merge<A1, E1, R1, A2, E2, R2, A3, E3, R3, A4, E4, R4, A5, E5, R5>(
  s1: Stream<A1, E1, R1>,
  s2: Stream<A2, E2, R2>,
  s3: Stream<A3, E3, R3>,
  s4: Stream<A4, E4, R4>,
  s5: Stream<A5, E5, R5>
): Stream<A1 | A2 | A3 | A4 | A5, E1 | E2 | E3 | E4 | E5, R1 | R2 | R3 | R4 | R5>;
// 6개 이상은 동질 union으로 추론한다(요구서비스 R이 동일해야 정밀하다).
export function merge<A, E, R>(...streams: Stream<A, E, R>[]): Stream<A, E, R>;

export function merge(...streams: AnyStream[]): any {
  return fromIterable(streams).pipe(flatMap(inner => inner));
}
