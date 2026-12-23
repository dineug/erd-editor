import { Exit } from '@/core/exit';
import { reportUnhandledError } from '@/core/report';
import { makeSeam } from '@/stream/_deliver';
import { start } from '@/stream/sink-signal';
import { Stream } from '@/stream/stream';
import { type Talkback, TalkbackKind } from '@/stream/types';

/**
 * push를 받아 등록하고 해제 함수를 돌려주는 콜백 API를 스트림으로 올린다. 값은 부르는 즉시 나가고(backpressure 없음)
 * 스스로 완료하지 않는다. 등록이 던지면 Failure(UnknownError)로 끝난다. 등록 중에 하류가 떠나도 해제는 불리고, 그때의
 * throw는 해지를 부른 호출자가 이미 지나가 보고한다.
 *
 * @example
 * ```ts
 * Stream.fromCallback<Action[]>(push => store.subscribe(push));
 * ```
 */
export function fromCallback<A>(
  register: (push: (value: A) => void) => (() => void) | void
): Stream<A, never, never> {
  return Stream.make<A, never, never>((env, sink) => {
    const seam = makeSeam<A, never>(sink);
    let release: (() => void) | void;
    let released = false;
    const stop = () => {
      seam.close();
      if (released || release === undefined) return;
      released = true;
      release();
    };

    const talkback: Talkback = signal => {
      if (signal === TalkbackKind.Cancel) stop();
    };
    sink(start(talkback));
    if (seam.closed) return;
    env.scope.addFinalizer(stop);
    if (seam.closed) return; // 이미 닫힌 scope — 등록하지 않는다
    try {
      release = register(value => seam.push(value));
    } catch (error) {
      if (seam.closed) {
        reportUnhandledError(error);
        return;
      }
      seam.terminate(Exit.fail(Exit.unknownError(error)));
      return;
    }
    if (!seam.closed) return;
    try {
      stop(); // 등록 중에 하류가 떠났다 — 해제 함수를 이제야 받았다
    } catch (error) {
      reportUnhandledError(error);
    }
  });
}
