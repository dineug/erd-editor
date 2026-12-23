import type { Env } from '@/core/env';
import { Exit, type UnknownError } from '@/core/exit';
import { reportUnhandledError } from '@/core/report';
import { makeLazyChildScope, type Scope } from '@/core/scope';
import { cancelQuietly } from '@/stream/_deliver';
import {
  noopTalkback,
  push as pushSignal,
  start,
  terminate as terminateSignal,
} from '@/stream/sink-signal';
import type { Stream } from '@/stream/stream';
import {
  type Sink,
  type SinkSignal,
  SinkSignalKind,
  type Source,
  type Talkback,
  TalkbackKind,
} from '@/stream/types';

/** 상류 구독 옵저버 — ctx.subscribe에 넘긴다(setup당 1회). E는 상류 E와 EX의 합이다. */
export interface OperatorObserver<A, E = unknown> {
  /**
   * demand 계약(필수) — 프로토콜 지식 없이 두 질문으로 고른다. 오선택 증상: 1:1을 lockstep에 →
   * concurrent(n) 아래 조용한 값 유실 / drop을 passthrough에 → 파이프라인 정지 / 시간이동을 eager에 →
   * 상류 선소비 폭주.
   *
   * @example
   * ```text
   * Q1. 하류가 당기지 않아도 상류 값을 전부 봐야 하는가? (시간 윈도우 — debounce·throttle·flat형)
   *     → `eager` — 엔진이 상류를 자가구동한다(demand 무시·즉시 push).
   * Q2. 아니라면, next 1회가 하류 값을 몇 개 만드는가?
   *     → 정확히 1개(타이머 뒤라도 됨 — map·scan·delay형) = `passthrough`
   *       하류 Pull을 상류로 그대로 전달한다(다중 outstanding 관통·무버퍼·push 직행).
   *     → 0개나 1개(버림·묶음·조기종료 — filter·take·chunk형) = `relay`
   *       하류 Pull을 상류로 전달하고 push는 직행한다. 값을 내지 않은 next 뒤에는 엔진이 재-pull한다.
   *     → 2개 이상(한 값을 펼침) = `lockstep`
   *       엔진이 demand를 소유한다(버퍼·drain). 배달 중 재진입 push는 바깥 배달이 끝난 뒤에 나간다.
   * ```
   */
  mode: 'lockstep' | 'passthrough' | 'relay' | 'eager';
  /** 상류 값 1개. */
  next: (value: A) => void;
  /** 상류 종료 통지 — 생략 시 기본 동작 = ctx.terminate(exit) 그대로 전달. UnknownError도 올 수 있다. */
  terminate?: (exit: Exit<void, E | UnknownError>) => void;
}

/** 보조 구독 옵저버 — 주류와 달리 하류 demand와 무결합, 값-당-1 pull로 소비. */
export interface SecondaryObserver<S, E2> {
  /** 보조 값 1개. */
  next?: (value: S) => void;
  /**
   * 보조 종료. 생략 시 기본: Failure만 ctx.terminate(exit)로 전파, Success/Interrupt는 무시.
   * E2는 구성 시점에 stream으로 쥐고 있으므로 unknown이 아닌 typed Exit다. UnknownError도 올 수 있다.
   */
  terminate?: (exit: Exit<void, E2 | UnknownError>) => void;
}

/**
 * 저작 컨텍스트 — 방출·종료·상류 등록·보조 구독의 4-표면. E는 상류 E와 EX의 합이고 R은 RX이며, 메서드 문법이라
 * 매개변수가 쌍변으로 재지므로 E는 불변, R은 반공변으로 표기한다. 메서드에서 새는 throw는 하류 배달·상류
 * talkback·보조 구독에서 온 것이라 저자 콜백의 Failure로 접히지 않는다.
 */
export interface OperatorContext<A, B, in out E = never, in R = never> {
  /** 하류로 값 방출 — lockstep이면 demand 버퍼에 태우고, 나머지 세 모드는 즉시 push한다. */
  push(value: B): void;
  /** 종료 — 인자 없으면 Exit.success. 앞서 push한 값은 종료의 종류와 무관하게 하류에 먼저 나간다. */
  terminate(exit?: Exit<void, E | UnknownError>): void;
  /** 상류 구독 등록(Observer). setup당 최대 1회이고 둘째 호출은 TypeError다 — 상류를 열지 않을 setup은 ctx.terminate로 끝낸다. 실제 구동은 setup 반환 후. */
  subscribe(observer: OperatorObserver<A, E>): void;
  /** 보조 스트림 구독(notifier·결합용) — teardown 자동 연동, 반환값 = 개별 조기 해지 핸들(멱등). */
  observe<S, E2 extends E, R2 extends R>(
    stream: Stream<S, E2, R2>,
    observer: SecondaryObserver<S, E2>
  ): () => void;
}

/** 모드 이름 — OperatorObserver.mode의 A-무관 별칭. */
type ModeName = OperatorObserver<never>['mode'];

/** 보조 구독(ctx.observe) 레코드 — 주류와 무관한 notifier·결합 스트림 1개. */
interface Secondary {
  readonly stream: Stream<unknown, unknown, unknown>;
  readonly observer: SecondaryObserver<unknown, unknown>;
  readonly scope: Scope;
  talkback: Talkback | undefined;
  done: boolean;
  subscribed: boolean;
}

/**
 * 모드별 demand 구현의 내부 이음매 — mode가 구현을 고르고 구독당 하나가 래치된다.
 * 타입 파라미터는 인터페이스가 아니라 메서드가 갖는다 — 그래야 구현 넷이 B를 고정하지 않는
 * 모듈 상수가 된다(구독당 엔진 생성 0). 네 상수의 키 순서는 같게 유지하라.
 */
