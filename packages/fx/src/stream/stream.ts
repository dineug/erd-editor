import type { Context } from '@/core/context';
import type { Env } from '@/core/env';
import type { UnknownError } from '@/core/exit';
import type { SpanOptions } from '@/core/tracer';
import type { Wait } from '@/stream/_schedule';
import {
  buffer,
  catchAll,
  catchTag,
  chunk,
  concatMap,
  concurrent,
  debounce,
  delay,
  distinctUntilChanged,
  filter,
  finalize,
  flat,
  flatMap,
  type Group,
  groupBy,
  map,
  mapError,
  scan,
  share,
  skip,
  slice,
  switchMap,
  take,
  takeUntil,
  takeWhile,
  tap,
  throttle,
  type ThrottleConfig,
  withSpan,
} from '@/stream/operators';
import type { TagOf } from '@/stream/operators/catch';
import type { Callbag } from '@/stream/source/callbag';
import type { Observable } from '@/stream/source/observable';
import {
  type Observer,
  subscribe,
  toAsyncIterable,
  toCallbag,
  toObservable,
} from '@/stream/terminal';
import type { Operator, Sink, Source } from '@/stream/types';

export class Stream<A, E, R> {
  private readonly source: Source<A, E, R>;
  /** phantom — R(요구 서비스)은 공변이다. 실행 게이트는 터미널의 this: Stream<A, E, never>가 진다. */
  declare readonly _R: R;

  protected constructor(source: Source<A, E, R>) {
    this.source = source;
  }

  /**
   * Source를 Stream 파사드로 감싸는 유일한 생성자다. 모든 source/operator가 결과 Source를 이걸로
   * 감싸 체이닝 가능한 Stream으로 되돌린다. 클래스 생성자는 protected라 Subject·Signal 구현의 super만
   * 부른다.
   *
   * @example
   * ```ts
   * Stream.make((env, sink) => {
   *   sink(start(noopTalkback));
   *   sink(push(1));
   *   sink(terminate(Exit.success));
   * });
   * ```
   */
  static make<A, E, R>(source: Source<A, E, R>): Stream<A, E, R> {
    const stream = new Stream(source);
    // 동결한 객체는 상태 관리자의 Proxy가 감싸지 않는다 — 감싸면 원본과 신원이 달라진다.
    Object.freeze(stream);
    return stream;
  }

  /**
   * 저수준 구동 — env가 R을 제공해야 한다. 루트 env는 터미널(subscribe 등)이 짓고 R=never 스트림만 받으며,
   * 저작 코드는 받은 env를 그대로 넘긴다. 터미널과 operator·소스 합성이 상류를 이 메서드로 구동한다.
   *
   * @example
   * ```ts
   * const upstream = Stream.of(1, 2, 3);
   * Stream.make<number, never, never>((env, sink) => upstream.run(env, sink)); // 받은 env로 상류를 구동한다
   * ```
   */
  run(env: Env<R>, sink: Sink<A, E>): void {
    this.source(env, sink);
  }

  /**
   * 스트림을 받아 스트림을 내는 함수를 사슬에 끼운다 — 여러 자리에서 쓰는 변환에 이름을 붙일 때 쓴다.
   *
   * @example
   * ```ts
   * const evens = <E, R>(self: Stream<number, E, R>) => self.filter(x => x % 2 === 0);
   * Stream.of(1, 2, 3, 4).through(evens).map(x => x * 10); // 20, 40
   * ```
   */
  through<A2, E2, R2>(
    f: (self: Stream<A, E, R>) => Stream<A2, E2, R2>
  ): Stream<A2, E2, R2> {
    return f(this);
  }

