import { Exit } from '@/core/exit';
import { schedule, type Wait, waitOf } from '@/stream/_schedule';
import { operator } from '@/stream/operator';

/**
 * throttle 윈도우의 leading/trailing edge 방출 여부. 기본은 { leading: true, trailing: false }이고, 둘 다 false면 값이 나갈 길이 없어 생성 시점 RangeError다.
 */
export interface ThrottleConfig {
  /** 윈도우 시작 시 첫 값을 즉시 emit한다. 기본 true. */
  readonly leading?: boolean;
  /** 윈도우 종료 시 윈도우 동안의 마지막 값을 emit한다. 기본 false. */
  readonly trailing?: boolean;
}

/**
 * timing(밀리초·microtask 또는 값마다 정하는 함수) 윈도우 동안 값을 솎아낸다. leading(기본 true)은 윈도우 밖 첫 값을 즉시 emit,
 * trailing(기본 false)은 윈도우 종료 시 그 동안의 마지막 값을 emit한다.
 * 대기 중인 trailing 값이 있는 채 완료되면 윈도우 끝에 그 값을 내고 완료한다.
 *
 * @example
 * ```ts
 * Stream.interval(40).throttle(100);
 * ```
 * ```text
 * source: -0-1-2-3-4-5-6-...
 *         throttle(100)
 * result: -0-----3-----6-...
 * ```
 */
export function throttle<A>(
  timing: Wait | ((value: A) => Wait),
  config?: ThrottleConfig
) {
  const durationOf = waitOf(timing);
  const leading = config?.leading ?? true;
  const trailing = config?.trailing ?? false;
  if (!leading && !trailing) {
    throw new RangeError("'throttle' config must enable leading or trailing");
  }
  return operator<A, A>(ctx => {
    // 구독자가 되보낸 값은 바깥 값의 윈도우보다 먼저 제 윈도우를 연다 — 열린 것이 둘일 수 있어 모두 든다.
    const timers = new Set<() => void>();
    let current: (() => void) | undefined;
    let closed = false;
    let sourceDone = false;
    // A가 undefined를 품을 수 있어 값과 「있음」을 한 슬롯에 든다.
    let held: { readonly value: A } | undefined;

    const openWindow = (value: A) => {
      const wait = durationOf(value);
      if (closed) return; // timing이 구독을 끝냈다
      const cancel = schedule(() => {
        timers.delete(cancel);
        closeWindow();
      }, wait);
      timers.add(cancel);
      current = cancel;
    };

    const closeWindow = () => {
      if (current !== undefined) {
        current();
        timers.delete(current);
        current = undefined;
      }
      if (held === undefined) return;
      const { value } = held;
      held = undefined;
      ctx.push(value);
      if (closed) return; // 방금 push가 하류 취소를 관통했다 — 지울 사람이 없는 타이머는 안 연다
      if (sourceDone) {
        ctx.terminate();
        return;
      }
      try {
        openWindow(value); // trailing emit은 새 윈도우를 연다(RxJS)
      } catch (error) {
        // 이 타이머 프레임은 엔진의 저자 경계 밖이다 — observer.next 안의 timing과 같은 Failure로 접는다.
        ctx.terminate(Exit.fail(Exit.unknownError(error)));
      }
    };

    ctx.subscribe({
      mode: 'eager',
      next: value => {
        if (current !== undefined) {
          if (trailing) {
            held = { value }; // 윈도우 안 — 마지막 값 보관
          }
          return;
        }
        // 윈도우 밖 — leading edge
        if (leading) {
          ctx.push(value);
        } else {
          held = { value };
        }
        // leading push가 하류 취소나 소스 완료를 관통했으면 새 윈도우가 필요 없다.
        if (closed || sourceDone) return;
        openWindow(value);
      },
      terminate: exit => {
        if (
          Exit.isSuccess(exit) &&
          held !== undefined &&
          current !== undefined
        ) {
          sourceDone = true; // 윈도우가 닫히며 그 값을 내고 완료한다
          return;
        }
        ctx.terminate(exit); // Failure/Interrupt — 대기 값을 버리고 즉시 전파
      },
    });
    return () => {
      closed = true;
      for (const cancel of timers) {
        cancel();
      }
      timers.clear();
    };
  });
}