interface ModeEngine {
  /** 저작 방출 1개 — 하류 start 이후에만 불린다. */
  emit<B, E>(st: RunState<B, E>, value: B): void;
  /** 하류 Pull 1개(Cancel은 공유 갈래가 먼저 받는다). */
  onDownstreamPull<B, E>(st: RunState<B, E>): void;
  /** 상류 핸드셰이크 — 구독당 1회. */
  onUpstreamStart<B, E>(st: RunState<B, E>, talkback: Talkback): void;
  /** 상류 Push 1개를 observer.next가 정상 소화한 뒤. */
  onUpstreamValue<B, E>(st: RunState<B, E>): void;
  /** 하류 start 발신 직후 — 구독당 1회. */
  onDownstreamStart<B, E>(st: RunState<B, E>): void;
  /** 입력 종료 뒤 정산 — 종료의 종류와 무관하다. 종료가 승격되면 다시 불린다. */
  onInputDone<B, E>(st: RunState<B, E>): void;
}

/**
 * 구독 상태 — 엔진과 공유 로직이 보는 전부. 필드는 createRun이 한 자리에서 초기화하니 더하거나 지우지 마라(hidden
 * class가 갈린다). 전 구간 재진입이라 가변 필드를 지역 변수·구조분해로 별칭하지 말고 사용 지점마다 st.x로 읽는다.
 * 열 필드의 해제 규율은 서로 다르다 — 같은 모양으로 통일하지 마라.
 *
 * @example
 * ```text
 * | 필드 | 성격 | 해제 |
 * | --- | --- | --- |
 * | `inLoop`·`eagerLoop` | 재진입 가드 | `finally` |
 * | `upstreamPulling` | in-flight 마커 | `catch`에서만(루프 안 `continue`가 같은 자리를 다시 당긴다) |
 * | `eagerPullPending` | 미소화 요청 | `catch`에서 되올린다 |
 * | `demand` | 하류 Pull 카운터 | push가 소비 |
 * | `pendingPulls` | 횟수 보존 큐 | replay가 소비 |
 * | `owed`·`outstanding` | relay의 하류·상류 Pull 수 | 방출과 상류 Push가 각각 줄이고, 관통 throw는 outstanding만 되돌린다 |
 * | `authorDepth` | 저자 콜백 깊이 | 콜백 경계의 두 갈래가 각각 내린다 |
 * | `passing` | ctx 관통 표식 | 콜백 경계가 진입 값으로 되돌린다(되던지는 갈래만 남긴다) |
 * ```
 */
interface RunState<B, E> {
  /** 보조 구독(ctx.observe)에만 쓴다 — 상류는 바깥 env를 좁혀 받는다. */
  readonly env: Env<unknown>;
  /** 하류 sink — E는 출력 채널(E | EX)이다. */
  readonly sink: Sink<B, E>;
  /** 래치된 모드 엔진 — 래치 전 기본값은 미선언과 같은 lockstep이다. */
  engine: ModeEngine;
  cleanupFn: void | (() => void);
  cleanupDone: boolean;
  /** 하류 종료 확정(terminate 발신 또는 하류 Cancel). */
  settled: boolean;
  /** ctx.terminate 호출됨(더 이상 입력 불요). */
  inputDone: boolean;
  pendingExit: Exit<void, unknown>;
  /** sink(start) 발신됨. */
  downstreamStarted: boolean;
  /** 상류 종료/취소됨(더 이상 Pull 금지). */
  upstreamDone: boolean;
  upstreamTalkback: Talkback | undefined;
  /** 방출 대기 FIFO — setup 시점분은 네 모드 공유, 그 뒤는 lockstep demand용. */
  buffer: B[];
  secondaries: Set<Secondary>;
  /** lockstep in-flight 마커 — 세우는 곳은 flush, 푸는 곳은 상류 sink. */
  upstreamPulling: boolean;
  demand: number;
  inLoop: boolean;
  pendingPulls: number;
  /** relay — 하류가 당겼으나 아직 값으로 답하지 않은 Pull 수. */
  owed: number;
  /** relay — 상류에 보냈으나 아직 값이 오지 않은 Pull 수. owed보다 적으면 루프가 채운다. */
  outstanding: number;
  eagerStarted: boolean;
  eagerLoop: boolean;
  eagerPullPending: boolean;
  /** 스택에 있는 이 구독의 저자 콜백(setup 포함) 수 — 0이면 ctx 호출부는 저자 소유 프레임이다. */
  authorDepth: number;
  /** ctx 메서드를 빠져나간 throw의 표식 — 저자 콜백 경계가 이것으로 저자 오류와 가른다. */
  passing: { readonly error: unknown } | undefined;
}

/** 상태 + 저작 옵저버 — A가 나타나는 유일한 층이다(엔진과 공유 로직은 RunState만 본다). */
interface OperatorRun<A, B, E> extends RunState<B, E> {
  observer: OperatorObserver<A> | undefined;
}

/** 구독 상태 생성 — 유일한 자리다. 필드 25개를 전부 여기서 초기화해 shape을 고정한다. */
function createRun<A, B, E>(
  env: Env<unknown>,
  sink: Sink<B, E>
): OperatorRun<A, B, E> {
  return {
    env,
    sink,
    engine: LOCKSTEP_ENGINE,
    observer: undefined,
    cleanupFn: undefined,
    cleanupDone: false,
    settled: false,
    inputDone: false,
    pendingExit: Exit.success,
    downstreamStarted: false,
    upstreamDone: false,
    upstreamTalkback: undefined,
    buffer: [],
    secondaries: new Set(),
    upstreamPulling: false,
    demand: 0,
    inLoop: false,
    pendingPulls: 0,
    owed: 0,
    outstanding: 0,
    eagerStarted: false,
    eagerLoop: false,
    eagerPullPending: false,
    authorDepth: 0,
    passing: undefined,
  };
}

