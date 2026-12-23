import { Exit } from '@/core/exit';
import { operator } from '@/stream/operator';
import type { Source } from '@/stream/types';

/**
 * 값이 Iterable인 스트림을 한 단계 평탄화한다(Source<Iterable<A>> → Source<A>).
 * 각 상류 Push(iterable)의 원소를 즉시 모두 push(eager-push)하고 비운 뒤 다음 iterable을 당긴다. 순회 도중 상류가
 * 완료하면 남은 원소를 다 낸 뒤 끝나고, 실패하면 바로 끝난다. depth 미지원(1단계 고정).
 *
 * @example
 * ```ts
 * Stream.of([1, 2], [3, 4]).flat() // 1, 2, 3, 4
 * ```
 * ```text
 * source: -[1,2]--[3,4]--|
 *         flat()
 * result: -(1 2)--(3 4)--|
 * ```
 */
export function flat() {
  return <A, E, R>(source: Source<Iterable<A>, E, R>): Source<A, E, R> =>
    operator<Iterable<A>, A>(ctx => {
      let closed = false; // 종료/취소 시 순회 중단(무한 iterable 안전)
      let walking = 0; // 순회 중인 iterable 수 — 재진입 push가 겹쳐 연다
      let completed = false; // 순회 도중 상류가 완료했다
      ctx.subscribe({
        mode: 'eager',
        next: iterable => {
          walking += 1;
          try {
            for (const el of iterable) {
              ctx.push(el);
              if (closed) break; // 떠난 뒤에는 다음 원소를 꺼내지 않는다
            }
          } finally {
            walking -= 1;
          }
          if (completed && walking === 0) {
            ctx.terminate();
          }
        },
        terminate: exit => {
          if (walking > 0 && Exit.isSuccess(exit)) {
            completed = true;
            return;
          }
          ctx.terminate(exit);
        },
      });
      return () => {
        closed = true;
      };
    })(source);
}
