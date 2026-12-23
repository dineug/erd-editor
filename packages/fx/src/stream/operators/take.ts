import { operator } from '@/stream/operator';
import { requireCount } from '@/stream/operators/_count';
import type { Source } from '@/stream/types';

/**
 * 처음 n개만 emit하고 완료한다(이후 상류 취소, 초과분 드롭).
 * n은 0 이상의 정수나 Infinity이고 어기면 생성 시점 RangeError다.
 *
 * @example
 * ```ts
 * Stream.of(1, 2, 3, 4).take(2); // 1, 2
 * ```
 * ```text
 * source: -1-2-3-4-|
 *         take(2)
 * result: -1-(2|)
 * ```
 */
export function take(n: number) {
  requireCount('take', 'n', n, { min: 0, infinite: true });
  return <A, E, R>(source: Source<A, E, R>): Source<A, E, R> =>
    operator<A, A>(ctx => {
      if (n === 0) return ctx.terminate(); // 상류를 아예 열지 않음(take(0) 단락)
      let taken = 0;
      ctx.subscribe({
        mode: 'relay',
        next: value => {
          if (taken >= n) return; // 재진입 push가 마지막 자리를 이미 채웠다
          // 배달 전에 센다 — 배달 안의 재진입 push도 n에 든다.
          taken += 1;
          ctx.push(value);
          if (taken >= n) {
            ctx.terminate();
          }
        },
      });
    })(source);
}
