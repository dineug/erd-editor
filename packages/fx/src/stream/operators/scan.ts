import { operator } from '@/stream/operator';

/**
 * 입력마다 acc = f(acc, value)를 누적해 emit한다(seed 자체는 emit하지 않음). 1:1이라 passthrough.
 *
 * @example
 * ```ts
 * Stream.of(1, 2, 3).scan((acc, x) => acc + x, 0); // 1, 3, 6
 * ```
 * ```text
 * source: -1-2-3-|
 *         scan((acc, x) => acc + x, 0)
 * result: -1-3-6-|
 * ```
 */
export function scan<A, B>(f: (acc: B, value: A) => B, seed: B) {
  return operator<A, B>(ctx => {
    let acc = seed; // per-subscription 상태
    ctx.subscribe({
      mode: 'passthrough',
      next: value => {
        acc = f(acc, value);
        ctx.push(acc);
      },
    });
  });
}
