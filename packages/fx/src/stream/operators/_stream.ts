import type { Stream } from '@/stream/stream';

/**
 * 저자 콜백(catch handler·flatMap 계열 f)이 돌려준 값이 run을 가진 Stream인지 본다. 아니면 저자 throw와
 * 같은 축으로 접히게 TypeError를 던진다. stream.ts를 값으로 수입하면 순환이 생겨 instanceof 대신 구조로
 * 본다. owner는 오류 문구의 앞머리다.
 */
export function requireStream<A, E, R>(
  value: Stream<A, E, R>,
  owner: string
): Stream<A, E, R> {
  if (
    typeof value !== 'object' ||
    value === null ||
    typeof (value as { run?: unknown }).run !== 'function'
  ) {
    throw new TypeError(`${owner} must return a Stream`);
  }
  return value;
}
