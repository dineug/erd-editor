import { operator } from '@/stream/operator';

/**
 * 각 값을 f로 변환한다(Push만 매핑, Start/Terminate는 투명 전달). 1:1이라 passthrough —
 * 하류 demand가 상류로 그대로 관통한다(concurrent(n) 다중 outstanding Pull 보존).
 *
 * @example
 * ```ts
 * Stream.of(1, 2, 3).map(x => x * 10); // 10, 20, 30
 * ```
 * ```text
 * source: -1--2--3-|
 *         map(x => x * 10)
 * result: -10-20-30|
 * ```
 */
export function map<A, B>(f: (value: A) => B) {
  return operator<A, B>(ctx => {
    ctx.subscribe({ mode: 'passthrough', next: value => ctx.push(f(value)) });
  });
}
