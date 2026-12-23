/**
 * 구독을 받지 않겠다는 거절이다. 터미널의 run 프레임에 닿으면 그 구독의 Failure로 접지 않고, 상류 Cancel과
 * scope 해제(Interrupt) 뒤 구독을 시작한 호출자에게 되던진다. 구독 직전 검사(Signal.transaction의 onSubscribe
 * 등)가 던진다. 이 밖의 throw는 지금처럼 그 구독의 Failure(UnknownError)다.
 *
 * @example
 * ```ts
 * Signal.transaction({
 *   onSubscribe: () => {
 *     if (running) throw new SubscriptionRefusedError('실행 안에서는 구독하지 않는다');
 *   },
 * });
 * ```
 */
export class SubscriptionRefusedError extends Error {
  name = 'SubscriptionRefusedError';
}
