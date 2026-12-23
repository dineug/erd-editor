import { operator } from '@/stream/operator';

/**
 * 각 Push에서 f(value)로 부수효과를 실행한 뒤 원래 값을 그대로 흘린다(값 변환 없음). 디버깅·로깅·tap 용도.
 * 무영향 프로브가 계약이라 passthrough — 삽입해도 파이프라인의 demand 형태가 바뀌지 않는다.
 * 무영향은 값과 수요에 대한 약속이다 — f가 던지면 스트림은 Failure(UnknownError)로 끝난다.
 *
 * @example
 * ```ts
 * Stream.of(1, 2, 3).tap(x => console.log(x))
 * ```
 * ```text
 * source: -1-2-3-|
 *         tap(x => log(x))
 * result: -1-2-3-|
 * ```
 */
export function tap<A>(f: (value: A) => void) {
  return operator<A, A>(ctx => {
    ctx.subscribe({
      mode: 'passthrough',
      next: value => {
        f(value);
        ctx.push(value);
      },
    });
  });
}