  /**
   * 메서드에 없는 커스텀 operator를 순서대로 적용하는 탈출구(Source → Source 함수를 받는다).
   *
   * @example
   * ```ts
   * Stream.of(1, 2, 3).pipe(Stream.map((x: number) => x + 1), Stream.filter((x: number) => x > 1));
   * ```
   */
  pipe(): Stream<A, E, R>;
  pipe<A1, E1, R1>(op1: Operator<A, E, R, A1, E1, R1>): Stream<A1, E1, R1>;
  pipe<A1, E1, R1, A2, E2, R2>(
    op1: Operator<A, E, R, A1, E1, R1>,
    op2: Operator<A1, E1, R1, A2, E2, R2>
  ): Stream<A2, E2, R2>;
  pipe<A1, E1, R1, A2, E2, R2, A3, E3, R3>(
    op1: Operator<A, E, R, A1, E1, R1>,
    op2: Operator<A1, E1, R1, A2, E2, R2>,
    op3: Operator<A2, E2, R2, A3, E3, R3>
  ): Stream<A3, E3, R3>;
  pipe<A1, E1, R1, A2, E2, R2, A3, E3, R3, A4, E4, R4>(
    op1: Operator<A, E, R, A1, E1, R1>,
    op2: Operator<A1, E1, R1, A2, E2, R2>,
    op3: Operator<A2, E2, R2, A3, E3, R3>,
    op4: Operator<A3, E3, R3, A4, E4, R4>
  ): Stream<A4, E4, R4>;
  pipe<A1, E1, R1, A2, E2, R2, A3, E3, R3, A4, E4, R4, A5, E5, R5>(
    op1: Operator<A, E, R, A1, E1, R1>,
    op2: Operator<A1, E1, R1, A2, E2, R2>,
    op3: Operator<A2, E2, R2, A3, E3, R3>,
    op4: Operator<A3, E3, R3, A4, E4, R4>,
    op5: Operator<A4, E4, R4, A5, E5, R5>
  ): Stream<A5, E5, R5>;
  pipe<A1, E1, R1, A2, E2, R2, A3, E3, R3, A4, E4, R4, A5, E5, R5, A6, E6, R6>(
    op1: Operator<A, E, R, A1, E1, R1>,
    op2: Operator<A1, E1, R1, A2, E2, R2>,
    op3: Operator<A2, E2, R2, A3, E3, R3>,
    op4: Operator<A3, E3, R3, A4, E4, R4>,
    op5: Operator<A4, E4, R4, A5, E5, R5>,
    op6: Operator<A5, E5, R5, A6, E6, R6>
  ): Stream<A6, E6, R6>;
  // prettier-ignore
  pipe<A1, E1, R1, A2, E2, R2, A3, E3, R3, A4, E4, R4, A5, E5, R5, A6, E6, R6, A7, E7, R7>(
    op1: Operator<A, E, R, A1, E1, R1>,
    op2: Operator<A1, E1, R1, A2, E2, R2>,
    op3: Operator<A2, E2, R2, A3, E3, R3>,
    op4: Operator<A3, E3, R3, A4, E4, R4>,
    op5: Operator<A4, E4, R4, A5, E5, R5>,
    op6: Operator<A5, E5, R5, A6, E6, R6>,
    op7: Operator<A6, E6, R6, A7, E7, R7>
  ): Stream<A7, E7, R7>;
  // prettier-ignore
  pipe<A1, E1, R1, A2, E2, R2, A3, E3, R3, A4, E4, R4, A5, E5, R5, A6, E6, R6, A7, E7, R7, A8, E8, R8>(
    op1: Operator<A, E, R, A1, E1, R1>,
    op2: Operator<A1, E1, R1, A2, E2, R2>,
    op3: Operator<A2, E2, R2, A3, E3, R3>,
    op4: Operator<A3, E3, R3, A4, E4, R4>,
    op5: Operator<A4, E4, R4, A5, E5, R5>,
    op6: Operator<A5, E5, R5, A6, E6, R6>,
    op7: Operator<A6, E6, R6, A7, E7, R7>,
    op8: Operator<A7, E7, R7, A8, E8, R8>
  ): Stream<A8, E8, R8>;
  pipe(
    ...operators: Array<Operator<any, any, any, any, any, any>>
  ): Stream<any, any, any> {
    return Stream.make(operators.reduce((src, op) => op(src), this.source));
  }

