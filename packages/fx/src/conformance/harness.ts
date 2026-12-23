import * as rx from 'rxjs';
import { vi } from 'vite-plus/test';

import { setUnhandledErrorHook } from '@/core/report';
import { Exit, Stream, Subject } from '@/index';
import { messageOf } from '@/test-utils';

/** 대본이 쥐는 손잡이 — 같은 대본이 rxjs와 fx에 한 번씩 돈다. */
export interface Probe {
  /** 입력 스트림 i에 값을 흘린다. */
  next(value: unknown, i?: number): void;
  complete(i?: number): void;
  error(error: unknown, i?: number): void;
  /** 기록에 표식을 남긴다 — 동기·비동기 경계를 드러낼 때 쓴다. */
  mark(label: string): void;
  /** 가짜 시계를 ms만큼 돌린다. 그 사이의 마이크로태스크도 비운다. */
  advance(ms: number): Promise<void>;
  /** 타이머는 두고 마이크로태스크만 비운다. */
  microtasks(): Promise<void>;
  unsubscribe(): void;
  /** 같은 결과 스트림을 한 번 더 구독한다. 기록에는 접두사가 붙는다. */
  subscribeAgain(prefix: string): () => void;
}

export interface Scenario {
  /** 입력 스트림 수. 기본 1. */
  readonly inputs?: number;
  readonly rx: (...inputs: rx.Observable<any>[]) => rx.Observable<any>;
  readonly fx: (
    ...inputs: Stream<any, any, never>[]
  ) => Stream<any, any, never>;
  readonly script: (probe: Probe) => void | Promise<void>;
  /** 구독자의 next가 값을 적은 뒤 할 일 — 던지거나 재진입하거나 떠난다. */
  readonly onNext?: (value: any, probe: Probe) => void;
  /** 구독자가 error 처리자를 갖는가. 기본 true. */
  readonly handlesError?: boolean;
}

export interface Trace {
  /** 도착 순서대로 적은 값·종료·표식. */
  readonly log: unknown[];
  /** 처리할 곳이 없어 전역 훅으로 간 오류. */
  readonly reported: unknown[];
}

/** 값이 at이면 던지고 아니면 그대로 돌려주는 콜백. 연산자 콜백과 구독자의 next에 함께 쓴다. */
export const boomOn =
  (at: unknown) =>
  <T>(value: T): T => {
    if (value === at) throw new Error('boom');
    return value;
  };

/** rxjs가 전역으로 보고하는 오류를 reported에 모은다. 돌려준 함수가 원래 훅을 되돌린다. */
export function collectRxErrors(reported: unknown[]): () => void {
  const previous = rx.config.onUnhandledError;
  rx.config.onUnhandledError = error => void reported.push(messageOf(error));
  return () => {
    rx.config.onUnhandledError = previous;
  };
}

interface Side {
  push(value: unknown, i: number): void;
  complete(i: number): void;
  error(error: unknown, i: number): void;
  subscribe(prefix: string): () => void;
}

async function play(
  scenario: Scenario,
  trace: Trace,
  makeSide: (onNext: (value: unknown) => void) => Side
): Promise<void> {
  vi.useFakeTimers();
  try {
    const seat: { leave?: () => void; left: boolean } = { left: false };
    const probe: Probe = {
      next: (value, i = 0) => side.push(value, i),
      complete: (i = 0) => side.complete(i),
      error: (error, i = 0) => side.error(error, i),
      mark: label => void trace.log.push(`-- ${label}`),
      advance: async ms => {
        await vi.advanceTimersByTimeAsync(ms);
      },
      microtasks: async () => {
        for (let turn = 0; turn < 10; turn++) await Promise.resolve();
      },
      unsubscribe: () => {
        seat.left = true;
        seat.leave?.();
      },
      subscribeAgain: prefix => side.subscribe(prefix),
    };
    const side = makeSide(value => scenario.onNext?.(value, probe));
    seat.leave = side.subscribe('');
    if (seat.left) seat.leave(); // 구독 중에 떠났다
    await scenario.script(probe);
    await probe.microtasks();
    await vi.advanceTimersByTimeAsync(1); // rxjs의 보고는 지연 없는 setTimeout으로 온다
  } finally {
    vi.useRealTimers();
  }
}

