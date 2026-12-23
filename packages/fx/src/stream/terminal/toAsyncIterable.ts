import { makeRootEnv } from '@/core/env';
import { Exit, type UnknownError } from '@/core/exit';
import { reportUnhandledError } from '@/core/report';
import { cancelQuietly } from '@/stream/_deliver';
import { noopTalkback } from '@/stream/sink-signal';
import type { Stream } from '@/stream/stream';
import { foreignErrorOf } from '@/stream/terminal/_internal';
import { SubscriptionRefusedError } from '@/stream/terminal/refusal';
import {
  type Sink,
  SinkSignalKind,
  type Talkback,
  TalkbackKind,
} from '@/stream/types';

/**
 * Stream을 AsyncIterableIterator로 변환한다. next()당 상류 Pull 1개로 backpressure를 보존하고, 정상 종료는 done,
 * Failure는 원래 throw 값으로 reject 1회다(run의 구독 거절은 Interrupt로 닫고 그 오류로 reject). return()·throw(e)는
 * 상류를 취소하고 남은 버퍼와 Failure를 보고 없이 버리며, Cancel이 던지면 return()은 그 오류로, throw(e)는 e로 reject한다.
 *
 * @example
 * ```ts
 * for await (const x of Stream.of(1, 2, 3).toAsyncIterable()) {
 *   console.log(x); // 1, 2, 3
 * }
 * ```
 */
