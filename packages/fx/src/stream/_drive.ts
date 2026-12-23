import type { Env } from '@/core/env';
import { Exit } from '@/core/exit';
import {
  assertNever,
  type EffectInstruction,
  type EmitOf,
  type ErrorOf,
  type StepResult,
} from '@/core/instruction';
import { reportUnhandledError, reportUnhandledFailure } from '@/core/report';
import { makeLazyChildScope } from '@/core/scope';
import { makeSeam } from '@/stream/_deliver';
import {
  push,
  start,
  terminate as terminateSignal,
} from '@/stream/sink-signal';
import { type Sink, type Talkback, TalkbackKind } from '@/stream/types';

/** 완주 중 첫 정리 실패 — 처분(던짐·보고)은 호출부가 정한다. */
export interface GenCleanupFailure {
  readonly error: unknown;
}

/** 정리 중 멈춘 instruction을 실행해 재개값을 고른다. Fail은 보고하고 undefined(단축)를 돌려준다. */
function resumeValueOf<R>(
  instruction: EffectInstruction<any, any, any, any>,
  env: Env<R>
): { readonly value: unknown } | undefined {
  const result: StepResult<unknown> = instruction.exec(env);
  if (result._tag === 'Value') return { value: result.value };
  // 정리 중 push 값은 받을 하류가 없어 버린다 — 본문은 나머지 finally를 이어 간다.
  if (result._tag === 'Emit') return { value: undefined };
  if (result._tag === 'Fail') {
    reportUnhandledFailure(result.error);
    return undefined;
  }
  return assertNever(result);
}

/**
 * 일찍 끝난 gen 본문의 finally를 끝까지 돌린다. 본문이 finally 안 yield에 멈췄으면 그 instruction을 실행한다 —
 * Value·Emit은 재개하고(Emit 값은 버린다), Fail은 보고한 뒤 return()으로, throw도 return()으로 단축한다. 첫
 * throw를 돌려주고 나머지는 보고한다.
 */
export function closeGenIterator<R>(
  iterator: Iterator<any, any, any>,
  env: Env<R>
): GenCleanupFailure | undefined {
  let failure: GenCleanupFailure | undefined;
  const fail = (error: unknown) => {
    if (failure === undefined) {
      failure = { error };
      return;
    }
    reportUnhandledError(error);
  };
  let step: IteratorResult<any, any> | undefined;
  try {
    step = iterator.return?.(undefined);
  } catch (error) {
    fail(error);
    return failure;
  }
  while (step !== undefined && step.done !== true) {
    let resume: { readonly value: unknown } | undefined;
    try {
      resume = resumeValueOf(step.value, env);
    } catch (error) {
      fail(error);
    }
    try {
      step =
        resume !== undefined
          ? iterator.next(resume.value)
          : iterator.return?.(undefined);
    } catch (error) {
      // 재개·단축이 던지면 생성기는 이미 끝났다.
      fail(error);
      return failure;
    }
  }
  return failure;
}

/** closeGenIterator의 비동기 짝 — 호출부가 모두 호출부 없는 프레임이라 실패를 전부 보고하고 거부하지 않는다. */
export async function closeAsyncGenIterator<R>(
  iterator: AsyncIterator<any, any, any>,
  env: Env<R>
): Promise<void> {
  let step: IteratorResult<any, any> | undefined;
  try {
    step = await iterator.return?.(undefined);
  } catch (error) {
    reportUnhandledError(error);
    return;
  }
  while (step !== undefined && step.done !== true) {
    let resume: { readonly value: unknown } | undefined;
    try {
      resume = resumeValueOf(step.value, env);
    } catch (error) {
      reportUnhandledError(error);
    }
    try {
      step = await (resume !== undefined
        ? iterator.next(resume.value)
        : iterator.return?.(undefined));
    } catch (error) {
      reportUnhandledError(error);
      return;
    }
  }
}

/**
 * 동기 인터프리터 — Pull을 inLoop 가드 트램펄린으로 구동해 재진입 Pull에도 스택을 쌓지 않는다. 자기 종료는 body
 * scope, 본문 finally, 하류 종료 순서이고 정리 실패는 Pull 호출부로 던진다. 바깥 종료는 abort, body scope, 본문
 * finally 순서이며 본문이 돌고 있으면 생성기 정리만 다음 정지 지점으로 미룬다.
 */
