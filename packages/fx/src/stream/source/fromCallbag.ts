import { Exit, type UnknownError } from '@/core/exit';
import { reportUnhandledError } from '@/core/report';
import { makeSeam } from '@/stream/_deliver';
import { noopTalkback, start } from '@/stream/sink-signal';
import type { Callbag } from '@/stream/source/callbag';
import { Stream } from '@/stream/stream';
import { type Talkback, TalkbackKind } from '@/stream/types';

/**
 * Callbag을 cold Stream으로 흘린다. pull·cancel을 talkback에 직결해 backpressure를 보존하고, end는 payload가 없으면
 * Success, 있으면 Failure(UnknownError)다. 첫 greet만 받아 겹친 greet은 곧바로 end로 닫고, greet 전 data·end와 greet
 * 중 throw는 Failure(UnknownError)로 끝내며, 하류 throw는 외래 callbag으로 돌아가지 않는다.
 *
 * @example
 * ```ts
 * Stream.fromCallbag(someCallbag).map(x => x * 10)
 * ```
 * ```text
 * Stream.fromCallbag(cb):   // callbag 미러
 * --1--2--3--|
 * ```
 */
export function fromCallbag<A>(
  callbag: Callbag<unknown, A>
): Stream<A, UnknownError, never> {
  return Stream.make<A, UnknownError, never>((env, sink) => {
    const seam = makeSeam<A, UnknownError>(sink);
    let upstream: Callbag<unknown, A> | undefined; // 첫 greet의 talkback — 이후 greet은 받지 않는다
    let upstreamEnded = false; // 상류가 end로 끝났거나 이쪽이 end(2)를 보냈다
    let started = false; // 하류에 Start를 보냈다
    let inRunFrame = true; // run 안 — Start 배달 throw를 받을 구독 시작자가 스택에 있다
    let escaping: { readonly error: unknown } | undefined; // greet 뒤 run이 되던질 Start 배달 throw

    // 상류 해제(멱등). Cancel 호출부로는 throw를 전파하고, backstop에서는 Scope가 격리·보고한다.
    const endUpstream = () => {
      if (upstreamEnded || upstream === undefined) return;
      upstreamEnded = true;
      upstream(2);
    };
    const close = () => {
      seam.close();
      endUpstream();
    };
    env.scope.addFinalizer(close);
    if (seam.closed) {
      // 닫힌 scope — handshake만 하고 greet하지 않는다.
      sink(start(noopTalkback));
      return;
    }

    const talkback: Talkback = signal => {
      if (seam.closed) return;
      if (signal === TalkbackKind.Cancel) {
        close();
        return;
      }
      upstream?.(1); // Pull 관통 throw는 봉인하지 않는다 — callbag은 회복 가능하다
    };

    // 받을 호출부가 없는 실패 — 살아 있으면 Failure(UnknownError)로 끝내고 닫혔으면 보고한다.
    const fail = (error: unknown) => {
      if (seam.closed) {
        reportUnhandledError(error);
        return;
      }
      try {
        endUpstream();
      } catch (second) {
        reportUnhandledError(second);
      } finally {
        seam.terminate(Exit.fail(Exit.unknownError(error)));
      }
    };

    const deliverStart = () => {
      started = true;
      try {
        sink(start(talkback));
      } catch (error) {
        if (!inRunFrame) {
          fail(error);
          return;
        }
        // 외래 greet로 내보내지 않는다 — 구독을 접고 greet가 끝난 뒤 run이 되던진다.
        escaping ??= { error };
        seam.close();
        try {
          endUpstream();
        } catch (second) {
          reportUnhandledError(second);
        }
      }
    };

    // greet 전 신호는 handshake 위반이다 — Start를 먼저 보내 fx 프로토콜을 지키고 그 구독을 끝낸다.
    const violate = (type: 1 | 2, payload: unknown) => {
      if (seam.closed) return;
      if (!started) {
        deliverStart();
      }
      fail(
        new TypeError(
          `Stream.fromCallbag: ${type === 1 ? 'data' : 'end'} came before the greet`,
          { cause: payload }
        )
      );
    };

    const consumer = (type: 0 | 1 | 2, payload?: unknown): void => {
      if (type === 0) {
        const greeted = payload as Callbag<unknown, A>;
        if (upstream !== undefined || seam.closed) {
          endExtra(greeted); // 겹치거나 늦은 greet — 그 상류를 바로 닫는다
          return;
        }
        upstream = greeted;
        deliverStart();
        return;
      }
      if (upstream === undefined) {
        violate(type, payload);
        return;
      }
      if (type === 1) {
        seam.push(payload as A);
        return;
      }
      upstreamEnded = true; // 자연 종료 — 하류 정산으로 닫힌 뒤여도 상류에 end(2)를 되보내지 않는다
      if (seam.closed) return;
      seam.terminate(
        payload === undefined
          ? Exit.success
          : Exit.fail(Exit.unknownError(payload))
      );
    };

    try {
      callbag(0, consumer);
    } catch (error) {
      // 여기 닿는 throw는 외래 greet의 것이다 — 하류 배달은 이음매와 Start 표식이 이미 거둔다.
      if (escaping !== undefined) {
        reportUnhandledError(error); // Start 배달 throw가 이긴다
      } else {
        if (!started) {
          deliverStart();
        }
        fail(error);
      }
    } finally {
      inRunFrame = false;
    }
    if (escaping !== undefined) throw escaping.error;
  });
}

// 늦거나 겹친 greet의 talkback 해제 — 보낼 신호가 없으니 throw는 보고한다.
function endExtra<A>(talkback: Callbag<unknown, A>): void {
  try {
    talkback(2);
  } catch (error) {
    reportUnhandledError(error);
  }
}