  /**
   * Failure를 받아 대체 스트림으로 복구한다(에러 채널 소거). handler는 선언된 E 밖의 UnknownError(저자
   * 콜백·이음매의 결함)도 받으므로 필드를 읽기 전에 Exit.isUnknownError로 가른다. Interrupt는 통과하고,
   * 실패한 상류의 scope는 handler 구독 전에 그 Failure로 닫힌다.
   *
   * @example
   * ```ts
   * stream.catchAll(err => Stream.of(Exit.isUnknownError(err) ? 'defect' : 'fallback'));
   * ```
   */
  catchAll<A2, E2, R2>(
    handler: (error: E | UnknownError) => Stream<A2, E2, R2>
  ): Stream<A | A2, E2, R | R2> {
    return Stream.make(catchAll(handler)(this.source));
  }

  /**
   * 특정 _tag 에러만 잡아 복구한다(나머지는 통과). E에 없어도 'UnknownError'를 잡을 수 있다. 태그 매치는
   * 구조 비교라 도메인 값이 같은 태그를 쓰면 함께 잡힌다.
   *
   * @example
   * ```ts
   * stream.catchTag('NotFound', err => Stream.of(defaultValue));
   * ```
   */
  catchTag<const K extends TagOf<E | UnknownError>, A2, E2, R2>(
    tag: K,
    handler: (
      error: Extract<E | UnknownError, { _tag: K }>
    ) => Stream<A2, E2, R2>
  ): Stream<A | A2, Exclude<E, { _tag: K }> | E2, R | R2> {
    return Stream.make(catchTag<K, E, A2, E2, R2>(tag, handler)(this.source));
  }

  /**
   * 소스 값을 모으다 notifier가 emit할 때마다 모인 배열을 방출한다(RxJS buffer — 경계 기반).
   * 빈 윈도우는 []다. 소스가 정상 완료하면 남은 배열을 비었어도 내고 끝내며, notifier의 완료는 무시한다.
   *
   * @example
   * ```ts
   * Stream.interval(50).buffer(Stream.interval(200)); // 200ms 구간 값들의 배열
   * ```
   * ```text
   * source: -1-2-3---4-5-|
   * notif:  ------n-----n
   *         buffer(notifier)
   * result: ------[1,2,3]-([4,5]|)
   * ```
   */
  buffer<S, E2, R2>(notifier: Stream<S, E2, R2>): Stream<A[], E | E2, R | R2> {
    return Stream.make(buffer(notifier)(this.source));
  }

  /**
   * 값을 size개씩 묶어 배열로 흘린다(마지막 묶음은 더 작을 수 있다).
   * size는 1 이상의 정수이고 어기면 생성 시점 RangeError다.
   *
   * @example
   * ```ts
   * Stream.of(1, 2, 3, 4, 5).chunk(2); // [1,2], [3,4], [5]
   * ```
   * ```text
   * source: -1-2-3-4-5---|
   *         chunk(2)
   * result: ---[1,2]-[3,4]-([5]|)
   * ```
   */
  chunk(size: number): Stream<A[], E, R> {
    return Stream.make(chunk(size)(this.source));
  }

  /**
   * inner를 순차로 펼친다(직전 inner 완료 후 다음).
   *
   * @example
   * ```ts
   * Stream.of(1, 2).concatMap(x => Stream.of(x, x));
   * ```
   * ```text
   * source: -1------2------|
   *         concatMap(x => Stream.of(x, x))
   * result: -(1 1)--(2 2)--|
   * ```
   */
  concatMap<B, E2, R2>(
    f: (value: A) => Stream<B, E2, R2>
  ): Stream<B, E | E2, R | R2> {
    return Stream.make(concatMap(f)(this.source));
  }