/**
 * setup이 돌려준 cleanup 1회 실행(멱등) — scope backstop과 종료 경로가 공유한다. 어느 경로에서든
 * 보낼 신호가 남지 않은 뒤에 돌므로 그 throw는 호출부로 내보내지 않고 보고한다.
 */
function runCleanup<B, E>(st: RunState<B, E>): void {
  if (st.cleanupDone) return;
  st.cleanupDone = true;
  try {
    st.cleanupFn?.();
  } catch (error) {
    reportUnhandledError(error);
  }
}

/**
 * 하류 종료 확정 — 보조 dispose → terminate 발신 → cleanup 순서(멱등). subscribe는 종료를 알린 뒤 root scope를
 * 닫으므로 그 소비자는 cleanup보다 먼저 종료를 듣는다. 보조 취소 throw는 배달·cleanup 뒤 되던지고, 배달도
 * 던지면 배달 쪽을 되던지고 보조 쪽은 보고한다.
 */
function settle<B, E>(st: RunState<B, E>): void {
  if (st.settled) return;
  st.settled = true;
  // 보조 먼저 — sink(terminate) 전에 재진입 차단. 보조 취소가 던져도 배달과 cleanup은 이어 간다.
  let disposeFailed = false;
  let disposeError: unknown;
  try {
    disposeSecondaries(st);
  } catch (error) {
    disposeFailed = true;
    disposeError = error;
  }
  try {
    // 재브랜딩 — 저자가 만들 수 있는 Failure는 EX와 UnknownError뿐이다(OperatorContext가 묶는다).
    st.sink(terminateSignal(st.pendingExit as Exit<void, E>));
  } catch (error) {
    if (disposeFailed) {
      reportUnhandledError(disposeError);
    }
    runCleanup(st);
    throw error;
  }
  runCleanup(st);
  if (disposeFailed) throw disposeError;
}

/**
 * 저자 콜백의 throw를 실패 종료로 전환한다 — 상류를 먼저 끊은 뒤 실패를 싣고 정산해 앞서 낸 값이 먼저 나간다.
 * Terminate를 보냈거나 취소된 상류에는 Cancel을 다시 보내지 않고, 종료가 확정됐거나 Success 아닌 종료가 실린 뒤의
 * 오류는 보고한다. Pull 프레임을 관통하는 throw는 되던지지만 여기는 흡수한다.
 */
function failFromCallback<B, E>(st: RunState<B, E>, error: unknown): void {
  if (st.settled || (st.inputDone && !Exit.isSuccess(st.pendingExit))) {
    reportUnhandledError(error);
    return;
  }
  st.inputDone = true;
  st.pendingExit = Exit.fail(Exit.unknownError(error));
  // 뒤에 보낼 신호가 남았다(남은 값과 종료 배달) — 상류 Cancel이 던져도 정산은 이어 간다.
  // 나열로 되돌리지 마라: 정산이 통째로 스킵돼 저자 오류가 하류에 영영 안 도달한다.
  cancelThenFinish(st);
}

/** 상류 취소 — 살아있을 때만 1회 보내고 래치한다(이후 Pull 금지). */
function cancelUpstream<B, E>(st: RunState<B, E>): void {
  if (st.upstreamTalkback === undefined || st.upstreamDone) return;
  st.upstreamDone = true;
  st.upstreamTalkback(TalkbackKind.Cancel);
}

/**
 * 저자 콜백 1회 호출 — 저자 자신의 throw만 Failure(UnknownError)로 접는다. ctx 메서드가 표식해 내보낸
 * throw는 그대로 되던져 이 콜백을 부른 프레임의 주인에게 넘긴다. false는 접었다는 뜻이고 호출부는 뒤
 * 정산을 건너뛴다.
 */
function invokeAuthor<T, B, E>(
  st: RunState<B, E>,
  target: object,
  fn: (value: T) => void,
  value: T
): boolean {
  const outer = st.passing;
  st.authorDepth += 1;
  try {
    fn.call(target, value); // 옵저버가 메서드로 정의돼도 this를 잃지 않는다
  } catch (error) {
    st.authorDepth -= 1;
    const passing = st.passing;
    if (
      passing !== outer &&
      passing !== undefined &&
      Object.is(passing.error, error)
    ) {
      throw error;
    }
    st.passing = outer;
    failFromCallback(st, error);
    return false;
  }
  st.authorDepth -= 1;
  // 저자가 ctx throw를 잡아 삼켰으면 표식이 남는다 — 다음 콜백이 그 값을 오인하지 않게 되돌린다.
  st.passing = outer;
  return true;
}

/**
 * ctx 메서드를 빠져나가는 throw의 행방 — 저자 오류가 아니다. 저자 콜백 안이면 표식하고 되던져 그 콜백을
 * 부른 프레임의 주인에게 넘긴다. 저자 소유 프레임(타이머·외부 참조)이면 받을 호출부가 없으므로 살아 있는
 * 구독은 Failure(UnknownError)로 1회 끝내고, 이미 끝났으면 보고한다.
 */
