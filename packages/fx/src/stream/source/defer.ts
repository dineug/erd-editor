import { requireStream } from '@/stream/operators/_stream';
import { failDefect } from '@/stream/source/fail';
import { Stream } from '@/stream/stream';

/**
 * 구독할 때마다 f로 스트림을 만들어 그것을 흘린다. 전역이나 현재 상태를 구독 시점에 읽어야 할 때 쓴다. f의 throw와
 * Stream이 아닌 반환값은 Failure(UnknownError)라 하류의 catchAll이 잡는다.
 *
 * @example
 * ```ts
 * const keyup$ = Stream.defer(() => Stream.fromEvent(window, 'keyup'));
 * ```
 */
export function defer<A, E, R>(f: () => Stream<A, E, R>): Stream<A, E, R> {
  return Stream.make<A, E, R>((env, sink) => {
    let stream: Stream<A, E, R>;
    try {
      stream = requireStream(f(), 'defer: f');
    } catch (error) {
      failDefect(sink, error); // f만 감싼다 — 만든 스트림의 run throw는 그 스트림의 것이다
      return;
    }
    stream.run(env, sink);
  });
}
