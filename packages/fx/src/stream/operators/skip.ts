import { operator } from '@/stream/operator';
import { requireCount } from '@/stream/operators/_count';
import type { Source } from '@/stream/types';

/**
 * 처음 n개를 버리고 이후를 그대로 흘린다(버리는 동안 다음 값을 pull).
 * n은 0 이상의 정수나 Infinity이고 어기면 생성 시점 RangeError다.
 *
 * @example
 * ```ts
 * Stream.of(1, 2, 3, 4).skip(2); // 3, 4
 * ```
 * ```text
 * source: -1-2-3-4-|
 *         skip(2)
 * result: -----3-4-|
 * ```
 */
export function skip(n: number) {
  requireCount('skip', 'n', n, { min: 0, infinite: true });
  return <A, E, R>(source: Source<A, E, R>): Source<A, E, R> =>
    operator<A, A>(ctx => {
      let skipped = 0;
      ctx.subscribe({
        mode: 'relay',
        next: value => {
          if (skipped < n) {
            skipped += 1; // 드롭 — demand가 남아 엔진이 자동 재-pull
            return;
          }
          ctx.push(value);
        },
      });
    })(source);
}
