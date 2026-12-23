import { operator } from '@/stream/operator';
import type { Stream } from '@/stream/stream';
import type { Source } from '@/stream/types';

/**
 * notifier가 첫 값을 emit할 때까지 source를 흘리고, emit하면 source를 취소하고 완료한다
 * (predicate가 아니라 notifier 기반). notifier 실패는 그대로 전파하고, 값 없이 끝나면 source는 계속 흐른다.
 * 시간 초과로 쓰면 Success로 끝난다 — 실패로 구분하려면 실패하는 notifier를 둔다.
 *
 * @example
 * ```ts
 * Stream.interval(100).takeUntil(Stream.sleep(350)); // 0, 1, 2 후 완료
 * ```
 * ```text
 * source: -0-1-2-3-4-...
 * notif:  -------n
 *         takeUntil(notifier)
 * result: -0-1-2-|
 * ```
 */
export function takeUntil<S, E2, R2>(notifier: Stream<S, E2, R2>) {
  return <A, E, R>(source: Source<A, E, R>): Source<A, E | E2, R | R2> =>
    operator<A, A, E2, R2>(ctx => {
      // 보조 notifier — 첫 emit이면 Success 종료, 실패는 기본 전파, 빈 완료는 무시(source 계속).
      ctx.observe(notifier, { next: () => ctx.terminate() });
      ctx.subscribe({ mode: 'passthrough', next: v => ctx.push(v) });
    })(source);
}
