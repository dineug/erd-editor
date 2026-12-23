import { Exit, type UnknownError } from '@/core/exit';
import { reportUnhandledError } from '@/core/report';
import { makeSeam } from '@/stream/_deliver';
import { start } from '@/stream/sink-signal';
import { failDefect } from '@/stream/source/fail';
import { Stream } from '@/stream/stream';
import { type Talkback, TalkbackKind } from '@/stream/types';

/**
 * Promise를 단발 deferred 값으로 흘리는 async source. 구독마다 make를 불러 새 Promise를 얻는다(cold) —
 * resolve는 push 뒤 Success, reject는 Failure(UnknownError)다. 이미 있는 Promise는 () => p로 넘기고, 그러면
 * 구독끼리 결과를 공유한다. 구독되면 Start 배달이 던지거나 Start 중 취소돼도 처리자를 달아 거절을 소비한다.
 *
 * @example
 * ```ts
 * Stream.fromPromise(() => fetch('/x').then(r => r.json()))
 * ```
 * ```text
 * Stream.fromPromise(() => fetchUser()):
 * ------(a|)   // resolve → 값 1개 후 완료
 * ------#      // reject  → 실패
 * ```
 */
export function fromPromise<A>(
  make: () => PromiseLike<A>
): Stream<A, UnknownError, never> {
  return Stream.make<A, UnknownError, never>((env, sink) => {
    const seam = makeSeam<A, UnknownError>(sink);
    // Pull은 무시한다(단발). Cancel은 결과만 버린다(Promise는 취소 불가 · 역전송 없음).
    const talkback: Talkback = signal => {
      if (signal === TalkbackKind.Cancel) {
        seam.close();
      }
    };
    let started = false;
    // Start 전에 정산한 동기 thenable의 결과다. Start가 던졌으면 꺼내지 않고 버린다.
    // seam이 Start 뒤 첫 종료만 받듯 Start 전에도 먼저 온 정산이 이긴다.
    let early: (() => void) | undefined;
    const settle = (deliver: () => void) => {
      if (started) {
        deliver();
      } else if (early === undefined) {
        early = deliver;
      }
    };
    try {
      // make와 then 접근은 배달 전 저자 구간이라 그 throw는 Failure(UnknownError)로 접는다.
      // 처리자를 Start보다 먼저 단다 — Start 배달이 던지거나 Start 중 취소돼도 거절에 처리자가 있다.
      make().then(
        value =>
          settle(() => {
            seam.push(value);
            seam.terminate(Exit.success);
          }),
        error =>
          settle(() => seam.terminate(Exit.fail(Exit.unknownError(error))))
      );
    } catch (error) {
      if (early === undefined) {
        failDefect(sink, error);
        return;
      }
      reportUnhandledError(error); // 정산한 뒤 던진 동기 thenable — 먼저 온 정산이 이긴다
    }
    sink(start(talkback));
    started = true;
    early?.();
  });
}
