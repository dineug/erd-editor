import { Exit } from '@/core/exit';
import { operator } from '@/stream/operator';
import type { Stream } from '@/stream/stream';
import type { Source } from '@/stream/types';

/**
 * 소스 값을 모으다 notifier가 emit할 때마다 모인 배열을 내고 리셋한다(빈 윈도우는 []). 소스는 eager로 당기고, 정상
 * 완료하면 남은 배열을 비었어도 내고 끝낸다. notifier의 완료는 무시하고 실패는 남은 배열을 버린 채 전파한다. 소스를
 * 먼저 구독하므로 같은 소스에서 나온 notifier가 동기로 닫는 윈도우에는 그 값이 이미 들어 있다.
 *
 * @example
 * ```ts
 * Stream.interval(50).buffer(Stream.interval(200)); // 200ms마다 그 구간 값들의 배열
 * ```
 * ```text
 * source: -1-2-3---4-5-|
 * notif:  ------n-----n
 *         buffer(notifier)
 * result: ------[1,2,3]-([4,5]|)
 * ```
 */
export function buffer<S, E2, R2>(notifier: Stream<S, E2, R2>) {
  return <A, E, R>(source: Source<A, E, R>): Source<A[], E | E2, R | R2> =>
    (env, sink) => {
      let attachNotifier = () => {};
      operator<A, A[], E2, R2>(ctx => {
        let buf: A[] = [];

        /** 현재 윈도우 방출. push 전에 리셋해 동기 재진입에 안전. */
        const emitWindow = () => {
          const out = buf;
          buf = [];
          ctx.push(out);
        };

        // 엔진은 setup에서 등록한 보조를 주류보다 먼저 구독한다 — 순서를 뒤집으려고 주류 구독 뒤에 단다.
        attachNotifier = () => {
          ctx.observe(notifier, { next: emitWindow });
        };
        ctx.subscribe({
          mode: 'eager',
          next: v => {
            buf.push(v);
          },
          terminate: exit => {
            if (Exit.isSuccess(exit)) {
              emitWindow();
            }
            ctx.terminate(exit); // 소스 실패/Interrupt → 잔여 버림 + 전파.
          },
        });
      })(source)(env, sink);
      attachNotifier();
    };
}
