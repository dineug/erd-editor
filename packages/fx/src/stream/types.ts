import type { Env } from '@/core/env';
import type { Exit, UnknownError } from '@/core/exit';

/** SinkSignal.tag의 판별값 — Start·Push·Terminate. 리액티브 Signal과 무관하다. */
export const SinkSignalKind = {
  Start: 0,
  Push: 1,
  Terminate: 2,
} as const;
export type SinkSignalKind =
  (typeof SinkSignalKind)[keyof typeof SinkSignalKind];

/** 업스트림(sink→source) talkback 종류 — Pull 다음 값 요청 / Cancel Interrupt(취소). */
export const TalkbackKind = {
  Pull: 1,
  Cancel: 2,
} as const;
export type TalkbackKind = (typeof TalkbackKind)[keyof typeof TalkbackKind];

/** SinkSignalKind.Start — 핸드셰이크. source가 talkback을 건넨다(A/E에 무관). */
export interface Start {
  readonly tag: typeof SinkSignalKind.Start;
  readonly talkback: Talkback;
}

/** SinkSignalKind.Push — 하향 값. */
export interface Push<A> {
  readonly tag: typeof SinkSignalKind.Push;
  readonly value: A;
}

/**
 * SinkSignalKind.Terminate — Exit로 종료(값은 Push로 흐른다). 저자 콜백의 결함은 선언된 E 밖의
 * UnknownError로 실린다.
 */
export interface Terminate<E> {
  readonly tag: typeof SinkSignalKind.Terminate;
  readonly exit: Exit<void, E | UnknownError>;
}

/** source→sink 단일-인자 시그널(태그드 유니온). 리액티브 Signal(현재값 셀)과 무관한 저수준 프로토콜 타입. */
export type SinkSignal<A, E> = Start | Push<A> | Terminate<E>;

/** sink — source가 보내는 SinkSignal을 받는다(단일 인자). signal.tag로 narrow. */
export type Sink<A, E> = (signal: SinkSignal<A, E>) => void;

/** 상향 채널 — pull(backpressure)과 cancel을 한 채널로 통합(TalkbackKind). */
export interface Talkback {
  (signal: TalkbackKind): void;
}

/**
 * Source — 호출하는 것이 곧 새 구독(cold). per-subscription 상태는 이 함수 안에서 할당한다.
 * R에 공변이다(env가 반공변이라 요구가 적은 소스가 많은 자리에 들어간다).
 */
export type Source<A, E, R> = (env: Env<R>, sink: Sink<A, E>) => void;

/** standalone operator — data-last Source → Source 변환. .pipe로 합성한다. */
export type Operator<A, E, R, B, E2, R2> = (
  source: Source<A, E, R>
) => Source<B, E2, R2>;