function routeCtxThrow<B, E>(st: RunState<B, E>, error: unknown): void {
  if (st.authorDepth > 0) {
    st.passing = { error };
    throw error;
  }
  // 정산 중 상류 Cancel이나 종료 배달이 다시 던져도 이 프레임 밖으로는 낼 곳이 없다.
  try {
    failFromCallback(st, error);
  } catch (second) {
    reportUnhandledError(second);
  }
}

/**
 * setup 중(모드 선언 전후) 쌓인 방출을 하류 start 직후 태운다 — passthrough·relay·eager 공용.
 * buffer를 모드 사유로 내리지 마라: setup 시점 적재는 네 모드가 같은 배열을 쓴다(증인 없음).
 */
function drainSetupBuffer<B, E>(st: RunState<B, E>): void {
  while (st.buffer.length > 0 && !st.settled) {
    st.sink(pushSignal(st.buffer.shift() as B));
  }
}

/** lockstep demand 엔진 — inLoop 트램펄린으로 동기 재진입(즉시 재-Pull)에도 스택 안전. */
function lockstepFlush<B, E>(st: RunState<B, E>): void {
  if (st.inLoop) return;
  st.inLoop = true;
  // finally로 가드 해제 — 루프를 관통하는 사용자 throw(하류 연산자 등)에도 영구 latch 방지.
  try {
    while (!st.settled) {
      if (st.demand > 0 && st.buffer.length > 0) {
        st.demand -= 1;
        st.sink(pushSignal(st.buffer.shift() as B));
        continue;
      }
      if (st.buffer.length === 0 && st.inputDone) {
        settle(st);
        break;
      }
      if (
        st.demand > 0 &&
        !st.inputDone &&
        !st.upstreamDone &&
        !st.upstreamPulling &&
        st.upstreamTalkback !== undefined
      ) {
        // 마커를 세우는 유일한 자리다 — 푸는 곳은 상류 sink의 Push·Terminate 첫 줄.
        st.upstreamPulling = true;
        try {
          st.upstreamTalkback(TalkbackKind.Pull);
        } catch (error) {
          // 관통 throw는 in-flight 표시만 지우고 통과시킨다 — 상류를 죽이거나 종료를 지어내지 마라.
          // 여기서 잡히는 throw는 상류 Pull 핸들러發이다(형제 구독자 throw는 fan-out이 정산한다).
          // 해제를 finally로 내리지 마라 — 아래 continue가 같은 자리를 다시 당긴다(비동기 상류면 폭주).
          st.upstreamPulling = false;
          throw error;
        }
        continue;
      }
      break;
    }
  } finally {
    st.inLoop = false;
  }
}

/** eager 재-Pull — 동기 상류에서도 재귀 대신 루프로 스택 안전. */
function eagerPull<B, E>(st: RunState<B, E>): void {
  st.eagerPullPending = true;
  if (st.eagerLoop) return;
  st.eagerLoop = true;
  try {
    while (
      st.eagerPullPending &&
      !st.settled &&
      !st.inputDone &&
      !st.upstreamDone &&
      st.upstreamTalkback !== undefined
    ) {
      st.eagerPullPending = false;
      try {
        st.upstreamTalkback(TalkbackKind.Pull);
      } catch (error) {
        // 자가구동의 유일한 재진입 트리거는 상류 Push다 — 관통 throw로 그게 끊기면
        // 소화한 요청을 되돌려 놔야 하류 Pull이 사슬을 다시 이을 수 있다.
        st.eagerPullPending = true;
        throw error;
      }
    }
  } finally {
    st.eagerLoop = false;
  }
}

/**
 * lockstep — 하류 Pull 카운터(demand)와 재진입 가드(inLoop)를 쓴다.
 * in-flight 마커(upstreamPulling)만은 공유다 — 해제 조건이 「상류가 신호를 보냈다」라서다.
 */
const LOCKSTEP_ENGINE: ModeEngine = {
  emit(st, value) {
    st.buffer.push(value);
    lockstepFlush(st);
  },
  onDownstreamPull(st) {
    st.demand += 1;
    lockstepFlush(st);
  },
  onUpstreamStart(st) {
    lockstepFlush(st);
  },
  onUpstreamValue(st) {
    lockstepFlush(st);
  },
  onDownstreamStart() {
    // 버퍼를 여기서 태우지 않는다 — setup 시점 방출도 하류 Pull만큼만 나간다.
  },
  onInputDone(st) {
    if (st.buffer.length === 0) {
      settle(st);
      return;
    }
    // 실패가 실리면 결과는 더 바뀌지 않는다 — 보조를 여기서 놓는다. 종료 배달이 뒤 Pull로 미뤄지므로
    // 그 Cancel의 throw는 보고한다(지금 던지면 남은 값과 실린 종료보다 먼저 호출부에 닿는다).
    if (!Exit.isSuccess(st.pendingExit)) {
      try {
        disposeSecondaries(st);
      } catch (error) {
        reportUnhandledError(error);
      }
    }
    lockstepFlush(st); // 잔여를 demand로 drain한 뒤 settle하는 것은 이 모드뿐이다
  },
};

/**
 * 큐된 하류 Pull을 횟수 그대로 상류에 흘린다 — passthrough의 유일한 수요 통로다.
 * 관통 throw는 그대로 통과시킨다: 던진 Pull은 상류에 도달했으므로 소비된 것이고(감산이 옳다),
 * 남은 큐는 pendingPulls에 그대로 남아 다음 하류 Pull이 이어서 태운다.
 */
function drainPendingPulls<B, E>(st: RunState<B, E>, talkback: Talkback): void {
  while (st.pendingPulls > 0 && !st.settled && !st.upstreamDone) {
    st.pendingPulls -= 1;
    talkback(TalkbackKind.Pull);
  }
}

