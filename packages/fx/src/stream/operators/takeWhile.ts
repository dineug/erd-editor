import { operator } from '@/stream/operator';

/**
 * predicate가 true인 동안만 emit하고 첫 false에서 종료한다(inclusive: true면 그 값까지 emit).
 * 통과 구간은 1:1 passthrough — 상류 burst도 demand 무검사로 그대로 흐른다(종료 후는 엔진이 드롭).
 *
 * @example
 * ```ts
 * Stream.of(1, 2, 3, 1).takeWhile(x => x < 3); // 1, 2
 * ```
 * ```text
 * source: -1-2-3-1-|
 *         takeWhile(x => x < 3)
 * result: -1-2-|
 * ```
 */
export function takeWhile<A>(
  predicate: (value: A) => boolean,
  options?: { readonly inclusive?: boolean }
) {
  const inclusive = options?.inclusive === true;
  return operator<A, A>(ctx => {
    ctx.subscribe({
      mode: 'passthrough',
      next: value => {
        if (predicate(value)) {
          ctx.push(value);
          return;
        }
        if (inclusive) {
          ctx.push(value); // inclusive — 트리거 값까지 emit
        }
        ctx.terminate(); // 상류 Cancel + Success terminate(엔진이 처리)
      },
    });
  });
}
