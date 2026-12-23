/**
 * Callbag interop 타입 — fromCallbag·toCallbag 공용. type-code로 의미가 갈리는 양방향
 * 핸드셰이크 함수: 0 greet/start(payload=talkback), 1 data/pull, 2 end/cancel.
 *
 * @see {@link https://github.com/callbag/callbag} Callbag 명세.
 */
export interface Callbag<I, O> {
  (type: 0, payload: Callbag<O, I>): void;
  (type: 1, payload?: I): void;
  (type: 2, payload?: unknown): void;
}
