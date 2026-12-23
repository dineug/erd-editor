import { fromIterable } from '@/stream/source/fromIterable';
import type { Stream } from '@/stream/stream';

/**
 * 주어진 값들을 순서대로 emit하고 완료한다(pullable).
 *
 * @example
 * ```text
 * Stream.of(1, 2, 3):
 * (1 2 3)|
 * ```
 * ```ts
 * Stream.of(1, 2, 3) // 1, 2, 3 후 완료
 * ```
 */
export function of<A>(...values: A[]): Stream<A, never, never> {
  return fromIterable(values);
}
