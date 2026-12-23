import { Exit, type UnknownError } from '@/core/exit';
import { reportUnhandledError } from '@/core/report';
import { makeSeam } from '@/stream/_deliver';
import { start, terminate } from '@/stream/sink-signal';
import { failDefect } from '@/stream/source/fail';
import { Stream } from '@/stream/stream';
import { type Talkback, TalkbackKind } from '@/stream/types';

/** Symbol.asyncIterator가 함수인 값인가 — 속성이 있어도 함수가 아니면 아니다. */
export function isAsyncIterable(
  value: unknown
): value is AsyncIterable<unknown> {
  return (
    value != null && typeof Object(value)[Symbol.asyncIterator] === 'function'
  );
}

/**
 * AsyncIterable(또는 bare AsyncIterator)을 pull-구동 async source로 흘린다. fromIterable과 달리 여러 Pull을 동시에
 * 띄워 concurrent에 동시성을 준다(동시 next()를 견뎌야 한다). iterator의 실패(접근자·next 동기 throw·reject·결과
 * 게터)는 Failure(UnknownError)로 끝내고 그 iterator를 정리하지 않는다.
 *
 * @example
 * ```ts
 * Stream.fromAsyncIterable(asyncGen()).take(3)
 * ```
 * ```text
 * Stream.fromAsyncIterable(asyncGen):   // 각 next() await 후 emit
 * --a--b--c--|
 * ```
 */
export function fromAsyncIterable<A>(
  iterable: AsyncIterable<A> | AsyncIterator<A>
): Stream<A, UnknownError, never> {
  return Stream.make<A, UnknownError, never>((env, sink) => {
    let iterator: AsyncIterator<A>;
    try {
      iterator = isAsyncIterable(iterable)
        ? iterable[Symbol.asyncIterator]()
        : iterable;
    } catch (error) {
      // 접근자는 배달 전 외래 코드다 — next() 실패와 같은 Failure(UnknownError)로 접는다.
      failDefect(sink, error);
      return;
    }
    const seam = makeSeam(sink);
    let failed = false; // iterator가 던졌거나 거부했다 — return()으로 다시 만지지 않는다
    let completed = false; // Success를 보냈다
    let released = false;
    let exhausted = false; // iterator가 done을 한 번이라도 돌려줌(더 당기지 않음)
    let outstanding = 0; // in-flight next() 수

    // 소비자 이탈 정리 — 보낼 신호가 없어 정리 실패는 보고한다.
    const release = () => {
      if (released || failed || completed) return;
      released = true;
      try {
        const ret = iterator.return?.();
        if (ret !== undefined) {
          Promise.resolve(ret).then(undefined, reportUnhandledError);
        }
      } catch (error) {
        reportUnhandledError(error);
      }
    };

    const failWith = (error: unknown) => {
      failed = true;
      seam.terminate(Exit.fail(Exit.unknownError(error)));
    };

    // exhausted이고 in-flight가 모두 settle됐을 때만 정상 종료(값 유실 방지).
    const maybeComplete = () => {
      if (seam.closed || !exhausted || outstanding > 0) return;
      completed = true;
      seam.terminate(Exit.success);
    };

    // backstop — talkback(Cancel) 없이 scope만 닫혀도 iterator를 정리한다.
    env.scope.addFinalizer(() => {
      seam.close();
      release();
    });

    const settle = (result: IteratorResult<A>) => {
      outstanding -= 1;
      if (seam.closed) return;
      let done = false;
      let value!: A;
      // 결과 읽기도 iterator 접촉면이다 — 게터·객체 아닌 결과의 throw를 봉인한다.
      try {
        if (result.done === true) {
          done = true;
        } else {
          value = result.value;
        }
      } catch (error) {
        failWith(error);
        return;
      }
      if (done) {
        exhausted = true;
        maybeComplete();
        return;
      }
      seam.push(value);
      maybeComplete(); // 이 값이 마지막 in-flight였고 이미 exhausted면 여기서 종료
    };

    const reject = (error: unknown) => {
      outstanding -= 1;
      if (seam.closed) return;
      failWith(error);
    };

    const talkback: Talkback = signal => {
      if (signal === TalkbackKind.Cancel) {
        // 래치를 정리보다 먼저 세운다 — 정리 중 재진입 Pull이 iterator를 더 당기지 않는다.
        seam.close();
        release();
        return;
      }
      if (seam.closed || exhausted) return;
      outstanding += 1;
      let pending: Promise<IteratorResult<A>>;
      try {
        pending = Promise.resolve(iterator.next());
      } catch (error) {
        outstanding -= 1;
        failed = true;
        seam.close();
        // Pull을 보낸 하류가 이 프레임의 호출부다 — 종료 배달의 throw는 그쪽으로 간다.
        sink(terminate(Exit.fail(Exit.unknownError(error))));
        return;
      }
      pending.then(settle, reject);
    };

    sink(start(talkback));
  });
}
