import type { UnknownError } from '@/core/exit';
import {
  fromAsyncIterable,
  isAsyncIterable,
} from '@/stream/source/fromAsyncIterable';
import { fromIterable, isIterable } from '@/stream/source/fromIterable';
import { fromObservable } from '@/stream/source/fromObservable';
import { fromPromise } from '@/stream/source/fromPromise';
import {
  type ObservableLike,
  observableSymbol,
} from '@/stream/source/observable';
import { Stream } from '@/stream/stream';

/** Symbol.observable 키나 subscribe가 함수인 값인가 — 판별만 하고 해석·검증은 fromObservable이 한다. */
function isObservableLike(value: unknown): value is ObservableLike<unknown> {
  if (value == null) return false;
  const candidate = Object(value) as Record<PropertyKey, unknown>;
  return (
    typeof candidate[observableSymbol()] === 'function' ||
    typeof candidate.subscribe === 'function'
  );
}

/** then이 함수인 값인가. */
function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    value != null &&
    typeof (Object(value) as { then?: unknown }).then === 'function'
  );
}

/**
 * 입력 종류를 런타임 감지해 알맞은 소스로 위임한다(RxJS from 류). fx Stream은 그대로 돌려주고, 그 밖은 키가 함수인지로
 * Observable → Promise → Iterable → AsyncIterable 순으로 판별해 {@link fromObservable}·{@link fromPromise}·
 * {@link fromIterable}·{@link fromAsyncIterable}에 위임하며 어느 것도 아니면 TypeError다. Promise 입력은 결과를 공유한다(hot).
 *
 * @example
 * ```ts
 * Stream.from([1, 2, 3]); // fromIterable → Stream<number, never, never>
 * Stream.from(fetch('/x')); // fromPromise → Stream<Response, UnknownError, never>
 * Stream.from(rxSubject); // fromObservable → Stream<A, UnknownError, never>
 * Stream.from(Stream.of(1)); // 그대로 → Stream<number, never, never>
 * ```
 * ```text
 * Stream.from([1, 2, 3]):   // Iterable → 동기 emit (Promise/Observable은 해당 소스로 dispatch)
 * (1 2 3)|
 * ```
 */
export function from<A, E, R>(input: Stream<A, E, R>): Stream<A, E, R>;
export function from<A>(
  input: ObservableLike<A>
): Stream<A, UnknownError, never>;
export function from<A>(input: Promise<A>): Stream<A, UnknownError, never>;
export function from<A>(
  input: AsyncIterable<A>
): Stream<A, UnknownError, never>;
export function from<A>(input: Iterable<A>): Stream<A, never, never>;
export function from<A, E, R>(
  input:
    | Stream<A, E, R>
    | Iterable<A>
    | AsyncIterable<A>
    | ObservableLike<A>
    | Promise<A>
): Stream<A, E, R> | Stream<A, never, never> | Stream<A, UnknownError, never> {
  // fx Stream의 subscribe는 ES observer를 받지 않아 Observable 분기로 보내면 종료를 잃는다(RxJS from의 Own 분기).
  if (input instanceof Stream) return input;
  if (isObservableLike(input)) {
    return fromObservable(input);
  }
  if (isPromiseLike(input)) {
    return fromPromise(() => input);
  }
  if (isIterable(input)) {
    return fromIterable(input);
  }
  if (isAsyncIterable(input)) {
    return fromAsyncIterable(input);
  }
  throw new TypeError(
    'Stream.from: the input must be a Stream, Iterable, AsyncIterable, Observable or Promise'
  );
}