/** passthrough — 횟수 보존 큐(pendingPulls) 하나뿐이다. 카운터도 가드도 없다(demand는 하류 소유). */
const PASSTHROUGH_ENGINE: ModeEngine = {
  emit(st, value) {
    st.sink(pushSignal(value)); // demand 무검사 직행
  },
  onDownstreamPull(st) {
    // 하류 Pull을 상류로 그대로 전달 — 카운트하지 않아 다중 outstanding이 관통한다.
    if (st.inputDone || st.upstreamDone) return;
    // 이번 Pull도 큐 뒤에 서고 큐째로 소화한다 — 직결로 앞질러 보내면 replay가 중단됐을 때
    // 남은 큐를 볼 사람이 영영 없어져 그 수요가 잠든다(FIFO 보존은 덤이다).
    st.pendingPulls += 1;
    const talkback = st.upstreamTalkback;
    if (talkback === undefined) return; // 상류 handshake 전 — Start에서 횟수 그대로 replay
    drainPendingPulls(st, talkback);
  },
  onUpstreamStart(st, talkback) {
    // 큐된 하류 Pull을 횟수 그대로 replay(다중 outstanding 관통 보존).
    drainPendingPulls(st, talkback);
  },
  onUpstreamValue() {
    // 재-Pull 없음 — demand는 하류 소유다.
  },
  onDownstreamStart(st) {
    drainSetupBuffer(st);
  },
  onInputDone(st) {
    settle(st);
  },
};

/**
 * 답하지 않은 하류 Pull만큼 상류 Pull을 채운다. 동기 상류는 talkback 안에서 값을 되돌려 이 함수에 재진입하므로
 * 바깥 루프 하나가 이어 가 스택이 값 수만큼 깊어지지 않는다.
 */
function relayPull<B, E>(st: RunState<B, E>): void {
  if (st.inLoop) return;
  st.inLoop = true;
  try {
    while (
      st.outstanding < st.owed &&
      !st.settled &&
      !st.inputDone &&
      !st.upstreamDone &&
      st.upstreamTalkback !== undefined
    ) {
      st.outstanding += 1;
      try {
        st.upstreamTalkback(TalkbackKind.Pull);
      } catch (error) {
        // 관통 throw는 못 보낸 셈으로 되돌린다 — 다음 하류 Pull이 다시 채운다.
        if (st.outstanding > 0) {
          st.outstanding -= 1;
        }
        throw error;
      }
    }
  } finally {
    st.inLoop = false;
  }
}

/**
 * relay — 하류 Pull을 owed로 세어 상류에 전하고 push는 바로 배달한다. 값을 버린 next 뒤에는 owed가 남아 relayPull이
 * 다시 당기므로 콜드 상류를 미리 소비하지 않으면서도 멈추지 않는다.
 */
const RELAY_ENGINE: ModeEngine = {
  emit(st, value) {
    if (st.owed > 0) {
      st.owed -= 1;
    }
    st.sink(pushSignal(value)); // demand 무검사 직행 — 재진입 push도 깊이 우선으로 나간다
  },
  onDownstreamPull(st) {
    if (st.inputDone || st.upstreamDone) return;
    st.owed += 1;
    relayPull(st);
  },
  onUpstreamStart(st) {
    relayPull(st);
  },
  onUpstreamValue(st) {
    relayPull(st); // 값을 내지 않은 next면 owed가 남아 다시 당긴다
  },
  onDownstreamStart(st) {
    drainSetupBuffer(st);
  },
  onInputDone(st) {
    settle(st);
  },
};

/**
 * eager — 첫 Pull 래치(eagerStarted)·재진입 가드(eagerLoop)·미소화 요청(eagerPullPending).
 * 셋의 해제 규율이 서로 다르다: 가드는 finally로 내리고 요청은 catch에서 되올린다. 통일하지 마라.
 */
const EAGER_ENGINE: ModeEngine = {
  emit(st, value) {
    st.sink(pushSignal(value)); // demand 무검사 직행
  },
  onDownstreamPull(st) {
    if (!st.eagerStarted) {
      st.eagerStarted = true; // 첫 Pull에서만 상류 구동 시작
      eagerPull(st);
      return;
    }
    // 관통 throw로 멈춘 자가구동만 재개 — 진행 중 재진입은 eagerPull이 자기 가드로 막는다.
    // 게이트는 이 한 항뿐이다: && !eagerLoop를 더하지 마라(사문이라 되돌려도 증인이 없다).
    if (st.eagerPullPending) {
      eagerPull(st);
    }
    // 그 밖의 하류 Pull은 무시 — demand는 eager가 소유하지 않는다.
  },
  onUpstreamStart(st) {
    if (st.eagerStarted) {
      eagerPull(st);
    }
  },
  onUpstreamValue(st) {
    eagerPull(st); // 상류 Push마다 자동 재-Pull
  },
  onDownstreamStart(st) {
    drainSetupBuffer(st);
  },
  onInputDone(st) {
    settle(st);
  },
};

/** 모드 셀렉터 — 미선언(setup terminate 단락)은 lockstep이 받는다. 할당 0(상수 참조). */
function pickEngine(mode: ModeName | undefined): ModeEngine {
  if (mode === 'passthrough') return PASSTHROUGH_ENGINE;
  if (mode === 'relay') return RELAY_ENGINE;
  if (mode === 'eager') return EAGER_ENGINE;
  return LOCKSTEP_ENGINE;
}

