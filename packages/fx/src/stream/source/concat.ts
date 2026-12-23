import { concatMap } from '@/stream/operators/flatMap';
import { fromIterable } from '@/stream/source/fromIterable';
import type { Stream } from '@/stream/stream';

type AnyStream = Stream<any, any, any>;

/**
 * 여러 스트림을 순차로 이어 붙인다 — 직전 소스가 Success로 끝난 뒤에야 다음 소스를 시작한다.
 * 값·에러·요구서비스 채널은 입력들의 union. 인자가 없으면 즉시 Success로 끝나는 빈 스트림이다.
 *
 * @example
 * ```ts
 * Stream.concat(Stream.of(1, 2), Stream.of(3, 4)).subscribe({
 *   next: x => console.log(x), // 1, 2, 3, 4
 * });
 * ```
 * ```text
 * a:   -1-2-|
 * b:        -3-4-|
 *      concat(a, b)
 * out: -1-2--3-4-|
 * ```
 */
export function concat(): Stream<never, never, never>;
export function concat<A1, E1, R1>(s1: Stream<A1, E1, R1>): Stream<A1, E1, R1>;
export function concat<A1, E1, R1, A2, E2, R2>(
  s1: Stream<A1, E1, R1>,
  s2: Stream<A2, E2, R2>
): Stream<A1 | A2, E1 | E2, R1 | R2>;
export function concat<A1, E1, R1, A2, E2, R2, A3, E3, R3>(
  s1: Stream<A1, E1, R1>,
  s2: Stream<A2, E2, R2>,
  s3: Stream<A3, E3, R3>
): Stream<A1 | A2 | A3, E1 | E2 | E3, R1 | R2 | R3>;
// prettier-ignore
export function concat<A1, E1, R1, A2, E2, R2, A3, E3, R3, A4, E4, R4>(
  s1: Stream<A1, E1, R1>,
  s2: Stream<A2, E2, R2>,
  s3: Stream<A3, E3, R3>,
  s4: Stream<A4, E4, R4>
): Stream<A1 | A2 | A3 | A4, E1 | E2 | E3 | E4, R1 | R2 | R3 | R4>;
// prettier-ignore
export function concat<A1, E1, R1, A2, E2, R2, A3, E3, R3, A4, E4, R4, A5, E5, R5>(
  s1: Stream<A1, E1, R1>,
  s2: Stream<A2, E2, R2>,
  s3: Stream<A3, E3, R3>,
  s4: Stream<A4, E4, R4>,
  s5: Stream<A5, E5, R5>
): Stream<A1 | A2 | A3 | A4 | A5, E1 | E2 | E3 | E4 | E5, R1 | R2 | R3 | R4 | R5>;
// 6개 이상은 동질 union으로 추론한다(요구서비스 R이 동일해야 정밀하다).
export function concat<A, E, R>(...streams: Stream<A, E, R>[]): Stream<A, E, R>;

export function concat(...streams: AnyStream[]): any {
  return fromIterable(streams).pipe(concatMap(inner => inner));
}