  /**
   * 상류에 답을 기다리는 pull을 최대 n개 띄워 둔다(순서 비보존). 하류 작업의 동시 수는 제한하지 않는다 — 그것은
   * flatMap의 concurrency다.
   *
   * @example
   * ```ts
   * Stream.fromIterable([1, 2, 3, 4]).concurrent(2);
   * ```
   * ```text
   * source: -1-2-3-4-|
   *         concurrent(2)   (상류로 pull 최대 2개 유지)
   * result: -1-2-3-4-|       (값 보존, 완료 순서 비보존)
   * ```
   */
  concurrent(n: number): Stream<A, E, R> {
    return Stream.make(concurrent(n)(this.source));
  }

  /**
   * 값이 timing(밀리초·microtask 또는 값마다 정하는 함수) 동안 잠잠하면 마지막 값만 흘린다. 완료되면 대기 값을 바로 낸다.
   *
   * @example
   * ```ts
   * Stream.concat(Stream.of(1, 2, 3), Stream.of(4).delay(300)).debounce(100); // 3, 4
   * ```
   * ```text
   * source: -1-2-3------4-|
   *         debounce(100)
   * result: --------3------(4|)
   * ```
   */
  debounce(timing: Wait | ((value: A) => Wait)): Stream<A, E, R> {
    return Stream.make(debounce(timing)(this.source));
  }

  /**
   * 각 값을 wait만큼 늦춘다. 밀리초면 실패는 바로, 완료는 마지막 대기 값 직후에 전하고, microtask는 값·완료·실패를
   * 모두 다음 마이크로태스크로 옮긴다.
   *
   * @example
   * ```ts
   * Stream.of(1, 2, 3).delay(100);
   * ```
   * ```text
   * source: -1-2-3-----|
   *         delay(100)
   * result: ----1-2-(3|)
   * ```
   */
  delay(wait: Wait): Stream<A, E, R> {
    return Stream.make(delay(wait)(this.source));
  }

  /**
   * 바로 앞에 낸 값과 같은 값을 버린다. 처음 값은 늘 낸다. 같음은 equals가 정하고 기본은 Object.is다.
   *
   * @example
   * ```ts
   * Stream.of(1, 1, 2, 2, 1).distinctUntilChanged(); // 1, 2, 1
   * ```
   * ```text
   * source: -1-1-2-2-1-|
   *         distinctUntilChanged()
   * result: -1---2---1-|
   * ```
   */
  distinctUntilChanged(
    equals?: (previous: A, next: A) => boolean
  ): Stream<A, E, R> {
    return Stream.make(distinctUntilChanged(equals)(this.source));
  }

  /**
   * predicate를 통과한 값만 흘린다(타입 가드를 주면 결과 타입을 좁힌다).
   *
   * @example
   * ```ts
   * Stream.of(1, 2, 3, 4).filter(x => x % 2 === 0); // 2, 4
   * ```
   * ```text
   * source: -1-2-3-4-|
   *         filter(x => x % 2 === 0)
   * result: ---2---4-|
   * ```
   */
  filter<B extends A>(refinement: (value: A) => value is B): Stream<B, E, R>;
  filter(predicate: (value: A) => boolean): Stream<A, E, R>;
  filter(predicate: (value: A) => boolean): Stream<A, E, R> {
    return Stream.make(filter(predicate)(this.source));
  }

  /**
   * Iterable 값을 한 단계 평탄화해 개별 값으로 흘린다.
   *
   * @example
   * ```ts
   * Stream.of([1, 2], [3, 4]).flat(); // 1, 2, 3, 4
   * ```
   * ```text
   * source: -[1,2]--[3,4]--|
   *         flat()
   * result: -(1 2)--(3 4)--|
   * ```
   */
  flat<B>(this: Stream<Iterable<B>, E, R>): Stream<B, E, R> {
    return Stream.make(flat()(this.source));
  }