/** ctx.push 몸통 — start 전이면 적재, 뒤면 엔진이 배달을 정한다. */
function pushValue<B, E>(st: RunState<B, E>, value: B): void {
  if (st.settled || st.inputDone) return;
  if (!st.downstreamStarted) {
    st.buffer.push(value); // setup 시점 방출 — 모드 무관 적재, 배달은 start 뒤 엔진이 정한다
    return;
  }
  st.engine.emit(st, value);
}

/** ctx.terminate 몸통 — 입력 종료 선언(멱등). 기본값 Exit.success는 호출 표면이 갖는다. */
function terminateInput<B, E>(
  st: RunState<B, E>,
  exit: Exit<void, unknown>
): void {
  if (st.settled) return; // 이미 종료 확정 — 멱등
  if (st.inputDone) {
    // 지연-drain 창(Success 잔여 대기) — 뒤늦은 non-Success는 잃지 않는다. pendingExit를
    // 승격하고 정산을 다시 태운다. 남은 값은 그대로 먼저 나간다.
    if (!Exit.isSuccess(exit) && Exit.isSuccess(st.pendingExit)) {
      st.pendingExit = exit;
      finishInput(st);
    }
    return; // 그 외(멱등 재-terminate)는 no-op
  }
  st.inputDone = true;
  st.pendingExit = exit;
  // 뒤에 정산이 남았다 — 상류 Cancel이 던져도 정산을 잇는다. 나열로 되돌리지 마라.
  cancelThenFinish(st);
}

/**
 * 상류 Cancel 뒤의 입력 종료 정산(R1) — Cancel이 던져도 정산을 잇고, 정산도 던지면 그쪽을 되던지며 Cancel 쪽은
 * 보고한다. Cancel만 던졌으면 종료가 이 프레임에서 나간 뒤 되던진다. Success가 아닌 종료가 실린 채 버퍼가 남아
 * 종료 배달이 뒤 Pull로 미뤄졌으면 보고한다 — 지금 던지면 남은 값과 실린 종료보다 먼저 호출부에 닿는다.
 */
function cancelThenFinish<B, E>(st: RunState<B, E>): void {
  let cancelFailed = false;
  let cancelError: unknown;
  try {
    cancelUpstream(st);
  } catch (error) {
    cancelFailed = true;
    cancelError = error;
  }
  try {
    finishInput(st);
  } catch (error) {
    if (cancelFailed) {
      reportUnhandledError(cancelError);
    }
    throw error;
  }
  if (!cancelFailed) return;
  if (st.settled || Exit.isSuccess(st.pendingExit)) throw cancelError;
  reportUnhandledError(cancelError);
}

/**
 * 입력 종료를 실은 뒤의 정산 — 하류가 Start를 받았으면 정산한다(setup 중이면 드라이버가 start 뒤 정산한다). 남은
 * 버퍼를 어떻게 할지는 종료의 종류와 무관하게 모드가 정한다.
 */
function finishInput<B, E>(st: RunState<B, E>): void {
  if (!st.downstreamStarted || st.settled) return;
  st.engine.onInputDone(st);
}

/**
 * setup throw를 입력 종료로 바꾼다 — 상류·보조를 열기 전이라 드라이버가 start 뒤 그대로 정산한다.
 * setup이 이미 실패 종료를 선언했으면 그 선언을 지키고, 뒤따른 throw는 전할 곳이 없어 보고한다.
 */
function failSetup<B, E>(st: RunState<B, E>, error: unknown): void {
  st.buffer.length = 0;
  if (st.inputDone && !Exit.isSuccess(st.pendingExit)) {
    reportUnhandledError(error);
    return;
  }
  st.inputDone = true;
  st.pendingExit = Exit.fail(Exit.unknownError(error));
}

/** ctx.subscribe 몸통 — 상류 옵저버 등록(setup당 1회). */
function subscribeObserver<A, B, E>(
  st: OperatorRun<A, B, E>,
  obs: OperatorObserver<A>
): void {
  if (st.observer !== undefined) {
    throw new TypeError('operator: ctx.subscribe can be called once per setup');
  }
  st.observer = obs;
}

const noop = (): void => {};

/** ctx.observe 몸통 — 보조 레코드 등록 + (구동 중이면) 즉시 구독. 반환은 개별 해지 핸들. */
function observeStream<B, E, S, E2, R2>(
  st: RunState<B, E>,
  stream: Stream<S, E2, R2>,
  obs: SecondaryObserver<S, E2>
): () => void {
  if (st.settled || st.inputDone) return noop; // 끝난 구독 — 등록도 scope도 만들지 않는다
  const rec: Secondary = {
    stream: stream as Stream<unknown, unknown, unknown>,
    observer: obs as SecondaryObserver<unknown, unknown>,
    scope: makeLazyChildScope(st.env.scope),
    talkback: undefined,
    done: false,
    subscribed: false,
  };
  st.secondaries.add(rec);
  const dispose = () => {
    st.secondaries.delete(rec);
    try {
      cancelSecondary(rec);
    } catch (error) {
      routeCtxThrow(st, error);
    }
  };
  // setup 이후 동적 observe면 즉시 구독(주류 구동 중). run과 Start Pull은
  // 배달 구간이라 저자 오류가 아니다 — 새는 throw는 ctx 관통으로 내보낸다.
  if (st.downstreamStarted) {
    try {
      subscribeSecondary(st, rec);
    } catch (error) {
      routeCtxThrow(st, error);
    }
  }
  return dispose;
}

