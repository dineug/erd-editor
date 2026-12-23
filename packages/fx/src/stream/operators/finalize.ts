import { operator } from '@/stream/operator';

/**
 * 구독이 끝나면 f를 한 번 부른다 — 완료·실패·취소를 가리지 않는다. 구독자의 terminate가 먼저 불리고 f가 돈다.
 * 다만 take처럼 상류를 스스로 끊는 연산자의 위쪽에 두면 그 해제가 먼저라 f가 먼저 돈다. f의 throw는 보고만 한다.
 *
 * @example
 * ```ts
 * drag$.finalize(() => cursor.release()).subscribe(move);
 * ```
 * ```text
 * source: -1-2-|
 *         finalize(f)
 * result: -1-2-|      (구독자가 |를 받은 직후 f 호출)
 * ```
 */
export function finalize<A>(f: () => void) {
  return operator<A, A>(ctx => {
    ctx.subscribe({ mode: 'passthrough', next: value => ctx.push(value) });
    return () => f();
  });
}