export function toAsyncIterable<A, E>(
  stream: Stream<A, E, never>
): AsyncIterableIterator<A> {
  const env = makeRootEnv();
  let upstream: Talkback = noopTalkback;
  let started = false; // run 시작됨
  let upstreamStarted = false; // Start 수신됨 — talkback이 정당하게 placeholder일 수 있어 따로 든다
  let closed = false; // 종료/취소 발신됨(멱등)
  let failureDelivered = false; // Failure를 next()에 한 번 전달했는지(이후 done)
  const buffer: A[] = []; // Pull 없이 도착한 값(핫 소스 대비)
  let finalExit: Exit<void, E | UnknownError> | undefined;
  // 대기 중인 next() 1개(직렬 소비 가정).
  let pending:
    | {
        resolve: (result: IteratorResult<A>) => void;
        reject: (error: unknown) => void;
      }
    | undefined;

  const doneResult: IteratorResult<A> = { value: undefined, done: true };

  // 대기 중인 next() 1개를 꺼내며 슬롯을 비운다(없으면 undefined) — 정산 세 자리가 공유한다.
  const takePending = () => {
    const resolver = pending;
    pending = undefined;
    return resolver;
  };

  // 도착한 종료 Exit를 대기 중 next()에 전달 — Failure면 reject(1회), 그 외 done.
  const settleTerminal = () => {
    const resolver = takePending();
    if (!resolver) return;
    if (finalExit !== undefined && Exit.isFailure(finalExit)) {
      failureDelivered = true;
      resolver.reject(foreignErrorOf(finalExit.error));
    } else {
      resolver.resolve(doneResult);
    }
  };

  // run·Pull 프레임에 도착한 throw를 이 구독의 Failure(UnknownError)로 정산한다 — 상류 Cancel·scope 정리와
  // 대기 중 pending reject. rejected next()에는 for await가 return()을 부르지 않으니 여기서 닫아야 한다.
  // 이미 닫힌 뒤 도착한 throw는 전할 곳이 없어 보고한다.
  const failFromHost = (error: unknown) => {
    if (closed) {
      reportUnhandledError(error);
      return;
    }
    closed = true;
    cancelQuietly(upstream);
    finalExit = Exit.fail(Exit.unknownError(error));
    env.scope.close(finalExit);
    settleTerminal();
  };

  const sink: Sink<A, E> = signal => {
    if (signal.tag === SinkSignalKind.Start) {
      // 종료 뒤·두 번째 Start의 talkback은 쓰지 않으므로 바로 놓아준다.
      if (closed || upstreamStarted) {
        cancelQuietly(signal.talkback);
        return;
      }
      upstreamStarted = true;
      upstream = signal.talkback;
      return; // 즉시 pull 안 함 — next() 요구 시 pull(demand-driven)
    }
    if (closed) return; // 종료/취소 후 도착 신호 무시
    if (signal.tag === SinkSignalKind.Push) {
      const resolver = takePending();
      if (resolver) {
        resolver.resolve({ value: signal.value, done: false });
      } else {
        buffer.push(signal.value); // unsolicited(핫 소스) → 버퍼
      }
      return;
    }
    // Terminate — 실제 Exit를 보관하고 대기 중 next()를 정산.
    closed = true;
    env.scope.close(signal.exit);
    finalExit = signal.exit;
    settleTerminal();
  };

  // 첫 next()에 lazy 구동 — Start로 talkback 확보. 동기 host throw는 Failure(UnknownError)로.
  const startOnce = () => {
    if (started) return;
    started = true;
    try {
      stream.run(env, sink);
    } catch (error) {
      if (error instanceof SubscriptionRefusedError && !closed) {
        // 거절은 Failure가 아니다 — 놓고 해제한 뒤 executor로 던져 이 next()를 그 오류로 reject한다.
        closed = true;
        cancelQuietly(upstream);
        env.scope.close(Exit.interrupt);
        pending = undefined;
        throw error;
      }
      failFromHost(error); // 동기 host-throw → Failure(UnknownError)
    }
  };

  // 소비자 주도 취소 — 상류 talkback(Cancel) + scope 정리. 역전송 없음, 멱등.
  const cancel = () => {
    if (closed) {
      // 스트림이 먼저 끝났어도 떠난 소비자에게 남은 값과 전하지 않은 Failure를 흘리지 않는다.
      buffer.length = 0;
      failureDelivered = true;
      return;
    }
    closed = true;
    try {
      upstream(TalkbackKind.Cancel);
    } finally {
      env.scope.close(Exit.interrupt); // Cancel 핸들러가 throw해도 scope 정리 보장
      // 취소는 역전송 없음이 규율이고 버퍼는 하류로 갈 예정이던 값이라 같은 규율에 든다 —
      // 남기면 닫힌 iterator가 done:false로 stale 값을 계속 흘린다.
      buffer.length = 0;
      // 계약 외 동시 사용(미정산 next() 중 return()) 대비 — orphan promise를 done으로 정산.
      takePending()?.resolve(doneResult);
    }
  };

  const iterator: AsyncIterableIterator<A> = {
    [Symbol.asyncIterator]() {
      return iterator;
    },
    next(): Promise<IteratorResult<A>> {
      // 1) 버퍼 우선(종료 전 받아둔 값을 먼저 흘린다).
      if (buffer.length > 0) {
        return Promise.resolve({ value: buffer.shift() as A, done: false });
      }
      // 2) Failure는 1회 전달, 그 외 종료/취소는 done.
      if (
        finalExit !== undefined &&
        Exit.isFailure(finalExit) &&
        !failureDelivered
      ) {
        failureDelivered = true;
        return Promise.reject(foreignErrorOf(finalExit.error));
      }
      if (closed) {
        return Promise.resolve(doneResult);
      }
      // 3) 직렬 소비 위반 가드(직전 next()가 아직 미정산).
      if (pending) {
        return Promise.reject(
          new Error('toAsyncIterable: next() must be called one at a time')
        );
      }
      // 4) demand-driven — pending 등록 후 정확히 1개 pull.
      return new Promise<IteratorResult<A>>((resolve, reject) => {
        pending = { resolve, reject };
        startOnce(); // Start로 talkback 확보(동기 소스는 아래 Pull에서 즉시 Push)
        if (closed) {
          settleTerminal(); // 동기 종료 race(빈 스트림·동기 fail 등)
          return;
        }
        try {
          upstream(TalkbackKind.Pull);
        } catch (error) {
          failFromHost(error); // 동기 Pull 중 host-throw → Failure 정산(wedge 방지)
        }
      });
    },
    return(): Promise<IteratorResult<A>> {
      // 해지를 요청한 호출자에게 Cancel 오류를 되돌리되 AsyncIterator 모양(rejected Promise)으로 싣는다.
      try {
        cancel();
      } catch (error) {
        return Promise.reject(error);
      }
      return Promise.resolve(doneResult);
    },
    throw(error?: unknown): Promise<IteratorResult<A>> {
      // 호출자가 던져 넣은 오류가 원인이다 — 그것을 보존하고 Cancel 오류는 보고한다.
      try {
        cancel();
      } catch (cancelError) {
        reportUnhandledError(cancelError);
      }
      return Promise.reject(error);
    },
  };
  return iterator;
}