  /**
   * 각 값을 inner 스트림으로 펼쳐 동시 병합(mergeMap). concurrency로 동시 inner 수 제한.
   * concurrency는 1 이상의 정수나 Infinity이고 어기면 생성 시점 RangeError다.
   *
   * @example
   * ```ts
   * Stream.of(1, 2).flatMap(x => Stream.of(x, x * 10));
   * ```
   * ```text
   * source: -1------2------|
   *         flatMap(x => Stream.of(x, x * 10))
   * result: -(1 10)-(2 20)-|
   * ```
   */
  flatMap<B, E2, R2>(
    f: (value: A) => Stream<B, E2, R2>,
    options?: { concurrency?: number }
  ): Stream<B, E | E2, R | R2> {
    return Stream.make(flatMap(f, options)(this.source));
  }

  /**
   * 구독이 완료·실패·취소 어느 쪽으로든 끝나면 f를 한 번 부른다. 사슬 끝에 두면 terminate가 먼저 불린다.
   *
   * @example
   * ```ts
   * drag$.finalize(() => cursor.release()).subscribe(move);
   * ```
   */
  finalize(f: () => void): Stream<A, E, R> {
    return Stream.make(finalize<A>(f)(this.source));
  }

  /**
   * 값을 key(value)로 나눠 키마다 { key, stream } 하나를 낸다. 받는 즉시 stream을 구독해야 첫 값을 받는다.
   *
   * @example
   * ```ts
   * Stream.of('a1', 'b1', 'a2')
   *   .groupBy(x => x[0])
   *   .flatMap(({ key, stream }) => stream.map(x => `${key}:${x}`));
   * ```
   */
  groupBy<K>(key: (value: A) => K): Stream<Group<K, A, E>, E, R> {
    return Stream.make(groupBy(key)(this.source));
  }

  /**
   * 각 값을 f로 변환한다.
   *
   * @example
   * ```ts
   * Stream.of(1, 2, 3).map(x => x * 10); // 10, 20, 30
   * ```
   * ```text
   * source: -1--2--3-|
   *         map(x => x * 10)
   * result: -10-20-30|
   * ```
   */
  map<B>(f: (value: A) => B): Stream<B, E, R> {
    return Stream.make(map(f)(this.source));
  }

  /**
   * Failure의 error를 f로 바꾼다(값·Interrupt·Success는 그대로). f는 선언된 E 밖의 UnknownError도
   * 받는다 — 결함을 보존하려면 Exit.isUnknownError(e)면 e를 그대로 돌려준다. f가 던지면 그 구독은
   * Failure(UnknownError)로 끝나 하류 catchAll이 잡는다.
   *
   * @example
   * ```ts
   * stream.mapError(err => (Exit.isUnknownError(err) ? err : new WrappedError(err)));
   * ```
   */
  mapError<E2>(f: (error: E | UnknownError) => E2): Stream<A, E2, R> {
    return Stream.make(mapError(f)(this.source));
  }

  /**
   * 값마다 부수효과 f를 실행하고 값을 그대로 흘린다(투명 — 디버깅·로깅·tap 용도).
   *
   * @example
   * ```ts
   * Stream.of(1, 2, 3).tap(x => console.log(x));
   * ```
   * ```text
   * source: -1-2-3-|
   *         tap(x => log(x))
   * result: -1-2-3-|
   * ```
   */
  tap(f: (value: A) => void): Stream<A, E, R> {
    return Stream.make(tap(f)(this.source));
  }

  /**
   * R의 서비스 ctx를 value로 해소한다(R에서 ctx의 Context 타입을 Exclude).
   *
   * @example
   * ```ts
   * Stream.fromEffect(Effect.context(Config)).provide(Config, { name: 'a' });
   * ```
   */
  provide<K extends string, T>(
    ctx: Context<K, T>,
    value: NoInfer<T>
  ): Stream<A, E, Exclude<R, Context<K, T>>> {
    return Stream.make(ctx.provide(value)(this.source));
  }

