import { Exit } from '@/core/exit';
import { reportUnhandledError, reportUnhandledFailure } from '@/core/report';
import {
  type Observable,
  type ObservableObserver,
  type ObservableSubscription,
  observableSymbol,
} from '@/stream/source/observable';
import type { Stream } from '@/stream/stream';
import { foreignErrorOf } from '@/stream/terminal/_internal';
import { openSubscription } from '@/stream/terminal/subscribe';

/**
 * Stream을 ES Observable로 변환한다. 구독마다 새 cold 구독을 열고 Failure는 error에 원래 throw 값으로,
 * Success·Interrupt는 complete로 낸다. 소비자 콜백의 throw와 error 없는 Failure는 전역 훅으로 보고하고 구독은 잇는다.
 * closed를 노출하는 소비자는 배달마다 확인해 상류를 끊고, Symbol.observable로 self를 노출해 round-trip된다.
 *
 * @example
 * ```ts
 * Stream.of(1, 2, 3).toObservable().subscribe({ next: x => console.log(x) });
 * ```
 */
export function toObservable<A, E>(stream: Stream<A, E, never>): Observable<A> {
  const observable: Observable<A> = {
    subscribe(
      observerOrNext: ObservableObserver<A> | ((value: A) => void),
      error?: (error: unknown) => void,
      complete?: () => void
    ): ObservableSubscription {
      const observer = normalizeObserver(observerOrNext, error, complete);
      let closed = false;

      const subscription = openSubscription(stream, {
        next: value => {
          leaveIfConsumerClosed();
          if (closed) return;
          try {
            observer.next?.(value);
          } catch (consumerError) {
            reportUnhandledError(consumerError);
          }
          leaveIfConsumerClosed();
        },
        // 종료 처리자의 throw는 구독 핵이 보고한다 — next는 던진 뒤에도 closed를 봐야 해서 스스로 보고한다.
        terminate: exit => {
          closed = true;
          if (!Exit.isFailure(exit)) {
            observer.complete?.();
            return;
          }
          const handler = observer.error;
          if (typeof handler !== 'function') {
            reportUnhandledFailure(exit.error);
            return;
          }
          handler.call(observer, foreignErrorOf(exit.error));
        },
      });

      // 소비자가 먼저 떠났다 — 해지를 요청한 호출자가 없다. dispose의 Cancel이 던지면 그 throw는 next 밖으로
      // 나가 구독 핵이 보고한다.
      function leaveIfConsumerClosed(): void {
        if (closed || observer.closed !== true) return;
        closed = true;
        subscription.dispose();
      }

      const handle: ObservableSubscription = {
        get closed() {
          return closed;
        },
        unsubscribe() {
          if (closed) return;
          closed = true;
          subscription.dispose(); // 상류 talkback(Cancel) + scope.close(Interrupt)
        },
      };
      subscription.run();
      return handle;
    },
    // Symbol.observable interop — self를 돌려준다.
    [observableSymbol()]() {
      return observable;
    },
  };

  return observable;
}

/** ES 제안처럼 함수면 positional 콜백을 묶고, 객체가 아니면 빈 observer로 본다. */
function normalizeObserver<A>(
  observerOrNext:
    | ObservableObserver<A>
    | ((value: A) => void)
    | null
    | undefined,
  error: ((error: unknown) => void) | undefined,
  complete: (() => void) | undefined
): ObservableObserver<A> {
  if (typeof observerOrNext === 'function') {
    return { next: observerOrNext, error, complete };
  }
  if (typeof observerOrNext === 'object' && observerOrNext !== null) {
    return observerOrNext;
  }
  return {};
}
