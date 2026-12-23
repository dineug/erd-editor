import { makeRootEnv } from '@/core/env';
import { Exit, type UnknownError } from '@/core/exit';
import { reportUnhandledError } from '@/core/report';
import { cancelQuietly } from '@/stream/_deliver';
import { noopTalkback } from '@/stream/sink-signal';
import type { Callbag } from '@/stream/source/callbag';
import type { Stream } from '@/stream/stream';
import { foreignErrorOf } from '@/stream/terminal/_internal';
import { SubscriptionRefusedError } from '@/stream/terminal/refusal';
import { SinkSignalKind, type Talkback, TalkbackKind } from '@/stream/types';

/**
 * Stream을 Callbag으로 변환한다. greet(0)마다 새 cold 구독을 열고 pull/terminate를 talkback에 직결한다. Failure는
 * end(2)에 원래 throw 값을 싣되 undefined 결함은 UnknownError 래퍼로 싣는다(타입드 오류가 undefined면 mapError로 바꾼다).
 * 소비자 콜백의 throw는 상류 취소·scope 해제 뒤 배달 호출부로, run의 SubscriptionRefusedError는 greet(0) 호출부로 던진다.
 *
 * @example
 * ```ts
 * const cb = Stream.of(1, 2, 3).toCallbag();
 * Stream.fromCallbag(cb).subscribe({ next: x => console.log(x) });
 * ```
 */
export function toCallbag<A, E>(
  stream: Stream<A, E, never>
): Callbag<unknown, A> {
  const source = (type: number, payload?: unknown): void => {
    if (type !== 0) return; // greet(0)만 구독을 시작한다
    const deliver = payload as Callbag<A, unknown>;
    const env = makeRootEnv();
    let upstream: Talkback = noopTalkback;
    let started = false;
    let closed = false;
    // 배달 경계가 이미 정리하고 전파 중인 오류. 바깥 catch가 이것을 host throw로 다시 감싸면 안 된다 —
    // 감싸는 순간 소비자發 실패가 스트림 Failure로 둔갑하고 throw가 호출부에서 사라진다.
    let escaping: { readonly error: unknown } | undefined;

    // 소비자 주도 취소 — 상류 talkback(Cancel) + scope 정리, 역전송 없음. 멱등.
    const cancelUpstream = () => {
      if (closed) return;
      closed = true;
      try {
        upstream(TalkbackKind.Cancel);
      } finally {
        // 상류 Cancel이 던져도 root scope 해제는 보장한다. throw는 소비자에게 그대로 전파한다 —
        // 삼키면 호출부가 실패를 못 본다(자매 터미널 subscribe.dispose와 같은 모양).
        env.scope.close(Exit.interrupt);
      }
    };

    /**
     * 소비자 배달 경계 — greeting·data·end 세 갈래가 공유하는 failure boundary. 소비자가 던지면 상류 Cancel과 root
     * scope 해제를 거친 뒤 최초 오류를 전파한다(겹친 Cancel 오류는 보고). Pull은 여기 태우지 마라 — Pull을 보낸
     * 소비자가 관통 throw를 받을 호출부다.
     */
    const guardDelivery = (act: () => void) => {
      try {
        act();
      } catch (error) {
        escaping = { error };
        try {
          cancelUpstream();
        } catch (cancelError) {
          reportUnhandledError(cancelError);
        }
        throw error;
      }
    };

    // 스트림 주도 종료 — scope 정리 후 배달 경계를 거쳐 callbag end 전송. 여기서 소비자가 던져도
    // closed·scope는 이미 끝나 cancelUpstream이 no-op이라 값 배달과 같은 전파만 남는다.
    const end = (exit: Exit<void, E | UnknownError>) => {
      env.scope.close(exit);
      guardDelivery(() => {
        if (Exit.isFailure(exit)) {
          deliver(2, endPayloadOf(exit.error));
        } else {
          deliver(2); // Success(또는 이론상 Interrupt) → 정상 종료
        }
      });
    };

    // run 프레임에 도착한 host throw를 이 구독의 Failure로 접는다 — 확보한 상류를 먼저 끊어 hot 소스에
    // 구독이 남지 않게 한다. 이미 닫힌 뒤 도착한 throw는 전할 곳이 없어 보고한다.
    const fail = (error: unknown) => {
      if (closed) {
        reportUnhandledError(error);
        return;
      }
      closed = true;
      cancelQuietly(upstream);
      end(Exit.fail(Exit.unknownError(error)));
    };

    try {
      stream.run(env, signal => {
        if (signal.tag === SinkSignalKind.Start) {
          // 종료 뒤·두 번째 Start의 talkback은 쓰지 않으므로 소비자에게 건네지 않고 바로 놓아준다.
          if (closed || started) {
            cancelQuietly(signal.talkback);
            return;
          }
          started = true;
          upstream = signal.talkback;
          // callbag talkback을 소비자에게 건넨다 — pull/terminate 직결.
          const talkback = (t: number) => {
            if (closed) return;
            if (t === 1) {
              upstream(TalkbackKind.Pull); // 관통 throw는 Pull을 보낸 소비자에게 간다(구독을 죽이지 않는다)
            } else if (t === 2) {
              cancelUpstream();
            }
          };
          guardDelivery(() =>
            deliver(0, talkback as unknown as Callbag<unknown, A>)
          );
          return;
        }
        if (closed) return; // 종료/취소 후 도착 신호 무시
        if (signal.tag === SinkSignalKind.Push) {
          const { value } = signal;
          guardDelivery(() => deliver(1, value));
        } else {
          closed = true;
          end(signal.exit);
        }
      });
    } catch (error) {
      // 배달 경계가 상류 Cancel·scope 정리를 이미 마친 오류는 감싸지 않고 그대로 통과시킨다.
      if (escaping !== undefined && escaping.error === error) throw error;
      // 거절은 end(2)로 싣지 않는다 — 놓고 해제한 뒤 greet(0)를 보낸 소비자에게 던진다.
      if (error instanceof SubscriptionRefusedError && !closed) {
        closed = true;
        cancelQuietly(upstream);
        env.scope.close(Exit.interrupt);
        throw error;
      }
      fail(error);
    }
  };

  return source as unknown as Callbag<unknown, A>;
}

/** callbag end의 payload. 풀린 값이 undefined면 complete와 구분되지 않으므로 그때만 래퍼를 싣는다. */
function endPayloadOf<E>(error: E | UnknownError): unknown {
  const payload = foreignErrorOf(error);
  return payload === undefined && Exit.isUnknownError(error) ? error : payload;
}