  /**
   * 누적값을 매 값마다 방출한다(reduce의 스트리밍판).
   *
   * @example
   * ```ts
   * Stream.of(1, 2, 3).scan((acc, x) => acc + x, 0); // 1, 3, 6
   * ```
   * ```text
   * source: -1-2-3-|
   *         scan((acc, x) => acc + x, 0)
   * result: -1-3-6-|
   * ```
   */
  scan<B>(f: (acc: B, value: A) => B, seed: B): Stream<B, E, R> {
    return Stream.make(scan(f, seed)(this.source));
  }

  /**
   * cold 소스를 다중 구독자에 멀티캐스트한다(refCount — 첫 구독에 켜고 마지막 해지에 끈다). 상류는
   * R=never여야 한다 — 구독자마다 다른 DI를 한 상류에 줄 수 없으니 share 앞에서 provide한다.
   *
   * @example
   * ```ts
   * const shared = Stream.interval(100).share();
   * ```
   * ```text
   *    Stream.interval(100).share()   (핫 multicast, refCount)
   * A: ^-0-1-2-3-4-...      (A 구독 → 상류 시작)
   * B: ------^-3-4-...      (B 늦게 구독 → 이전 값 못 받음)
   * ```
   */
  share(this: Stream<A, E, never>): Stream<A, E, never> {
    return Stream.make(share()(this.source));
  }

  /**
   * 앞 n개를 버리고 나머지를 흘린다. n은 0 이상의 정수나 Infinity이고 어기면 생성 시점 RangeError다.
   *
   * @example
   * ```ts
   * Stream.of(1, 2, 3, 4).skip(2); // 3, 4
   * ```
   * ```text
   * source: -1-2-3-4-|
   *         skip(2)
   * result: -----3-4-|
   * ```
   */
  skip(n: number): Stream<A, E, R> {
    return Stream.make(skip(n)(this.source));
  }

  /**
   * [start, end) 인덱스 범위의 값만 흘린다. start·end는 0 이상의 정수이고 어기면 생성 시점 RangeError다.
   *
   * @example
   * ```ts
   * Stream.of(1, 2, 3, 4).slice(1, 3); // 2, 3
   * ```
   * ```text
   * source: -1-2-3-4-|
   *         slice(1, 3)
   * result: ---2-(3|)
   * ```
   */
  slice(start: number, end?: number): Stream<A, E, R> {
    return Stream.make(slice(start, end)(this.source));
  }

  /**
   * 새 값이 오면 직전 inner를 취소하고 최신 inner만 유지(switchMap).
   *
   * @example
   * ```ts
   * Stream.of(1, 2).switchMap(x => Stream.interval(100).map(() => x));
   * ```
   * ```text
   * source: -a---------b---------|
   *         switchMap(x => interval(t).map(() => x))
   * result: -a-a-a-----b-b-b-...   (a의 inner는 b 도착 시 취소)
   * ```
   */
  switchMap<B, E2, R2>(
    f: (value: A) => Stream<B, E2, R2>
  ): Stream<B, E | E2, R | R2> {
    return Stream.make(switchMap(f)(this.source));
  }

  /**
   * 앞에서 n개만 흘리고 종료한다. n은 0 이상의 정수나 Infinity이고 어기면 생성 시점 RangeError다.
   *
   * @example
   * ```ts
   * Stream.of(1, 2, 3, 4).take(2); // 1, 2
   * ```
   * ```text
   * source: -1-2-3-4-|
   *         take(2)
   * result: -1-(2|)
   * ```
   */
  take(n: number): Stream<A, E, R> {
    return Stream.make(take(n)(this.source));
  }