export function driveSyncGen<Y extends EffectInstruction<any, any, any, any>>(
  env: Env<never>,
  sink: Sink<EmitOf<Y>, ErrorOf<Y>>,
  iterator: Generator<Y, void, any>,
  abort: () => void
): void {
  const scope = makeLazyChildScope(env.scope);
  const childEnv = { ...env, scope };
  let stopped = false; // 본문을 더 재개하지 않는다
  let downstreamClosed = false; // 하류 Cancel — 이후 종료를 보내지 않는다
  let resuming = false; // iterator.next 실행 중 — 그동안 생성기는 return()을 거부한다
  let inLoop = false;
  let pullPending = false;

  // 바깥 종료의 생성기 정리 — 보낼 신호가 없어 정리 실패는 보고한다.
  const closeIterator = () => {
    const failure = closeGenIterator(iterator, childEnv);
    if (failure !== undefined) {
      reportUnhandledError(failure.error);
    }
  };

  const stopFromOutside = (closeBodyScope: boolean) => {
    stopped = true;
    abort();
    if (closeBodyScope) {
      scope.close(Exit.interrupt);
    }
    if (resuming) return; // 본문이 멈추면 advance가 정리한다
    closeIterator();
  };

  // backstop — body scope는 부모 캐스케이드가 실제 exit로 이미 닫았다.
  env.scope.addFinalizer(() => {
    if (stopped) return;
    stopFromOutside(false);
  });

  const finishEarly = (exit: Exit<void, unknown>) => {
    stopped = true;
    scope.close(exit);
    const failure = closeGenIterator(iterator, childEnv);
    if (downstreamClosed) {
      if (failure !== undefined) {
        reportUnhandledError(failure.error);
      }
      return;
    }
    try {
      // finishEarly는 본문 Fail의 오류와 결함을 Exit<void, unknown>으로 함께 받는다 — 신호의 오류 타입으로 되돌린다.
      sink(terminateSignal(exit as Exit<void, ErrorOf<Y>>));
    } catch (error) {
      if (failure !== undefined) {
        reportUnhandledError(failure.error);
      }
      throw error;
    }
    // 종료는 나갔고 호출부(Pull 스택의 터미널)가 있다 — 정리 실패는 거기서 받는다.
    if (failure !== undefined) {
      throw failure.error;
    }
  };

  const advance = () => {
    let input: any = undefined;
    while (!stopped) {
      let step: IteratorResult<Y, void>;
      resuming = true;
      try {
        step = iterator.next(input);
      } catch (error) {
        resuming = false;
        // 정지 뒤 본문 throw는 종료 뒤 신호다 — 생성기는 이미 끝났다.
        if (stopped) return;
        finishEarly(Exit.fail(Exit.unknownError(error)));
        return;
      }
      resuming = false;
      if (stopped) {
        // 본문 실행 중 바깥 종료가 왔다 — 이 걸음은 실행하지 않고 미룬 정리를 한다.
        if (step.done !== true) {
          closeIterator();
        }
        return;
      }
      if (step.done === true) {
        stopped = true;
        scope.close(Exit.success);
        if (!downstreamClosed) {
          sink(terminateSignal(Exit.success));
        }
        return;
      }
      let result: StepResult<any>;
      try {
        result = step.value.exec(childEnv);
      } catch (error) {
        if (stopped) return;
        finishEarly(Exit.fail(Exit.unknownError(error)));
        return;
      }
      if (stopped) return; // exec 안에서 바깥 종료가 왔다
      if (result._tag === 'Emit') {
        sink(push(result.value as EmitOf<Y>));
        return; // 1개 방출 후 다음 Pull까지 정지
      }
      if (result._tag === 'Fail') {
        finishEarly(Exit.fail(result.error));
        return;
      }
      if (result._tag === 'Value') {
        input = result.value;
        continue;
      }
      assertNever(result); // 태그가 늘면 여기가 컴파일 에러로 붉는다
    }
  };

  const drive = () => {
    if (inLoop) return; // 진행 중이면 바깥 루프가 플래그를 줍는다.
    inLoop = true;
    // finally로 가드 해제 — 루프를 관통하는 하류 throw에도 영구 latch를 막는다.
    try {
      while (!stopped && pullPending) {
        pullPending = false;
        advance();
      }
    } finally {
      inLoop = false;
    }
  };

  const talkback: Talkback = signal => {
    if (signal === TalkbackKind.Cancel) {
      downstreamClosed = true;
      if (stopped) return;
      stopFromOutside(true);
      return;
    }
    if (stopped) return;
    pullPending = true;
    drive();
  };

  sink(start(talkback));
}