async function playRx(scenario: Scenario): Promise<Trace> {
  const trace: Trace = { log: [], reported: [] };
  const restore = collectRxErrors(trace.reported);
  try {
    await play(scenario, trace, onNext => {
      const inputs = Array.from(
        { length: scenario.inputs ?? 1 },
        () => new rx.Subject<unknown>()
      );
      const result = scenario.rx(...inputs);
      return {
        push: (value, i) => inputs[i]!.next(value),
        complete: i => inputs[i]!.complete(),
        error: (error, i) => inputs[i]!.error(error),
        subscribe: prefix => {
          const subscription = result.subscribe({
            next: value => {
              trace.log.push(prefix === '' ? value : [prefix, value]);
              onNext(value);
            },
            complete: () => void trace.log.push(`${prefix}complete`),
            ...(scenario.handlesError === false
              ? {}
              : {
                  error: (error: unknown) =>
                    void trace.log.push(`${prefix}error: ${messageOf(error)}`),
                }),
          });
          return () => subscription.unsubscribe();
        },
      };
    });
  } finally {
    restore();
  }
  return trace;
}

async function playFx(scenario: Scenario): Promise<Trace> {
  const trace: Trace = { log: [], reported: [] };
  const restore = setUnhandledErrorHook(
    error => void trace.reported.push(messageOf(error))
  );
  try {
    await play(scenario, trace, onNext => {
      const inputs = Array.from({ length: scenario.inputs ?? 1 }, () =>
        Subject.make<unknown, unknown>()
      );
      const result = scenario.fx(...inputs);
      return {
        push: (value, i) => inputs[i]!.push(value),
        complete: i => inputs[i]!.terminate(Exit.success),
        error: (error, i) => inputs[i]!.terminate(Exit.fail(error)),
        subscribe: prefix =>
          result.subscribe({
            next: value => {
              trace.log.push(prefix === '' ? value : [prefix, value]);
              onNext(value);
            },
            // terminate가 있으면 실패도 거기로 온다 — 처리자 부재를 보는 대본은 종료를 적지 않는다.
            ...(scenario.handlesError === false
              ? {}
              : {
                  terminate: exit => {
                    if (Exit.isSuccess(exit)) {
                      trace.log.push(`${prefix}complete`);
                    } else if (Exit.isFailure(exit)) {
                      const { error } = exit;
                      const raw = Exit.isUnknownError(error)
                        ? error.defect
                        : error;
                      trace.log.push(`${prefix}error: ${messageOf(raw)}`);
                    }
                  },
                }),
          }),
      };
    });
  } finally {
    restore();
  }
  return trace;
}

/**
 * 같은 대본을 rxjs와 fx에 차례로 돌려 두 기록을 돌려준다. 대조 스펙은 둘을 toEqual로 단정하고, 대본이 헛돌지
 * 않았음을 보이려고 rxjs 쪽 기록의 리터럴도 함께 단정한다. 의도한 차이만 두 리터럴로 적는다.
 *
 * @example
 * ```ts
 * const { rxjs, fx } = await runBoth({
 *   rx: a => a.pipe(rx.filter(x => x > 1)),
 *   fx: a => a.filter(x => x > 1),
 *   script: p => { p.next(1); p.next(2); },
 * });
 * expect(fx).toEqual(rxjs);
 * expect(rxjs.log).toEqual([2]);
 * ```
 */
export async function runBoth(
  scenario: Scenario
): Promise<{ readonly rxjs: Trace; readonly fx: Trace }> {
  return { rxjs: await playRx(scenario), fx: await playFx(scenario) };
}
