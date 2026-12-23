import { Exit } from '@/core/exit';
import { schedule, type Wait, waitOf } from '@/stream/_schedule';
import { operator } from '@/stream/operator';

/**
 * timing(밀리초·microtask 또는 값마다 정하는 함수) 동안 잠잠할 때까지 기다렸다가 마지막 값만 emit한다(trailing-only, 새 값마다 타이머 리셋).
 * 대기 중에 완료되면 그 값을 바로 내고 완료한다.
 *
 * @example
 * ```ts
 * Stream.concat(Stream.of(1, 2, 3), Stream.of(4).delay(300)).debounce(100); // 3, 4
 * ```
 * ```text
 * source: -1-2-3------4-|
 *         debounce(100)
 * result: --------3------(4|)
 * ```
 */
export function debounce<A>(timing: Wait | ((value: A) => Wait)) {
  const durationOf = waitOf(timing);
  return operator<A, A>(ctx => {
    let cancel: (() => void) | undefined;
    // A가 undefined를 품을 수 있어 값과 「있음」을 한 슬롯에 든다.
    let held: { readonly value: A } | undefined;

    const flush = () => {
      cancel?.();
      cancel = undefined;
      if (held === undefined) return;
      const { value } = held;
      held = undefined;
      ctx.push(value);
    };

    ctx.subscribe({
      mode: 'eager',
      next: value => {
        cancel?.();
        const latest = { value };
        held = latest;
        const wait = durationOf(value);
        // timing이 재진입으로 새 값을 흘렸거나 구독을 끝냈다 — 이 값의 타이머는 열지 않는다.
        if (held !== latest) return;
        cancel = schedule(flush, wait);
      },
      terminate: exit => {
        if (Exit.isSuccess(exit)) {
          flush();
        }
        ctx.terminate(exit); // Failure/Interrupt — 대기 값 버리고 즉시 전파
      },
    });
    return () => {
      held = undefined;
      cancel?.();
    };
  });
}