/** 보조 1개 구독 — 값-당-1 pull(하류 demand 무결합). 이미 구독/종료/settle이면 no-op. */
function subscribeSecondary<B, E>(st: RunState<B, E>, rec: Secondary): void {
  if (rec.subscribed || rec.done || st.settled) return;
  rec.subscribed = true;
  rec.stream.run({ ...st.env, scope: rec.scope }, signal =>
    secondarySink(st, rec, signal)
  );
}

/** 보조 sink — Start에서 talkback 잡고 Pull, Push마다 next 후 재-Pull. 종료는 비대칭 처리. */
function secondarySink<B, E>(
  st: RunState<B, E>,
  rec: Secondary,
  signal: SinkSignal<unknown, unknown>
): void {
  if (signal.tag === SinkSignalKind.Start) {
    if (rec.done || st.settled) {
      // handshake 중 종료 race — 주류와 같은 답이다.
      cancelQuietly(signal.talkback);
      return;
    }
    rec.talkback = signal.talkback;
    rec.talkback(TalkbackKind.Pull);
    return;
  }
  if (rec.done || st.settled) return;
  if (signal.tag === SinkSignalKind.Push) {
    const next = rec.observer.next;
    // 주류(upstreamSink)와 같은 답 — 안 잡으면 notifier 프레임(타이머·Subject push)으로 새어
    // settle·cleanup·scope 해제가 통째로 스킵된다. null도 생략이다(선택 호출과 같은 판정).
    if (next != null && !invokeAuthor(st, rec.observer, next, signal.value)) {
      return;
    }
    if (!rec.done && !st.settled) {
      // 값-당-1 재-Pull. 트램펄린 없음은 의도 — pull-forwarding이라 재진입 평탄화는
      // 소스 소유(passthrough와 동일 원칙). notifier는 hot(Subject/interval)이거나
      // 자체 트램펄린 소스(fromIterable)라 동기 재귀가 실질적으로 없다.
      rec.talkback?.(TalkbackKind.Pull);
    }
    return;
  }
  // Terminate — 보조는 자기 scope를 닫고, 종료는 비대칭 전파.
  rec.done = true;
  st.secondaries.delete(rec);
  rec.scope.close(signal.exit);
  const terminate = rec.observer.terminate;
  // 진리값 판정이다 — 타입 밖 null·false도 생략으로 보고 기본 전파를 탄다.
  if (terminate) {
    invokeAuthor(st, rec.observer, terminate, signal.exit);
  } else if (Exit.isFailure(signal.exit)) {
    terminateInput(st, signal.exit); // 기본: Failure만 전파, Success/Interrupt는 무시
  }
}

/** 보조 1개 해지 — Cancel + scope close(멱등). 개별 핸들과 teardown이 공유한다. */
function cancelSecondary(rec: Secondary): void {
  if (rec.done) return;
  rec.done = true;
  try {
    rec.talkback?.(TalkbackKind.Cancel);
  } finally {
    rec.scope.close(Exit.interrupt); // Cancel 핸들러가 던져도 해제는 finally가 진다
  }
}

/**
 * 살아있는 보조 전부 해지(teardown 통합 경로에서 호출).
 * 하나가 던져도 형제는 완주하고, 첫 throw만 되던지며 나머지는 보고한다.
 */
function disposeSecondaries<B, E>(st: RunState<B, E>): void {
  let failed = false;
  let firstError: unknown;
  for (const rec of st.secondaries) {
    try {
      cancelSecondary(rec);
    } catch (error) {
      if (failed) {
        reportUnhandledError(error);
        continue;
      }
      failed = true;
      firstError = error;
    }
  }
  st.secondaries.clear();
  if (failed) throw firstError;
}

/**
 * 입력 쪽 해제 — 상류 취소와 보조 dispose. 뒤에 보낼 신호가 없는 자리(하류 Cancel·scope 종료)만 부르며,
 * 앞 단계가 던져도 뒤 단계가 돌고 각 throw는 보고한다.
 */
function releaseInputs<B, E>(st: RunState<B, E>): void {
  try {
    cancelUpstream(st);
  } catch (error) {
    reportUnhandledError(error);
  }
  try {
    disposeSecondaries(st);
  } catch (error) {
    reportUnhandledError(error);
  }
}

/**
 * 신호 없는 해제 — 하류 Cancel과 scope backstop이 함께 쓴다. 구독은 하류로 terminate를 보내지 않고 inert가 되며,
 * 이미 settle된 정상 경로의 backstop에는 cleanup만 남는다.
 */
function releaseSubscription<B, E>(st: RunState<B, E>): void {
  if (!st.settled) {
    st.settled = true;
    releaseInputs(st);
  }
  runCleanup(st);
}

/** 하류 talkback 몸통 — Cancel은 공유 teardown, Pull은 엔진이 받는다. */
function downTalkback<B, E>(st: RunState<B, E>, signal: TalkbackKind): void {
  if (st.settled) return;
  if (signal === TalkbackKind.Cancel) {
    releaseSubscription(st);
    return;
  }
  st.engine.onDownstreamPull(st);
}

