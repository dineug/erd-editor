import { operator } from '@/stream/operator';
import type { Source } from '@/stream/types';

/**
 * predicate를 통과한 값만 흘린다(탈락 시 다음 값을 pull). 타입 가드를 주면 결과 타입을 좁힌다.
 *
 * @example
 * ```ts
 * Stream.of(1, 2, 3, 4).filter(x => x % 2 === 0); // 2, 4
 * ```
 * ```text
 * source: -1-2-3-4-|
 *         filter(x => x % 2 === 0)
 * result: ---2---4-|
 * ```
 */
export function filter<A, B extends A>(
  refinement: (value: A) => value is B
): <E, R>(source: Source<A, E, R>) => Source<B, E, R>;
export function filter<A>(
  predicate: (value: A) => boolean
): <E, R>(source: Source<A, E, R>) => Source<A, E, R>;
export function filter<A>(predicate: (value: A) => boolean) {
  return operator<A, A>(ctx => {
    ctx.subscribe({
      mode: 'relay',
      next: value => {
        if (predicate(value)) {
          ctx.push(value); // 탈락 시 push 없음 — 남은 demand로 엔진이 자동 재-pull
        }
      },
    });
  });
}
