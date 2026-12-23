import type { Exit, UnknownError } from '@/core/exit';
import {
  type Push,
  SinkSignalKind,
  type Start,
  type Talkback,
  type Terminate,
} from '@/stream/types';

/** 아무것도 하지 않는 talkback — 받기 전 자리를 ?. 분기 없이 채운다. */
export const noopTalkback: Talkback = () => {
  /* noop */
};

/** SinkSignalKind.Start — talkback을 실어 핸드셰이크. */
export function start(talkback: Talkback): Start {
  return {
    tag: SinkSignalKind.Start,
    talkback,
  };
}

/** SinkSignalKind.Push — 하향 값. */
export function push<A>(value: A): Push<A> {
  return {
    tag: SinkSignalKind.Push,
    value,
  };
}

/** SinkSignalKind.Terminate — Exit로 종료. */
export function terminate<E>(exit: Exit<void, E | UnknownError>): Terminate<E> {
  return {
    tag: SinkSignalKind.Terminate,
    exit,
  };
}