/** 상류 sink 몸통 — 핸드셰이크·값·종료를 옵저버와 엔진에 나눠 넘긴다. */
function upstreamSink<A, B, E>(
  st: OperatorRun<A, B, E>,
  signal: SinkSignal<A, unknown>
): void {
  if (signal.tag === SinkSignalKind.Start) {
    st.upstreamTalkback = signal.talkback;
    if (st.settled || st.inputDone) {
      st.upstreamDone = true;
      // handshake 중 종료 race.
      cancelQuietly(signal.talkback);
      return;
    }
    st.engine.onUpstreamStart(st, signal.talkback);
    return;
  }
  if (signal.tag === SinkSignalKind.Push) {
    st.upstreamPulling = false; // 조건은 「상류가 신호를 보냈다」 — 드롭되는 Push도 마커를 푼다
    if (st.outstanding > 0) {
      st.outstanding -= 1;
    }
    if (st.settled || st.inputDone || st.upstreamDone) return; // 종료 후 도착 값 드롭
    const observer = st.observer!;
    if (!invokeAuthor(st, observer, observer.next, signal.value)) return;
    st.engine.onUpstreamValue(st);
    return;
  }
  // Terminate — observer.terminate가 있으면 전달 여부는 저자 결정, 없으면 그대로 전파.
  st.upstreamPulling = false;
  if (st.settled || st.inputDone || st.upstreamDone) return;
  st.upstreamDone = true;
  const observer = st.observer!;
  // 진리값 판정이다 — 타입 밖 null·false도 생략으로 보고 기본 전파를 탄다.
  if (observer.terminate) {
    invokeAuthor(st, observer, observer.terminate, signal.exit);
  } else {
    terminateInput(st, signal.exit);
  }
}

/**
 * 저자에게 넘기는 4-표면. 상태를 클로저에 숨겨 저자가 엔진 상태를 직접 만지지 못하게 한다 — OperatorRun을 그대로
 * 넘기면 ctx.settled = true가 가능해진다. 저자가 const { push } = ctx로 분리해 부르도록 넷 다 this를 쓰지 않는다.
 */
function authorContext<A, B, E>(
  run: OperatorRun<A, B, E>
): OperatorContext<A, B, E, unknown> {
  return {
    push(value) {
      try {
        pushValue(run, value);
      } catch (error) {
        routeCtxThrow(run, error);
      }
    },
    terminate(exit = Exit.success) {
      try {
        terminateInput(run, exit);
      } catch (error) {
        routeCtxThrow(run, error);
      }
    },
    subscribe(observer) {
      // 엔진은 상류 exit만 넘긴다 — 저자의 E가 곧 그 상류 E라 소거형 저장이 안전하다.
      subscribeObserver(run, observer as OperatorObserver<A>);
    },
    observe(stream, observer) {
      return observeStream(run, stream, observer);
    },
  };
}

/**
 * 커스텀 operator 저작 헬퍼 — demand 엔진(lockstep·passthrough·relay·eager)·종료 전파·cleanup 규약을 대신 처리한다.
 * setup은 구독당 1회 실행되고 옵셔널 cleanup 함수를 돌려준다. EX/RX는 저자가 더하는 에러·요구 채널(기본 never)이고,
 * setup은 상류 E에 다형이라 상류 종료는 그대로 넘길 수만 있다.
 *
 * @example
 * ```ts
 * const double = Stream.operator<number, number>(ctx => {
 *   ctx.subscribe({ mode: 'passthrough', next: v => ctx.push(v * 2) });
 * });
 * Stream.of(1, 2, 3).pipe(double); // 2, 4, 6
 * ```
 */
export function operator<A, B, EX = never, RX = never>(
  setup: <E>(ctx: OperatorContext<A, B, E | EX, RX>) => void | (() => void)
) {
  return <E, R>(source: Source<A, E, R>): Source<B, E | EX, R | RX> =>
    (env, sink) => {
      // 보조 R2는 observe가 RX 안으로 묶었다 — env가 그 합을 제공하므로 소거형으로 넘긴다.
      const st = createRun<A, B, E | EX>(env as Env<unknown>, sink);

      // backstop을 setup보다 먼저 건다 — 닫힌 scope면 등록이 즉시 발화해 cleanupDone이 선다. 그때는
      // Start만 보내고 setup도 보조도 상류도 열지 않는다(획득한 자원이 해제될 길이 없다).
      env.scope.addFinalizer(() => releaseSubscription(st));
      if (st.cleanupDone) {
        sink(start(noopTalkback));
        return;
      }

      // setup은 배달 깊이 0 구간이다 — push는 적재, observe는 등록, terminate는 유예라 하류·상류가
      // 스택에 오르지 않는다. 그 throw는 저자 오류이므로 start 뒤 Failure(UnknownError)로 끝낸다.
      st.authorDepth += 1;
      try {
        st.cleanupFn = setup<E>(authorContext<A, B, E | EX>(st));
        if (st.observer === undefined && !st.inputDone) {
          throw new TypeError(
            'operator: setup must call ctx.subscribe or ctx.terminate'
          );
        }
      } catch (error) {
        failSetup(st, error);
      } finally {
        st.authorDepth -= 1;
      }

      // 모드 래치 — 가드 뒤·start 앞 한 자리다. start 뒤로 내리면 하류 start 핸들러의 동기 Pull이
      // 아직 래치되지 않은 엔진(기본값 lockstep)을 건드린다. 아래 두 줄과 붙여 두어라.
      st.engine = pickEngine(st.observer?.mode);

      st.downstreamStarted = true;
      sink(start(signal => downTalkback(st, signal)));
      st.engine.onDownstreamStart(st);
      // 등록된 보조를 observe 호출 순서대로 구독한다(주류보다 먼저).
      // 즉시 발화 notifier(takeUntil(of(x)))가 ctx.terminate로 단락해 주류를 아예 구독하지 않는다.
      for (const rec of st.secondaries) {
        if (st.settled || st.inputDone) break;
        subscribeSecondary(st, rec);
      }
      if (st.settled) return;
      if (st.inputDone) {
        // setup 중 terminate 또는 보조 단락 — 상류는 아예 구독하지 않음(take(0) 단락).
        finishInput(st);
        return;
      }
      source(env, signal => upstreamSink(st, signal));
    };
}
