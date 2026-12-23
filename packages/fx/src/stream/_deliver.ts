import { Exit, type UnknownError } from '@/core/exit';
import { reportUnhandledError } from '@/core/report';
import {
  push as pushSignal,
  terminate as terminateSignal,
} from '@/stream/sink-signal';
import {
  type Sink,
  type SinkSignal,
  SinkSignalKind,
  type Talkback,
  TalkbackKind,
} from '@/stream/types';

/** fan-out 호출부가 넘기는 생존 판정. deliverAll이 배달 직전과 던진 직후에 묻는다. */
export interface FanOutRegistry<A, E> {
  /** false면 그 sink에는 더 보내지 않는다. 앞 sink의 재진입 종료·형제 Cancel을 여기서 가른다. */
  isLive(target: Sink<A, E>): boolean;
  /**
   * 던진 sink를 목록에서 뗀다. Failure 종료보다 먼저 불러 종료 통지 안의 재진입 배달이 그 sink를
   * 다시 치지 않게 한다. drop은 던지지 않는다 — deliverAll은 drop을 감싸지 않으므로 떼는 중 생긴
   * throw(마지막 구독자 teardown의 상류 Cancel 등)는 registry 구현이 스스로 보고한다.
   */
  drop(target: Sink<A, E>): void;
}

/**
 * 구독자 전원 배달. 하나가 던져도 형제는 받고, 던진 sink만 Failure(UnknownError)로 정산해 뗀다.
 * 호출부로 되던지는 것은 없다 — 생산자 프레임은 그 sink의 오류를 받을 자격이 없다. 배달 직전마다
 * 생존을 다시 보므로 앞 sink의 재진입 terminate·Cancel 뒤에는 보내지 않는다.
 */
export function deliverAll<A, E>(
  targets: ReadonlyArray<Sink<A, E>>,
  signal: SinkSignal<A, E>,
  registry: FanOutRegistry<A, E>
): void {
  for (const target of targets) {
    if (!registry.isLive(target)) continue;
    try {
      target(signal);
    } catch (error) {
      settleThrower(target, signal, error, registry);
    }
  }
}

function settleThrower<A, E>(
  target: Sink<A, E>,
  signal: SinkSignal<A, E>,
  error: unknown,
  registry: FanOutRegistry<A, E>
): void {
  if (signal.tag === SinkSignalKind.Terminate || !registry.isLive(target)) {
    // 종료를 받고 던졌거나 배달 중 스스로 떠났다 — 더 전할 신호가 없다.
    reportUnhandledError(error);
    return;
  }
  registry.drop(target);
  failSink(target, error);
}

/** sink 하나를 Failure(UnknownError)로 끝낸다. 종료 배달 자체의 throw는 보고한다. */
function failSink<A, E>(sink: Sink<A, E>, error: unknown): void {
  try {
    sink(terminateSignal<E>(Exit.fail(Exit.unknownError(error))));
  } catch (second) {
    reportUnhandledError(second);
  }
}

/**
 * 받을 호출부가 없는 Cancel — 늦게 온 Start·쓰지 않을 talkback·실패 정산 중의 상류처럼 뒤에 보낼 신호가 없는
 * 자리에서 보낸다. Start를 배달한 프레임은 그 throw를 받을 자리가 아니므로 훅으로 보고하고 정산을 잇는다.
 * 소비자가 요청한 Cancel(dispose·return()·unsubscribe)은 이것을 쓰지 않고 호출자에게 되던진다.
 */
export function cancelQuietly(talkback: Talkback): void {
  try {
    talkback(TalkbackKind.Cancel);
  } catch (error) {
    reportUnhandledError(error);
  }
}

/**
 * 정리 뒤에 뒤따르는 일(종료 배달·대체 구독)이 남은 자리의 R1 정산. cleanup이 던져도 next를 돌리고, 둘 다
 * 던지면 next 쪽을 되던지고 cleanup 쪽은 보고하며, next만 무사하면 cleanup 쪽을 되던진다. 한 throw가 다른
 * throw를 덮어 사라지지 않는다. 매 종료가 지나는 자리라 input을 넘겨 호출부가 클로저를 만들지 않게 한다.
 */
export function cleanupThen<I>(
  input: I,
  cleanup: (input: I) => void,
  next: (input: I) => void
): void {
  let cleanupFailed = false;
  let cleanupError: unknown;
  try {
    cleanup(input);
  } catch (error) {
    cleanupFailed = true;
    cleanupError = error;
  }
  try {
    next(input);
  } catch (error) {
    if (cleanupFailed) {
      reportUnhandledError(cleanupError);
    }
    throw error;
  }
  if (cleanupFailed) throw cleanupError;
}

/** 호출부 없는 프레임의 하류 접촉면. makeSeam이 만든다. */
export interface Seam<A, E> {
  /** Cancel·scope backstop·자기 종료가 세운 래치. true면 push·terminate는 no-op이다. */
  readonly closed: boolean;
  /** 래치만 세운다 — 신호를 보내지 않는다. Cancel talkback과 scope backstop이 부른다. */
  close(): void;
  /** 값 하나 배달. 관통 throw는 살아 있으면 Failure(UnknownError) 종료, 닫혔으면 보고다. */
  push(value: A): void;
  /** 종료 1회(멱등). 래치를 먼저 세우고 배달하며, 배달이 던지면 보고한다. */
  terminate(exit: Exit<void, E | UnknownError>): void;
}

/**
 * 호출부 없는 프레임(타이머·마이크로태스크·외래 콜백)의 하류 접촉면. push가 던지면 살아 있는 구독은
 * Failure(UnknownError)로 1회 끝내고, 배달 중 Cancel로 이미 닫힌 구독의 throw는 훅으로 보고한다.
 * 삼키는 갈래는 없다. 이음매는 scope를 모른다 — 정산 뒤 scope 해제는 종료를 받은 터미널·부모가 진다.
 */
export function makeSeam<A, E>(sink: Sink<A, E>): Seam<A, E> {
  let closed = false;
  const settle = (exit: Exit<void, E | UnknownError>) => {
    closed = true;
    try {
      sink(terminateSignal<E>(exit));
    } catch (error) {
      reportUnhandledError(error);
    }
  };
  return {
    get closed() {
      return closed;
    },
    close() {
      closed = true;
    },
    push(value) {
      if (closed) return;
      try {
        sink(pushSignal(value));
      } catch (error) {
        if (closed) {
          reportUnhandledError(error);
          return;
        }
        settle(Exit.fail(Exit.unknownError(error)));
      }
    },
    terminate(exit) {
      if (closed) return;
      settle(exit);
    },
  };
}
