import { Exit, type UnknownError } from '@/core/exit';
import { reportUnhandledError } from '@/core/report';
import { push, start, terminate } from '@/stream/sink-signal';
import { failDefect } from '@/stream/source/fail';
import {
  fromAsyncIterable,
  isAsyncIterable,
} from '@/stream/source/fromAsyncIterable';
import { Stream } from '@/stream/stream';
import { type Talkback, TalkbackKind } from '@/stream/types';

/** Symbol.iterator가 함수인 값인가 — 원시값은 박싱해 본다(문자열도 Iterable이다). */
export function isIterable(value: unknown): value is Iterable<unknown> {
  return value != null && typeof Object(value)[Symbol.iterator] === 'function';
}

/**
 * pullable 소스 — Pull마다 iterator에서 하나씩 emit한다. 동기 재진입 pull은 평탄화해 큰 iterable에서도 스택 안전하다.
 * iterator의 throw(접근자·next·결과 게터)는 Failure(UnknownError)로 끝난다. Iterable이 아니고 AsyncIterable이면
 * fromAsyncIterable로 위임한다(E는 UnknownError). 둘 다 가진 값은 동기 쪽을 쓴다.
 *
 * @example
 * ```ts
 * Stream.fromIterable([1, 2, 3])
 * ```
 * ```text
 * Stream.fromIterable([1, 2, 3]):   // pull당 1개 (lockstep)
 * -1-2-3-|
 * ```
 */
export function fromIterable<A>(iterable: Iterable<A>): Stream<A, never, never>;
export function fromIterable<A>(
  iterable: AsyncIterable<A>
): Stream<A, UnknownError, never>;
export function fromIterable<A>(
  iterable: Iterable<A> | AsyncIterable<A>
): Stream<A, never, never> | Stream<A, UnknownError, never> {
  if (!isIterable(iterable)) {
    if (isAsyncIterable(iterable)) return fromAsyncIterable(iterable);
    throw new TypeError(
      'Stream.fromIterable: the input must be an Iterable or AsyncIterable'
    );
  }
  return Stream.make<A, never, never>((env, sink) => {
    let iterator: Iterator<A>;
    try {
      iterator = iterable[Symbol.iterator]();
    } catch (error) {
      // 접근자는 배달 전 외래 코드다 — next() 실패와 같은 Failure(UnknownError)로 접는다.
      failDefect(sink, error);
      return;
    }
    let closed = false; // 정지 — cancel 수신
    let completed = false; // 종료 신호 발신됨
    let inLoop = false;
    let pullPending = false;
    let stepping = false; // iterator.next 실행 중 — 제너레이터는 그동안 return()을 거부한다
    let returnDeferred = false;

    // 소비자 이탈 정리 — 보낼 신호가 없어 정리 실패는 보고한다. 실행 중이면 다음 정지 지점으로 미룬다.
    const dispose = () => {
      if (stepping) {
        returnDeferred = true;
        return;
      }
      try {
        iterator.return?.();
      } catch (error) {
        reportUnhandledError(error);
      }
    };

    // backstop — talkback(Cancel) 없이 scope만 닫혀도 iterator를 정리한다.
    // return이 없는 iterator(배열 등)에는 달지 마라 — lazy child scope를 헛되이 실체화한다.
    if (typeof iterator.return === 'function') {
      env.scope.addFinalizer(() => {
        if (closed || completed) return;
        closed = true;
        dispose();
      });
    }

    const loop = () => {
      if (inLoop) return; // 진행 중이면 바깥 루프가 플래그를 줍는다.
      inLoop = true;
      // finally로 가드 해제 — 루프를 관통하는 하류 throw(broadcast 소비자 등)에도 영구 latch 방지.
      try {
        while (pullPending && !closed && !completed) {
          pullPending = false;
          let done = false;
          let value!: A;
          stepping = true;
          // iterator 프로토콜 접촉면만 봉인한다 — next()와 done·value 읽기(게터일 수 있다).
          try {
            const result = iterator.next();
            if (result.done === true) {
              done = true;
            } else {
              value = result.value;
            }
          } catch (error) {
            stepping = false;
            returnDeferred = false;
            // 정지 뒤의 throw는 종료 뒤 신호라 버린다. 아니면 이 구독의 Failure다.
            // 던진 iterator는 재개하지 않는다 — 완료된 제너레이터의 done이 실패를 Success로 뒤집는다.
            if (closed) {
              break;
            }
            completed = true;
            sink(terminate(Exit.fail(Exit.unknownError(error))));
            break;
          }
          stepping = false;
          if (closed) {
            // next 실행 중 Cancel·backstop이 왔다 — 값을 배달하지 않고 미룬 정리를 한다.
            if (returnDeferred) {
              returnDeferred = false;
              if (!done) {
                dispose();
              }
            }
            break;
          }
          if (done) {
            completed = true;
            sink(terminate(Exit.success));
            break;
          }
          sink(push(value)); // 동기적으로 talkback(1)을 재진입시킬 수 있다
        }
      } finally {
        inLoop = false;
      }
    };

    const talkback: Talkback = signal => {
      if (closed || completed) return;
      if (signal === TalkbackKind.Cancel) {
        // cancel — 정지 후 정리. scope.close는 creator(터미널/flatMap) 몫.
        // closed를 먼저 세운다: 정리 중 재진입 Pull이 값을 더 내면 떠난 소비자에게 배달된다.
        closed = true;
        dispose();
        return;
      }
      pullPending = true;
      loop();
    };

    sink(start(talkback));
  });
}
