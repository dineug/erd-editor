import { makeRootEnv } from '@/core/env';
import { Exit, type UnknownError } from '@/core/exit';
import { reportUnhandledError, reportUnhandledFailure } from '@/core/report';
import { cancelQuietly } from '@/stream/_deliver';
import { noopTalkback } from '@/stream/sink-signal';
import type { Stream } from '@/stream/stream';
import { SubscriptionRefusedError } from '@/stream/terminal/refusal';
import {
  type Sink,
  SinkSignalKind,
  type Talkback,
  TalkbackKind,
} from '@/stream/types';

/**
 * 구독 옵저버 — 종료를 단일 Exit 채널로 받는다. 둘 다 optional(값만 흘리거나 종료만 관찰).
 */
export interface Observer<A, E> {
  /** 하향 값 1개. 반환 후 다음 값을 pull한다(lockstep backpressure). throw는 훅으로 보고되고 구독은 이어진다. */
  next?: (value: A) => void;
  /**
   * 종료 통지 — 실제 Exit. dispose()로 끊은 경우엔 호출되지 않는다. 없으면 Failure는 전역 미처리 오류
   * 훅으로 보고되고, 이 콜백이 던진 오류도 같은 훅으로 간다.
   */
  terminate?: (exit: Exit<void, E | UnknownError>) => void;
  /** 종료 처리자는 terminate 하나다 — rxjs 모양의 observer가 처리자를 조용히 잃지 않게 타입에서 막는다. */
  error?: never;
  /** error와 같은 까닭으로 막는다. */
  complete?: never;
}

/** run보다 먼저 쥐는 구독 핸들 — 동기 배달 중에도 dispose가 상류에 닿는다. */
export interface OpenSubscription {
  readonly dispose: () => void;
  readonly run: () => void;
}

/**
 * subscribe와 toObservable이 공유하는 구독 핵. 정지 래치는 상류 Cancel·종료 통지보다 먼저 서서 그 사이
 * 도착한 신호가 소비자에게 닿지 않고, 래치 뒤에는 Pull을 보내지 않는다. 이 sink는 던지지 않는다.
 */
export function openSubscription<A, E>(
  stream: Stream<A, E, never>,
  observer: Observer<A, E>
): OpenSubscription {
  const env = makeRootEnv();
  let talkback: Talkback = noopTalkback;
  let started = false;
  let settled = false;

  const notify = (exit: Exit<void, E | UnknownError>) => {
    const { terminate } = observer;
    // JS 호출자의 null 같은 함수 아닌 값도 처리자 부재다 — toObservable의 error 판정과 같다.
    if (typeof terminate !== 'function') {
      if (Exit.isFailure(exit)) {
        reportUnhandledFailure(exit.error);
      }
      return;
    }
    try {
      terminate.call(observer, exit);
    } catch (error) {
      reportUnhandledError(error);
    }
  };

  // run·Pull 프레임에 도착한 throw는 이 구독의 실패다. 이미 정산했으면 전할 곳이 없어 보고한다.
  const fail = (error: unknown) => {
    if (settled) {
      reportUnhandledError(error);
      return;
    }
    settled = true;
    const exit = Exit.fail(Exit.unknownError(error));
    notify(exit); // 종료를 먼저 알리고 해제한다 — notify는 던지지 않는다
    cancelQuietly(talkback);
    env.scope.close(exit);
  };

  const pull = () => {
    try {
      talkback(TalkbackKind.Pull);
    } catch (error) {
      fail(error);
    }
  };

  const sink: Sink<A, E> = signal => {
    if (signal.tag === SinkSignalKind.Start) {
      // 종료 뒤·두 번째 Start의 talkback은 쓰지 않으므로 바로 놓아준다.
      if (settled || started) {
        cancelQuietly(signal.talkback);
        return;
      }
      started = true;
      talkback = signal.talkback;
      pull();
      return;
    }
    if (settled) return;
    if (signal.tag === SinkSignalKind.Push) {
      try {
        observer.next?.(signal.value);
      } catch (error) {
        // 구독자의 throw는 이 스트림의 실패가 아니다 — 보고하고 다음 값을 계속 받는다(rxjs ConsumerObserver).
        reportUnhandledError(error);
      }
      if (settled) return; // next 안의 dispose — 래치 뒤에는 Pull을 보내지 않는다
      pull();
      return;
    }
    settled = true;
    notify(signal.exit); // 종료를 먼저 알리고 해제한다 — notify는 던지지 않는다
    env.scope.close(signal.exit);
  };

  const dispose = () => {
    if (settled) return;
    settled = true;
    try {
      talkback(TalkbackKind.Cancel);
    } finally {
      // 소비자가 요청한 해지라 Cancel의 throw는 그 호출자에게 간다. scope 해제는 그래도 돈다.
      env.scope.close(Exit.interrupt);
    }
  };

  const run = () => {
    try {
      stream.run(env, sink);
    } catch (error) {
      // 거절은 구독이 서지 않은 것이라 Failure로 접지 않는다 — 놓고 해제한 뒤 구독을 시작한 호출자에게 간다.
      if (error instanceof SubscriptionRefusedError && !settled) {
        settled = true;
        cancelQuietly(talkback);
        env.scope.close(Exit.interrupt);
        throw error;
      }
      fail(error);
    }
  };

  return { dispose, run };
}

/**
 * Exit를 그대로 넘기는 fx 안 Stream 터미널 — 구독을 시작하고 동기로 dispose를 반환한다. 값은 next로 lockstep pull,
 * 종료는 terminate이고 dispose()는 상류를 취소하며 terminate를 부르지 않는다. 콜백의 throw는 보고하고 구독을 잇는다.
 * 종료는 상류를 해제하기 전에 알린다. run 프레임에 닿은 SubscriptionRefusedError만 상류 Cancel·scope 해제 뒤 여기서 던진다.
 *
 * @example
 * ```ts
 * const dispose = Stream.of(1, 2, 3).subscribe({
 *   next: x => console.log(x),
 *   terminate: exit => Exit.isSuccess(exit) && console.log('done'),
 * });
 * dispose(); // 취소
 * ```
 */
export function subscribe<A, E>(
  stream: Stream<A, E, never>,
  observer?: Observer<A, E> | ((value: A) => void)
): () => void {
  const subscription = openSubscription(
    stream,
    typeof observer === 'function' ? { next: observer } : (observer ?? {})
  );
  subscription.run();
  return subscription.dispose;
}