/**
 * 비동기 인터프리터 — await iterator.next()로 본문 await를 진행하고 pending으로 N pull = N emit를
 * 보장한다. 하류 접촉면은 makeSeam이다. 자기 종료는 본문 finally가 끝난 뒤 하류에 알리고, 바깥
 * 종료는 기다리지 않는다(abort, body scope, 본문 finally 순서).
 */
export function driveAsyncGen<Y extends EffectInstruction<any, any, any, any>>(
  env: Env<never>,
  sink: Sink<EmitOf<Y>, ErrorOf<Y>>,
  iterator: AsyncGenerator<Y, void, any>,
  abort: () => void
): void {
  const scope = makeLazyChildScope(env.scope);
  const childEnv = { ...env, scope };
  const seam = makeSeam(sink);
  let stopped = false;
  let running = false;
  let pending = 0;

  const stopFromOutside = (closeBodyScope: boolean) => {
    stopped = true;
    abort();
    if (closeBodyScope) {
      scope.close(Exit.interrupt);
    }
    void closeAsyncGenIterator(iterator, childEnv);
  };

  // backstop — 이음매 정산 뒤 생성기 정리도 여기서 한다(터미널이 Failure를 받고 scope를 닫는다).
  env.scope.addFinalizer(() => {
    seam.close();
    if (stopped) return;
    stopFromOutside(false);
  });

  const finishEarly = async (exit: Exit<void, unknown>) => {
    stopped = true;
    scope.close(exit);
    await closeAsyncGenIterator(iterator, childEnv);
    // finishEarly는 본문 Fail의 오류와 결함을 Exit<void, unknown>으로 함께 받는다 — 신호의 오류 타입으로 되돌린다.
    seam.terminate(exit as Exit<void, ErrorOf<Y>>);
  };

  const advance = async () => {
    if (running) return;
    running = true;
    let input: any = undefined;
    try {
      // 이음매가 닫히면(Cancel 또는 배달 throw의 정산) 남은 수요로 본문을 더 진행하지 않는다.
      while (pending > 0 && !stopped && !seam.closed) {
        pending -= 1;
        // Emit 1개가 나올 때까지 진행(값-op는 즉시 재개, await는 본문이 처리).
        while (!stopped) {
          let step: IteratorResult<Y, void>;
          try {
            step = await iterator.next(input);
          } catch (error) {
            // 정지 뒤 본문 throw(abort로 끊긴 await 포함)는 종료 뒤 신호다.
            if (stopped) return;
            stopped = true;
            const exit = Exit.fail(Exit.unknownError(error));
            scope.close(exit);
            seam.terminate(exit);
            return;
          }
          if (stopped) return;
          input = undefined;
          if (step.done === true) {
            stopped = true;
            scope.close(Exit.success);
            seam.terminate(Exit.success);
            return;
          }
          let result: StepResult<any>;
          try {
            result = step.value.exec(childEnv);
          } catch (error) {
            if (stopped) return;
            await finishEarly(Exit.fail(Exit.unknownError(error)));
            return;
          }
          if (stopped) return; // exec 안에서 바깥 종료가 왔다
          if (result._tag === 'Emit') {
            seam.push(result.value as EmitOf<Y>);
            break; // 1개 방출 후 바깥 while(남은 pending 처리)
          }
          if (result._tag === 'Fail') {
            await finishEarly(Exit.fail(result.error));
            return;
          }
          if (result._tag === 'Value') {
            input = result.value;
            continue;
          }
          assertNever(result); // 태그가 늘면 여기가 컴파일 에러로 붉는다
        }
      }
    } finally {
      running = false;
    }
  };

  const talkback: Talkback = signal => {
    if (signal === TalkbackKind.Cancel) {
      seam.close();
      if (stopped) return;
      stopFromOutside(true);
      return;
    }
    if (stopped || seam.closed) return;
    pending += 1;
    void advance();
  };

  sink(start(talkback));
}
