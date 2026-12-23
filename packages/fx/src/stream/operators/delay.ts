import { Exit } from '@/core/exit';
import { schedule, type Wait } from '@/stream/_schedule';
import { operator } from '@/stream/operator';
import type { Source } from '@/stream/types';

/**
 * 각 값을 wait만큼 늦춘다. 밀리초면 실패는 대기 값을 버리고 바로, 완료는 마지막 대기 값 직후에(없으면 바로)
 * 전한다. microtask는 값·완료·실패를 모두 다음 마이크로태스크로 옮겨 순서를 지킨다. 하류 demand를 그대로
 * 상류에 전하므로 콜드 소스를 미리 소비하지 않는다.
 *
 * @example
 * ```ts
 * Stream.of(1, 2, 3).delay(100);
 * ```
 * ```text
 * source: -1-2-3-|
 *         delay(100)
 * result: ----1-2-(3|)
 * ```
 */
export function delay(wait: Wait) {
  return <A, E, R>(source: Source<A, E, R>): Source<A, E, R> =>
    operator<A, A>(ctx => {
      const timers = new Set<() => void>();
      let sourceDone = false;
      const later = (fn: () => void) => {
        const cancel = schedule(() => {
          fn();
          // 배달 뒤에 지운다 — 배달 중에 소스가 완료돼도 그 값이 끝난 뒤에 완료한다.
          timers.delete(cancel);
          if (sourceDone && timers.size === 0) {
            ctx.terminate();
          }
        }, wait);
        timers.add(cancel);
      };
      ctx.subscribe({
        mode: 'passthrough',
        next: value => later(() => ctx.push(value)),
        terminate: exit => {
          if (wait === 'microtask') {
            later(() => ctx.terminate(exit));
            return;
          }
          if (Exit.isSuccess(exit) && timers.size > 0) {
            sourceDone = true;
            return;
          }
          ctx.terminate(exit);
        },
      });
      return () => {
        for (const cancel of timers) {
          cancel();
        }
        timers.clear();
      };
    })(source);
}