  /**
   * notifier가 첫 값을 emit할 때까지 흘리고 종료한다(predicate가 아니라 notifier 기반).
   *
   * @example
   * ```ts
   * Stream.interval(100).takeUntil(Stream.sleep(350)); // 0, 1, 2 후 완료
   * ```
   * ```text
   * source: -0-1-2-3-4-...
   * notif:  -------n
   *         takeUntil(notifier)
   * result: -0-1-2-|
   * ```
   */
  takeUntil<S, E2, R2>(notifier: Stream<S, E2, R2>): Stream<A, E | E2, R | R2> {
    return Stream.make(takeUntil(notifier)(this.source));
  }

  /**
   * predicate가 처음 false가 되기 전까지 흘리고 종료한다(inclusive: true면 그 값까지 포함).
   *
   * @example
   * ```ts
   * Stream.of(1, 2, 3, 1).takeWhile(x => x < 3); // 1, 2
   * ```
   * ```text
   * source: -1-2-3-1-|
   *         takeWhile(x => x < 3)
   * result: -1-2-|
   * ```
   */
  takeWhile(
    predicate: (value: A) => boolean,
    options?: { readonly inclusive?: boolean }
  ): Stream<A, E, R> {
    return Stream.make(takeWhile(predicate, options)(this.source));
  }

  /**
   * timing(밀리초·microtask 또는 값마다 정하는 함수) 윈도우로 값을 솎아낸다. trailing 값이 남은 채 완료되면 윈도우 끝까지
   * 기다려 그 값을 내고 완료한다.
   *
   * @example
   * ```ts
   * Stream.interval(40).throttle(100);
   * ```
   * ```text
   * source: -0-1-2-3-4-5-6-...
   *         throttle(100)
   * result: -0-----3-----6-...
   * ```
   */
  throttle(
    timing: Wait | ((value: A) => Wait),
    config?: ThrottleConfig
  ): Stream<A, E, R> {
    return Stream.make(throttle(timing, config)(this.source));
  }

  /**
   * 구독을 span으로 감싼다 — span은 TracerRef의 Tracer가 만든다(타입에 투명 — A/E/R 불변).
   *
   * @example
   * ```ts
   * Stream.of(1, 2, 3).withSpan('load-user');
   * ```
   */
  withSpan(name: string, options?: SpanOptions): Stream<A, E, R> {
    return Stream.make(withSpan(name, options)(this.source));
  }

  /**
   * 구독을 시작하고 동기로 dispose를 반환한다 — Exit를 그대로 넘기는 fx 안 터미널이고, 외래 출구는 toAsyncIterable·toObservable·toCallbag이다.
   * next로 lockstep pull, 종료는 단일 Exit 채널 terminate. dispose()는 상류를 취소한다(R=never일 때만 호출 가능).
   *
   * @example
   * ```ts
   * const dispose = Stream.of(1, 2, 3).subscribe({ next: x => console.log(x) });
   * ```
   */
  subscribe(
    this: Stream<A, E, never>,
    observer?: Observer<A, E> | ((value: A) => void)
  ): () => void {
    return subscribe(this, observer);
  }

  /**
   * AsyncIterableIterator로 변환한다(for await 소비). next()당 Pull 1개로 backpressure 보존.
   *
   * @example
   * ```ts
   * for await (const x of Stream.of(1, 2, 3).toAsyncIterable()) console.log(x);
   * ```
   */
  toAsyncIterable(this: Stream<A, E, never>): AsyncIterableIterator<A> {
    return toAsyncIterable(this);
  }

  /**
   * Callbag으로 변환한다(fromCallbag의 역).
   *
   * @example
   * ```ts
   * const cb = Stream.of(1, 2, 3).toCallbag();
   * ```
   */
  toCallbag(this: Stream<A, E, never>): Callbag<unknown, A> {
    return toCallbag(this);
  }

  /**
   * ES Observable로 변환한다(fromObservable의 역, Symbol.observable interop 포함).
   *
   * @example
   * ```ts
   * Stream.of(1, 2, 3).toObservable().subscribe({ next: x => console.log(x) });
   * ```
   */
  toObservable(this: Stream<A, E, never>): Observable<A> {
    return toObservable(this);
  }
}
