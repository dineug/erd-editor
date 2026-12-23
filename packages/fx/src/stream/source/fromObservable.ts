import { Exit, type UnknownError } from '@/core/exit';
import { reportUnhandledError } from '@/core/report';
import { makeSeam } from '@/stream/_deliver';
import { start } from '@/stream/sink-signal';
import {
  type ObservableLike,
  type ObservableObserver,
  resolveObservable,
  type Unsubscribe,
} from '@/stream/source/observable';
import { Stream } from '@/stream/stream';
import { type Talkback, TalkbackKind } from '@/stream/types';

/**
 * RxJS Observable(또는 {@link ObservableLike})을 cold Stream으로 흘린다. complete는 Success, error와 setup throw는
 * Failure(UnknownError)이고 하류 throw는 외래 생산자로 돌아가지 않는다. 동기로 쏟는 Observable은 start(subscription)를
 * 주거나 observer.closed를 볼 때만 도중에 끊긴다 — rxjs는 둘 다 안 해 take 뒤에도 생산이 끝까지 돈다.
 *
 * @example
 * ```ts
 * Stream.fromObservable(rxSubject).map(x => x * 10)
 * ```
 * ```text
 * Stream.fromObservable(obs):   // Observable 미러
 * --1--2--3--|
 * ```
 */
export function fromObservable<A>(
  observable: ObservableLike<A>
): Stream<A, UnknownError, never> {
  // 캐스트로 온 fx Stream은 fx Observer를 받아 종료를 잃는다 — 생성 시점에 거부한다.
  if (observable instanceof Stream) {
    throw new TypeError(
      'Stream.fromObservable: an fx Stream is not an Observable; Stream.from returns it as it is'
    );
  }
  return Stream.make<A, UnknownError, never>((env, sink) => {
    const seam = makeSeam<A, UnknownError>(sink);
    let wantUnsubscribe = false; // 해제 의도 — 종료·Cancel·backstop이 세운다. 선 뒤 온 신호는 버린다
    let handle: Unsubscribe | undefined; // start(subscription) 또는 subscribe 반환값
    let tornDown = false;

    const teardownOnce = () => {
      if (tornDown || handle === undefined) return;
      tornDown = true;
      teardown(handle);
    };
    // throw는 호출부가 정한다 — Cancel은 전파, 종료·래치는 보고, backstop은 Scope가 격리·보고.
    const unsubscribe = () => {
      wantUnsubscribe = true;
      teardownOnce();
    };
    env.scope.addFinalizer(() => {
      seam.close();
      unsubscribe();
    });

    // 외래 프레임의 종료 — 받을 호출부가 없으니 해제 throw는 보고하고 종료는 보장한다.
    const finish = (exit: Exit<void, UnknownError>) => {
      if (wantUnsubscribe) return;
      try {
        unsubscribe();
      } catch (error) {
        reportUnhandledError(error);
      } finally {
        seam.terminate(exit);
      }
    };

    const talkback: Talkback = signal => {
      if (signal !== TalkbackKind.Cancel) return; // Pull은 무시한다(listenable)
      seam.close();
      unsubscribe();
    };

    sink(start(talkback)); // 외래 호출 밖에서 보낸다 — 구독 배달 throw는 run 호출부가 받는다
    // 닫힌 scope(backstop이 등록 즉시 돌았다)나 Start 중 동기 Cancel — handshake만 하고 외래 구독은 열지 않는다.
    if (wantUnsubscribe) return;

    const observer: ObservableObserver<A> & {
      start(subscription: Unsubscribe): void;
    } = {
      // 동기 생산자가 반복마다 보면 subscribe 도중에도 멈춘다 — toObservable이 이것을 본다.
      get closed() {
        return wantUnsubscribe || seam.closed;
      },
      // ES 제안 구현은 subscribe 함수보다 먼저 핸들을 준다 — 동기 생산 중 Cancel도 바로 끊는다.
      start: subscription => {
        handle = subscription;
      },
      next: value => {
        if (wantUnsubscribe) return;
        seam.push(value);
      },
      error: error => finish(Exit.fail(Exit.unknownError(error))),
      complete: () => finish(Exit.success),
    };

    try {
      // 하류 배달은 이음매에서 끝난다 — 여기 닿는 throw는 외래 setup(interop·subscribe)의 것뿐이다.
      const returned = resolveObservable(observable).subscribe(observer);
      if (handle === undefined) {
        handle = returned;
      }
    } catch (error) {
      // 이미 끝난 구독(종료·Cancel·하류 정산)에는 전할 곳이 없다.
      if (seam.closed) {
        reportUnhandledError(error);
      } else {
        finish(Exit.fail(Exit.unknownError(error)));
      }
    }
    // subscribe 도중 의도만 섰다 — 늦게 온 핸들을 끊는다. 보낼 신호가 없어 throw는 보고한다.
    if (wantUnsubscribe) {
      try {
        teardownOnce();
      } catch (error) {
        reportUnhandledError(error);
      }
    }
  });
}

function teardown(handle: Unsubscribe): void {
  if (typeof handle === 'function') {
    handle();
  } else if (handle != null && typeof handle.unsubscribe === 'function') {
    handle.unsubscribe();
  }
}
