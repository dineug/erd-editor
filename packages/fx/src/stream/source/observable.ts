// Symbol.observable은 표준 lib에 없다 — exported 파일에서 보강한다(번들 d.ts 포함을 위해).
declare global {
  interface SymbolConstructor {
    readonly observable: symbol;
  }
}

/** subscribe가 돌려주는 해제 핸들 — 함수형/객체형(RxJS Subscription) 모두 허용한다. */
export type Unsubscribe = (() => void) | { unsubscribe: () => void };

/** Observable이 구독자에게 통지하는 콜백 묶음(부분 옵저버) — next/error/complete 모두 optional. */
export interface ObservableObserver<A> {
  next?: (value: A) => void;
  error?: (error: unknown) => void;
  complete?: () => void;
  /** 더 받지 않는 구독인지. 동기로 쏟는 생산자가 반복마다 보고 멈출 수 있다(rxjs Subscriber와 같은 자리). */
  readonly closed?: boolean;
}

/** toObservable이 돌려주는 ES Observable 구독 핸들(출력 측) — closed 상태와 멱등 unsubscribe. */
export interface ObservableSubscription {
  /** 구독이 닫혔는지(종료 또는 unsubscribe). */
  closed: boolean;
  /** 구독을 취소한다(상류 talkback(Cancel) + scope 정리). 멱등. */
  unsubscribe(): void;
}

/**
 * .subscribe(observer)를 가진 모든 것(입력 측, 느슨) — RxJS Observable·Subject·zen-observable·커스텀 subscribable.
 * [Symbol.observable]이 있으면 그걸로 정규 Observable을 얻어 구독한다({@link resolveObservable}). fx Stream은
 * 아니다 — 그 subscribe는 fx Observer를 받는다.
 *
 * @see {@link Observable} — 완전한 출력 타입(이쪽이 ObservableLike를 만족한다 → round-trip).
 */
export interface ObservableLike<A> {
  subscribe(observer: ObservableObserver<A>): Unsubscribe;
  [Symbol.observable]?(): ObservableLike<A>;
  /** fx Stream을 타입에서 거른다. fx Stream은 Stream.from이 그대로 돌려준다. */
  readonly run?: never;
}

/**
 * toObservable이 만드는 완전한 ES Observable(출력 측, 정밀) — observer 객체형·positional 콜백형
 * subscribe를 모두 받고 {@link ObservableSubscription}을 돌려준다. [Symbol.observable]로 self를
 * 노출해 fromObservable/RxJS from()이 재인식하게 한다(round-trip).
 *
 * @see {@link https://github.com/tc39/proposal-observable} ES Observable 명세.
 */
export interface Observable<A> {
  subscribe(observer: ObservableObserver<A>): ObservableSubscription;
  subscribe(
    next: (value: A) => void,
    error?: (error: unknown) => void,
    complete?: () => void
  ): ObservableSubscription;
  [Symbol.observable](): Observable<A>;
}

/** Symbol.observable interop 키 — 표준 심볼이 없으면 '@@observable' 문자열로 폴백한다. */
export function observableSymbol(): typeof Symbol.observable {
  return (
    (typeof Symbol === 'function' && Symbol.observable) ||
    ('@@observable' as unknown as typeof Symbol.observable)
  );
}

/** [Symbol.observable]이 있으면 정규 Observable을 얻고, 없으면 입력을 쓴다. subscribe가 없으면 TypeError다. */
export function resolveObservable<A>(
  input: ObservableLike<A>
): ObservableLike<A> {
  const interop = input[observableSymbol()];
  const resolved: ObservableLike<A> | null | undefined =
    typeof interop === 'function' ? interop.call(input) : input;
  if (resolved == null || typeof resolved.subscribe !== 'function') {
    throw new TypeError(
      'Stream.fromObservable: the input, or what its Symbol.observable returns, has no subscribe'
    );
  }
  return resolved;
}
