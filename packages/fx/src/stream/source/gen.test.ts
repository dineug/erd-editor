import { describe, expect, it, vi } from 'vite-plus/test';

import { makeRootEnv } from '@/core/env';
import { Exit, type UnknownError } from '@/core/exit';
import type { EffectInstruction } from '@/core/instruction';
import { Effect } from '@/effect';
import { Stream } from '@/stream';
import { noopTalkback } from '@/stream/sink-signal';
import type { Callbag } from '@/stream/source/callbag';
import { Subject } from '@/stream/subject';
import {
  type Sink,
  SinkSignalKind,
  type Talkback,
  TalkbackKind,
} from '@/stream/types';
import {
  callbagConsumer,
  captureRejections,
  captureUnhandled,
  collect,
  defectOf,
  describeExit,
  drive,
  messagesOf,
  recordSignals,
} from '@/test-utils';

describe('stream 빌더 (sync, backpressure)', () => {
  it('next로 값을 방출하고 완료한다', () => {
    const { exit, values } = collect(
      Stream.gen(function* () {
        yield* Stream.emit(1);
        yield* Stream.emit(2);
        yield* Stream.emit(3);
      })
    );
    expect(values).toEqual([1, 2, 3]);
    expect(Exit.isSuccess(exit)).toBe(true);
  });

  it('값-op(succeed)과 next를 섞는다', () => {
    const { values } = collect(
      Stream.gen(function* () {
        const base = yield* Effect.succeed(10);
        yield* Stream.emit(base);
        yield* Stream.emit(base + 1);
      })
    );
    expect(values).toEqual([10, 11]);
  });

  it('backpressure + 무한 gen을 take로 끊는다(트램펄린 스택 안전)', () => {
    const infinite = Stream.gen(function* () {
      let i = 0;
      while (true) yield* Stream.emit(i++);
    });
    const { exit, values } = collect(infinite.take(5000));
    expect(values).toHaveLength(5000);
    expect(values[0]).toBe(0);
    expect(values[4999]).toBe(4999);
    expect(Exit.isSuccess(exit)).toBe(true);
  });

  it('취소 시 gen의 try/finally가 실행된다', () => {
    const cleanup = vi.fn();
    const infinite = Stream.gen(function* () {
      try {
        let i = 0;
        while (true) yield* Stream.emit(i++);
      } finally {
        cleanup();
      }
    });
    const { values } = collect(infinite.take(2));
    expect(values).toEqual([0, 1]);
    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it('gen 본문 throw는 전파되어 UnknownError로 종료(경계)', () => {
    const { exit } = collect(
      Stream.gen(function* () {
        yield* Stream.emit(1);
        throw new Error('boom');
      })
    );
    expect(Exit.isFailure(exit) && Exit.isUnknownError(exit.error)).toBe(true);
  });

  it('fromEffect는 Effect를 1-값 Stream으로 승격한다', () => {
    const ok = collect(Stream.fromEffect(Effect.succeed(42)));
    expect(ok.values).toEqual([42]);
    expect(Exit.isSuccess(ok.exit)).toBe(true);

    const bad = collect(Stream.fromEffect(Effect.fail('e')));
    expect(bad.values).toEqual([]);
    expect(Exit.isFailure(bad.exit) && bad.exit.error).toBe('e');
  });
});

describe('stream 빌더 — gen 본문 scope 경계(addFinalizer)', () => {
  // finalizer가 complete/cancel/fail에서 올바른 exit로 해제된다.
  it('정상 완료 시 gen-body finalizer가 Success로 해제된다', () => {
    let seen: Exit<unknown, unknown> | undefined;
    const { values, exit } = collect(
      Stream.gen(function* () {
        yield* Effect.addFinalizer(e => {
          seen = e;
        });
        yield* Stream.emit(1);
        yield* Stream.emit(2);
      })
    );
    expect(values).toEqual([1, 2]);
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(seen && Exit.isSuccess(seen)).toBe(true);
  });

  it('취소(talkback Cancel) 시 gen-body finalizer가 Interrupt로 해제된다(gen 경계)', () => {
    // 수동 드라이버로 직접 구동한다(subscribe는 미소비 + 무한 gen이면 동기 무한 pull 루프라 부적합).
    let seen: Exit<unknown, unknown> | undefined;
    const probe = drive<number, UnknownError>();
    Stream.gen(function* () {
      yield* Effect.addFinalizer(e => {
        seen = e;
      });
      let i = 0;
      while (true) yield* Stream.emit(i++);
    }).run(makeRootEnv(), probe.sink);

    probe.pull(); // 첫 값 emit (gen child scope 실체화)
    expect(probe.values).toEqual([0]);
    expect(seen).toBeUndefined(); // 아직 살아있음

    probe.cancel(); // 취소 → gen child scope close(Interrupt)
    expect(seen && Exit.isInterrupt(seen)).toBe(true);
  });

  it('yield* fail 시 gen-body finalizer가 Failure(error)로 해제된다', () => {
    let seen: Exit<unknown, unknown> | undefined;
    const { exit } = collect(
      Stream.gen(function* () {
        yield* Effect.addFinalizer(e => {
          seen = e;
        });
        yield* Stream.emit(1);
        yield* Effect.fail('boom');
      })
    );
    expect(Exit.isFailure(exit) && exit.error).toBe('boom');
    expect(seen && Exit.isFailure(seen)).toBe(true);
    if (seen && Exit.isFailure(seen)) {
      expect(seen.error).toBe('boom');
    }
  });

  it('gen-body finalizer는 LIFO로 해제된다', () => {
    const order: string[] = [];
    collect(
      Stream.gen(function* () {
        yield* Effect.succeed('a');
        yield* Effect.addFinalizer(() => order.push('a'));
        yield* Effect.succeed('b');
        yield* Effect.addFinalizer(() => order.push('b'));
        yield* Stream.emit(1);
      })
    );
    expect(order).toEqual(['b', 'a']);
  });

  // 12b. gen-body throw → finalizer가 Failure(UnknownError) 관찰 + terminate는 단일 비중첩 UnknownError.
  it('gen 본문 throw: finalizer는 Failure(UnknownError) 관찰, terminate는 단일 평탄 UnknownError', () => {
    const boom = new Error('host defect');
    let seen: Exit<unknown, unknown> | undefined;
    let exit: Exit<void, UnknownError> | undefined;
    Stream.gen(function* () {
      yield* Effect.addFinalizer(e => {
        seen = e;
      });
      yield* Stream.emit(1);
      throw boom;
    }).subscribe({
      next: () => {},
      terminate: e => {
        exit = e;
      },
    });
    // (i) gen-body finalizer는 자기 child scope의 Failure(UnknownError)를 본다.
    expect(seen && Exit.isFailure(seen)).toBe(true);
    if (seen && Exit.isFailure(seen)) {
      expect(Exit.isUnknownError(seen.error)).toBe(true);
      // defect는 원본 throw(이중 래핑 아님).
      if (Exit.isUnknownError(seen.error)) {
        expect(seen.error.defect).toBe(boom);
      }
    }
    // (ii) consumer의 terminate는 단일 평탄 Failure(UnknownError) — defect가 또 다른 UnknownError가 아니다.
    expect(exit && Exit.isFailure(exit)).toBe(true);
    if (exit && Exit.isFailure(exit)) {
      expect(Exit.isUnknownError(exit.error)).toBe(true);
      if (Exit.isUnknownError(exit.error)) {
        expect(exit.error.defect).toBe(boom); // UnknownError(UnknownError) 아님
        expect(Exit.isUnknownError(exit.error.defect)).toBe(false);
      }
    }
  });

  // emit-guard는 co 전용이므로 stream에는 해당 없음(next는 stream에서 적법). throw 경로만 확인.
});

type PushInstruction = EffectInstruction<void, never, never, number>;

/**
 * 손으로 짠 동기 Generator — Stream.gen의 Generator 계약을 만족한다. stop.via가 'next'면 드라이버의 next-catch를,
 * 'exec'면 exec-catch를 태운다. onReturn은 iterator.return 훅이라 거기서 던지면 gen finally throw와 같은 입력이다.
 */
function handGen(options: {
  onReturn: () => void;
  stop?: { at: number; via: 'next' | 'exec'; error: unknown };
}): Generator<PushInstruction, void, any> {
  let i = 0;
  const iterator: Generator<PushInstruction, void, any> = {
    next: () => {
      const stop = options.stop;
      if (stop && i === stop.at) {
        if (stop.via === 'next') {
          throw stop.error;
        }
        return {
          done: false,
          value: Effect.make<void, never, never>(() => {
            throw stop.error;
          }) as PushInstruction,
        };
      }
      return { done: false, value: Stream.emit(i++) };
    },
    return: () => {
      options.onReturn();
      return { done: true, value: undefined };
    },
    throw: error => {
      throw error;
    },
    [Symbol.iterator]: () => iterator,
  } as Generator<PushInstruction, void, any>;
  return iterator;
}

describe('stream 빌더 — sync gen Pull 트램펄린 관통 throw', () => {
  it('하류 throw가 루프를 관통해도 다음 Pull이 다시 구동된다(가드 latch 없음)', () => {
    let armed = true;
    const probe = drive<number, UnknownError>(() => {
      if (!armed) return;
      armed = false;
      throw new Error('boom');
    });
    Stream.gen(function* () {
      let i = 0;
      while (true) yield* Stream.emit(i++);
    }).run(makeRootEnv(), probe.sink);

    expect(() => probe.pull()).toThrow('boom');
    probe.pull();
    probe.pull();

    // 가드가 latch되면 이후 Pull이 통째로 삼켜져 값도 종료도 오지 않는다(빈 배열 둘).
    expect(probe.values).toEqual([1, 2]);
    expect(probe.exits).toEqual([]);
  });

  it('Fail 분기의 gen finally throw에도 하류는 Failure terminate를 1회 받는다', () => {
    const probe = drive<number, 'nope' | UnknownError>();
    Stream.gen(function* () {
      try {
        yield* Stream.emit(1);
        yield* Effect.fail('nope' as const);
      } finally {
        // oxlint-disable-next-line no-unsafe-finally -- gen finally의 throw가 이 테스트의 입력이다.
        throw new Error('finally-boom');
      }
    }).run(makeRootEnv(), probe.sink);

    const thrown: unknown[] = [];
    for (let i = 0; i < 3; i += 1) {
      try {
        probe.pull();
      } catch (error) {
        // finally throw는 Pull 호출부로 전파된다 — 모아 두고 다음 Pull의 응답을 계속 본다.
        thrown.push(error);
      }
    }

    expect(messagesOf(thrown)).toEqual(['finally-boom']);
    expect(probe.values).toEqual([1]);
    // 종료는 한 번이고 원인은 본래의 타입드 오류다 — 정리 실패가 덮어쓰거나 Success로 둔갑하지 않는다.
    expect(probe.exits.map(describeExit)).toEqual(['Failure:nope']);
  });

  it('T-A. teardown의 gen finally throw에도 하류는 Failure를 1회 받고 정리 실패는 전파된다', () => {
    const execBoom = new Error('exec boom');
    const probe = drive<number, UnknownError>();
    Stream.gen(function* () {
      try {
        yield* Stream.emit(1);
        yield* Effect.make<void, never, never>(() => {
          throw execBoom;
        });
      } finally {
        // oxlint-disable-next-line no-unsafe-finally -- gen finally의 throw가 이 테스트의 입력이다.
        throw new Error('cleanup boom');
      }
    }).run(makeRootEnv(), probe.sink);

    probe.pull();
    // 정리 실패는 흡수하지 않는다 — Pull 호출부(터미널)가 자기 정책으로 받는다.
    expect(() => probe.pull()).toThrow('cleanup boom');

    expect(probe.values).toEqual([1]);
    expect(probe.exits).toHaveLength(1);
    expect(Exit.isFailure(probe.exits[0])).toBe(true);
    expect(defectOf(probe.exits[0])).toBe(execBoom);
  });

  it('T-B. teardown은 gen 정리 다음에 하류 종료를 보낸다(수명 순서)', () => {
    const order: string[] = [];
    const values: number[] = [];
    let talkback: Talkback = noopTalkback;
    const sink: Sink<number, never> = signal => {
      if (signal.tag === SinkSignalKind.Start) {
        talkback = signal.talkback;
      } else if (signal.tag === SinkSignalKind.Push) {
        values.push(signal.value);
      } else {
        order.push('terminate');
      }
    };
    const iterator = handGen({
      onReturn: () => order.push('gen-return'),
      stop: { at: 2, via: 'exec', error: new Error('exec boom') },
    });
    Stream.gen(() => iterator).run(makeRootEnv(), sink);

    talkback(TalkbackKind.Pull);
    talkback(TalkbackKind.Pull);
    talkback(TalkbackKind.Pull);

    expect(values).toEqual([0, 1]);
    // 뒤집으면 gen의 사용자 정리가 하류 종료 뒤에 돈다 — 수명 역전이다.
    expect(order).toEqual(['gen-return', 'terminate']);
  });

  it('T-C. toCallbag 소비자는 gen 정리가 던져도 end(에러)를 받는다', () => {
    const seen: number[] = [];
    const ends: string[] = [];
    let threw = 0;
    let pull: () => void = () => {};
    const iterator = handGen({
      onReturn: () => {
        throw new Error('cleanup boom');
      },
      stop: { at: 2, via: 'exec', error: new Error('exec boom') },
    });
    Stream.gen(() => iterator).toCallbag()(0, ((
      type: number,
      data?: unknown
    ) => {
      if (type === 0) {
        const tb = data as (t: number) => void;
        pull = () => tb(1);
      } else if (type === 1) {
        seen.push(data as number);
      } else {
        ends.push(data === undefined ? 'end(정상)' : 'end(에러)');
      }
    }) as unknown as Callbag<number, unknown>);

    for (let i = 0; i < 4; i += 1) {
      try {
        pull();
      } catch {
        threw += 1;
      }
    }

    expect(seen).toEqual([0, 1]);
    expect(threw).toBe(1);
    // 정리가 종료를 삼키면 소비자는 end를 영영 못 받고 침묵한다.
    expect(ends).toEqual(['end(에러)']);
  });

  it('T-D. 종료의 원인은 정리 실패가 아니라 본래의 exec throw다 — 정리 실패는 보고된다', async () => {
    const execBoom = new Error('exec boom');
    const cleanupBoom = new Error('cleanup boom');
    const iterator = handGen({
      onReturn: () => {
        throw cleanupBoom;
      },
      stop: { at: 2, via: 'exec', error: execBoom },
    });
    const captured = captureUnhandled();
    try {
      const { values, exit } = collect(Stream.gen(() => iterator));

      expect(values).toEqual([0, 1]);
      expect(Exit.isFailure(exit)).toBe(true);
      // 종료를 잃으면 터미널의 바깥 catch가 정리 실패를 원인으로 기록한다.
      expect(defectOf(exit)).toBe(execBoom);
      // 정리 실패는 종료 뒤 Pull 호출부(터미널)로 올라오고, 이미 정산한 터미널이 훅으로 넘긴다.
      await captured.flush();
      expect(captured.errors).toEqual([cleanupBoom]);
    } finally {
      captured.restore();
    }
  });

  it('T-E. 본문 throw(next 관통) 경로도 정리 실패에서 종료를 잃지 않는다', () => {
    const bodyBoom = new Error('body boom');
    const probe = drive<number, UnknownError>();
    const iterator = handGen({
      onReturn: () => {
        throw new Error('cleanup boom');
      },
      stop: { at: 2, via: 'next', error: bodyBoom },
    });
    Stream.gen(() => iterator).run(makeRootEnv(), probe.sink);

    probe.pull();
    probe.pull();
    expect(() => probe.pull()).toThrow('cleanup boom');

    // 수리를 exec-catch 호출부에만 감싸면 이 경로가 그대로 샌다.
    expect(probe.values).toEqual([0, 1]);
    expect(probe.exits).toHaveLength(1);
    expect(defectOf(probe.exits[0])).toBe(bodyBoom);
  });

  it('T-F. cancel에서 gen 정리가 던져도 하류 teardown 시퀀스가 이어지고 그 throw는 보고된다', async () => {
    const cleanup = vi.fn();
    const cleanupBoom = new Error('cleanup boom');
    const probe = drive<number, UnknownError>();
    const iterator = handGen({
      onReturn: () => {
        throw cleanupBoom;
      },
    });
    Stream.gen(() => iterator)
      .pipe(
        Stream.operator<number, number>(ctx => {
          ctx.subscribe({
            mode: 'passthrough',
            next: value => ctx.push(value),
          });
          return cleanup;
        })
      )
      .run(makeRootEnv(), probe.sink);

    probe.pull();
    expect(probe.values).toEqual([0]);

    const captured = captureUnhandled();
    try {
      // 정리 실패가 올라오면 operator의 Cancel 분기가 cleanup 전에 끊긴다.
      expect(() => probe.cancel()).not.toThrow();
      expect(cleanup).toHaveBeenCalledTimes(1);
      expect(probe.values).toEqual([0]);
      // Cancel에는 보낼 신호가 없다 — 정리 실패는 삼키지 않고 훅으로 간다.
      await captured.flush();
      expect(captured.errors).toEqual([cleanupBoom]);
    } finally {
      captured.restore();
    }
  });

  it('T-G. cancel 정리 중 재진입 Pull은 떠난 소비자에게 값을 배달하지 않는다', () => {
    // R2의 순서 규칙(정지 플래그를 gen 정리보다 앞에)이 이 자리에도 서 있다는 증인 —
    // closed = true를 iterator.return?.() 뒤로 미루면 이 Pull이 통과해 값이 하나 더 나간다.
    const probe = drive<number, UnknownError>();
    const iterator = handGen({ onReturn: () => probe.pull() });
    Stream.gen(() => iterator).run(makeRootEnv(), probe.sink);

    probe.pull();
    probe.pull();
    probe.cancel();

    expect(probe.values).toEqual([0, 1]);
    expect(probe.exits).toEqual([]);
  });

  it('T-H. 완주 terminate의 하류 throw는 삼키지 않고 Pull 호출부로 전파된다', () => {
    // 동명의 async terminate는 삼킨다(호출부가 없다). 이쪽은 Pull 스택이 곧 터미널이라
    // 소비자의 정책이 살아 있어야 한다 — 흡수하면 그 정책이 죽는다.
    const values: number[] = [];
    const exits: Array<Exit<void, UnknownError>> = [];
    let talkback: Talkback = noopTalkback;
    const sink: Sink<number, never> = signal => {
      if (signal.tag === SinkSignalKind.Start) {
        talkback = signal.talkback;
      } else if (signal.tag === SinkSignalKind.Push) {
        values.push(signal.value);
      } else {
        exits.push(signal.exit);
        throw new Error('terminate boom');
      }
    };
    Stream.gen(function* () {
      yield* Stream.emit(1);
    }).run(makeRootEnv(), sink);

    talkback(TalkbackKind.Pull);
    expect(values).toEqual([1]);

    expect(() => talkback(TalkbackKind.Pull)).toThrow('terminate boom');
    expect(exits).toHaveLength(1);
    expect(Exit.isSuccess(exits[0])).toBe(true);
  });
});

// ── async gen (AsyncGenerator) ─────────────────────────────────────────────

/** 모든 마이크로태스크 + 한 매크로태스크를 비운다. */
const tick = () => new Promise<void>(resolve => setTimeout(resolve, 0));

/** 종료(terminate)까지 기다려 값/exit 수집 — take 등 종료하는 스트림용(cancel-종료엔 부적합). */
function runToEnd<A, E>(stream: Stream<A, E, never>) {
  return new Promise<{ values: A[]; exit: Exit<void, E | UnknownError> }>(
    resolve => {
      const values: A[] = [];
      stream.subscribe({
        next: value => values.push(value),
        terminate: exit => resolve({ values, exit }),
      });
    }
  );
}

describe('stream 빌더 — async gen (AsyncGenerator, backpressure)', () => {
  it('next로 값을 방출하고 완료한다 (lockstep)', async () => {
    const probe = drive<number, UnknownError>();
    Stream.gen(async function* () {
      yield* Stream.emit(1);
      yield* Stream.emit(2);
      yield* Stream.emit(3);
    }).run(makeRootEnv(), probe.sink);

    probe.pull();
    await tick();
    probe.pull();
    await tick();
    probe.pull();
    await tick();
    probe.pull();
    await tick();

    expect(probe.values).toEqual([1, 2, 3]);
    expect(probe.exits).toHaveLength(1);
    expect(Exit.isSuccess(probe.exits[0])).toBe(true);
  });

  it('본문 await 결과를 방출한다', async () => {
    const probe = drive<number, UnknownError>();
    Stream.gen(async function* () {
      const x = await Promise.resolve(10);
      yield* Stream.emit(x);
      const y = await Promise.resolve(20);
      yield* Stream.emit(y);
    }).run(makeRootEnv(), probe.sink);

    probe.pull();
    await tick();
    expect(probe.values).toEqual([10]);
    probe.pull();
    await tick();
    expect(probe.values).toEqual([10, 20]);
  });

  it('값-op(succeed)과 next를 섞는다(값-op 즉시 재개)', async () => {
    const probe = drive<number, UnknownError>();
    Stream.gen(async function* () {
      const base = yield* Effect.succeed(10);
      yield* Stream.emit(base);
      yield* Stream.emit(base + 1);
    }).run(makeRootEnv(), probe.sink);

    probe.pull();
    await tick();
    expect(probe.values).toEqual([10]);
    probe.pull();
    await tick();
    expect(probe.values).toEqual([10, 11]);
  });

  it('backpressure + 무한 async gen을 take로 끊는다', async () => {
    const { values, exit } = await runToEnd(
      Stream.gen(async function* () {
        let i = 0;
        while (true) {
          yield* Stream.emit(i++);
        }
      }).take(3)
    );
    expect(values).toEqual([0, 1, 2]);
    expect(Exit.isSuccess(exit)).toBe(true);
  });

  it('동기 버스트 pull N개 = N emit (sync gen과 동일 의미론, concurrent 윈도우 프라임 대응)', async () => {
    const probe = drive<number, UnknownError>();
    Stream.gen(async function* () {
      let i = 0;
      while (true) {
        yield* Stream.emit(i++);
      }
    }).run(makeRootEnv(), probe.sink);

    // concurrent(n)이 시작 시 동기로 쏘는 n개 Pull을 흉내 — boolean이면 합쳐져 누락된다.
    probe.pull();
    probe.pull();
    probe.pull();
    await tick();
    expect(probe.values).toEqual([0, 1, 2]);
  });

  it('yield* fail은 Failure(error)로 종료한다', async () => {
    const { values, exit } = await runToEnd(
      Stream.gen(async function* () {
        yield* Stream.emit(1);
        yield* Effect.fail('boom');
        yield* Stream.emit(2);
      })
    );
    expect(values).toEqual([1]);
    expect(Exit.isFailure(exit) && exit.error).toBe('boom');
  });

  it('본문 throw는 인터프리터가 Failure(UnknownError)로 종료한다(마이크로태스크 경계)', async () => {
    const boom = new Error('async boom');
    const { values, exit } = await runToEnd(
      Stream.gen(async function* () {
        yield* Stream.emit(1);
        await Promise.resolve();
        throw boom;
      })
    );
    expect(values).toEqual([1]);
    expect(Exit.isFailure(exit)).toBe(true);
    expect(defectOf(exit)).toBe(boom);
    expect(Exit.isUnknownError(defectOf(exit))).toBe(false); // 이중 래핑 아님
  });
});

describe('stream 빌더 — async gen 본문 scope 경계(addFinalizer)', () => {
  it('정상 완료 시 gen-body finalizer가 Success로 해제된다', async () => {
    let seen: Exit<unknown, unknown> | undefined;
    const { values, exit } = await runToEnd(
      Stream.gen(async function* () {
        yield* Effect.addFinalizer(e => {
          seen = e;
        });
        await Promise.resolve();
        yield* Stream.emit(1);
        yield* Stream.emit(2);
      })
    );
    expect(values).toEqual([1, 2]);
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(seen && Exit.isSuccess(seen)).toBe(true);
  });

  it('yield* fail 시 gen-body finalizer가 Failure(error)로 해제된다', async () => {
    let seen: Exit<unknown, unknown> | undefined;
    const { exit } = await runToEnd(
      Stream.gen(async function* () {
        yield* Effect.addFinalizer(e => {
          seen = e;
        });
        yield* Stream.emit(1);
        yield* Effect.fail('boom');
      })
    );
    expect(Exit.isFailure(exit) && exit.error).toBe('boom');
    expect(seen && Exit.isFailure(seen)).toBe(true);
    if (seen && Exit.isFailure(seen)) {
      expect(seen.error).toBe('boom');
    }
  });

  it('본문 throw 시 finalizer는 Failure(UnknownError)를 관찰한다(단일 평탄)', async () => {
    const boom = new Error('host defect');
    let seen: Exit<unknown, unknown> | undefined;
    const { exit } = await runToEnd(
      Stream.gen(async function* () {
        yield* Effect.addFinalizer(e => {
          seen = e;
        });
        yield* Stream.emit(1);
        throw boom;
      })
    );
    expect(seen && Exit.isFailure(seen)).toBe(true);
    expect(defectOf(seen)).toBe(boom);
    expect(Exit.isFailure(exit)).toBe(true);
    expect(defectOf(exit)).toBe(boom);
    expect(Exit.isUnknownError(defectOf(exit))).toBe(false);
  });

  it('취소 시 gen-body finalizer가 Interrupt로 해제된다', async () => {
    let seen: Exit<unknown, unknown> | undefined;
    const probe = drive<number, UnknownError>();
    Stream.gen(async function* () {
      yield* Effect.addFinalizer(e => {
        seen = e;
      });
      let i = 0;
      while (true) {
        yield* Stream.emit(i++);
      }
    }).run(makeRootEnv(), probe.sink);

    probe.pull();
    await tick(); // 첫 값 emit (finalizer 등록 + child scope 실체화)
    expect(probe.values).toEqual([0]);
    expect(seen).toBeUndefined();

    probe.cancel(); // 취소 → scope.close(Interrupt) (동기)
    expect(seen && Exit.isInterrupt(seen)).toBe(true);
  });

  it('gen-body finalizer는 LIFO로 해제된다', async () => {
    const order: string[] = [];
    await runToEnd(
      Stream.gen(async function* () {
        yield* Effect.succeed('a');
        yield* Effect.addFinalizer(() => order.push('a'));
        await Promise.resolve();
        yield* Effect.addFinalizer(() => order.push('b'));
        yield* Stream.emit(1);
      })
    );
    expect(order).toEqual(['b', 'a']);
  });
});

describe('stream 빌더 — async gen AbortSignal 주입', () => {
  it('취소 시 본문의 진행 중 await를 signal로 끊고 finally를 실행한다', async () => {
    let started = false;
    let finallyRan = false;
    const probe = drive<number, UnknownError>();
    Stream.gen(async function* ({ signal }) {
      try {
        started = true;
        await new Promise<void>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('aborted')));
        });
        yield* Stream.emit(1);
      } finally {
        finallyRan = true;
      }
    }).run(makeRootEnv(), probe.sink);

    probe.pull();
    await tick();
    expect(started).toBe(true);
    expect(probe.values).toEqual([]); // await에서 멈춤

    probe.cancel(); // abort() → await reject → 본문 unwind
    await tick();
    expect(finallyRan).toBe(true);
    expect(probe.exits).toEqual([]); // 떠난 consumer에게 역전송 없음
  });

  it('finally에서 signal.aborted가 관찰된다', async () => {
    let abortedInFinally = false;
    const probe = drive<number, UnknownError>();
    Stream.gen(async function* ({ signal }) {
      try {
        let i = 0;
        while (true) {
          yield* Stream.emit(i++);
        }
      } finally {
        abortedInFinally = signal.aborted;
      }
    }).run(makeRootEnv(), probe.sink);

    probe.pull();
    await tick();
    expect(probe.values).toEqual([0]);

    probe.cancel(); // abort() → dispose(iterator.return) → finally
    await tick();
    expect(abortedInFinally).toBe(true);
  });

  it('signal 미사용 async gen도 정상/취소가 무해하다(lazy controller)', async () => {
    const probe = drive<number, UnknownError>();
    Stream.gen(async function* () {
      // signal 미접근 → controller 미생성
      yield* Stream.emit(1);
      yield* Stream.emit(2);
    }).run(makeRootEnv(), probe.sink);

    probe.pull();
    await tick();
    expect(probe.values).toEqual([1]);
    probe.cancel(); // abort()는 래치만 세운다(controller를 만들지 않는다)
    expect(probe.exits).toEqual([]);
  });
});

describe('stream 빌더 — async gen Pull 루프 관통 throw', () => {
  it('(a) share 구독자 하나가 data에서 던져도 남은 구독자는 계속 받는다', async () => {
    const seenA: number[] = [];
    let exitA: Exit<void, UnknownError> | undefined;
    const shared = Stream.gen(async function* () {
      yield* Stream.emit(0);
      yield* Stream.emit(1);
      yield* Stream.emit(2);
    }).share();

    // A를 B보다 먼저 붙인다 — broadcast는 등록 순서라 던지는 쪽이 앞서면 A가 그 라운드를 잃는다.
    shared.subscribe({
      next: value => seenA.push(value),
      terminate: exit => {
        exitA = exit;
      },
    });
    const captured = captureUnhandled();
    try {
      shared.toCallbag()(
        0,
        callbagConsumer<number>({ throwOn: 1, message: 'consumer boom' })
          .consumer
      );

      await tick();

      // 관통 throw가 루프를 끊으면 A는 첫 값 하나만 받고 좌초한 pending을 태울 호출부가 없다.
      expect(seenA).toEqual([0, 1, 2]);
      expect(exitA && Exit.isSuccess(exitA)).toBe(true);
      await captured.flush();
      // B는 Cancel 뒤 던졌다 — share fan-out이 떠난 구독자의 throw로 보고한다(첫 값에서 1건).
      expect(captured.errors).toEqual([new Error('consumer boom')]);
    } finally {
      captured.restore();
    }
  });

  it('(b) 살아 있는 하류의 push throw는 Failure(UnknownError) 1회로 끝나고 남은 수요를 서빙하지 않는다', async () => {
    let armed = true;
    let steps = 0;
    const probe = drive<number, UnknownError>(() => {
      if (!armed) return;
      armed = false;
      throw new Error('boom');
    });
    Stream.gen(async function* () {
      let i = 0;
      while (true) {
        steps += 1;
        yield* Stream.emit(i++);
      }
    }).run(makeRootEnv(), probe.sink);

    // 동기 버스트 3개 — 이음매가 Failure로 정산한 뒤 남은 수요가 본문을 더 진행시키면 안 된다.
    probe.pull();
    probe.pull();
    probe.pull();
    await tick();

    // 값 0은 sink가 '받고서' 던졌다 — 그 throw는 이 구독의 실패이고 삼키면 무종료로 남는다.
    expect(probe.values).toEqual([]);
    expect(probe.exits.map(describeExit)).toEqual(['Failure:UE(boom)']);
    expect(steps).toBe(1);
  });

  it('(d) 하류 push throw는 unhandled rejection 없이 Failure로 끝난다', async () => {
    const unhandled = captureRejections();
    try {
      // 던지는 횟수에 상한을 둔다 — 이음매 정산 뒤에도 루프가 돌면 안쪽 while이 마이크로태스크 큐를
      // 독점해 타이머가 굶는다. 상한이 없으면 그 회귀가 이름 없는 정지로만 보고된다.
      let throwsLeft = 50;
      const probe = drive<number, UnknownError>(() => {
        if (throwsLeft <= 0) return;
        throwsLeft -= 1;
        throw new Error('boom');
      });
      Stream.gen(async function* () {
        let i = 0;
        while (true) {
          yield* Stream.emit(i++);
        }
      }).run(makeRootEnv(), probe.sink);

      probe.pull();
      await tick();
      await tick();

      // 비동기 루프에는 호출부가 없다 — 관통시키면 아무도 안 받는 rejection이 된다.
      expect(unhandled.rejections).toEqual([]);
      expect(probe.values).toEqual([]);
      expect(probe.exits.map(describeExit)).toEqual(['Failure:UE(boom)']);
      expect(throwsLeft).toBe(49);
    } finally {
      unhandled.restore();
    }
  });

  it('(e) 하류 종료 핸들러의 throw는 구독 경계를 넘지 않고 훅으로 보고된다', async () => {
    const unhandled = captureRejections();
    const terminateBoom = new Error('terminate boom');
    const captured = captureUnhandled();
    try {
      const exits: Array<Exit<void, UnknownError>> = [];
      let talkback: Talkback = noopTalkback;
      const sink: Sink<number, never> = signal => {
        if (signal.tag === SinkSignalKind.Start) {
          talkback = signal.talkback;
        } else if (signal.tag === SinkSignalKind.Terminate) {
          exits.push(signal.exit);
          throw terminateBoom;
        }
      };
      Stream.gen(async function* () {
        yield* Stream.emit(1);
      }).run(makeRootEnv(), sink);

      talkback(TalkbackKind.Pull);
      await tick();
      talkback(TalkbackKind.Pull);
      await tick();
      await tick();

      expect(exits).toHaveLength(1);
      expect(Exit.isSuccess(exits[0])).toBe(true);
      expect(unhandled.rejections).toEqual([]);
      // 종료 뒤에는 전할 곳이 없다 — 삼키지 않고 훅이 받는다.
      await captured.flush();
      expect(captured.errors).toEqual([terminateBoom]);
    } finally {
      captured.restore();
      unhandled.restore();
    }
  });

  it('(f) 하류가 던진 뒤에는 본문을 더 진행하지 않는다', async () => {
    // 한 Pull이 값 하나라는 불변식은 동기 버스트 증인이 진다. 여기서는 정산 뒤 수요가 본문을 깨우지
    // 않는지를 본다 — 루프가 이음매의 closed를 보지 않으면 남은 두 Pull이 값 둘을 더 태운다.
    let throwsLeft = 2;
    let steps = 0;
    const probe = drive<number, UnknownError>(() => {
      if (throwsLeft <= 0) return;
      throwsLeft -= 1;
      throw new Error('boom');
    });
    Stream.gen(async function* () {
      let i = 0;
      while (true) {
        steps += 1;
        yield* Stream.emit(i++);
      }
    }).run(makeRootEnv(), probe.sink);

    probe.pull();
    probe.pull();
    probe.pull();

    await tick();

    expect(probe.values).toEqual([]);
    expect(probe.exits.map(describeExit)).toEqual(['Failure:UE(boom)']);
    expect(steps).toBe(1);
    expect(throwsLeft).toBe(1);
  });

  it('(g) 파이프라인 결함은 Failure(UnknownError)로 터미널에 닿고 root scope 해제가 gen finally를 돌린다', async () => {
    const log: string[] = [];
    const body = Stream.gen(async function* () {
      yield* Effect.addFinalizer(exit =>
        log.push(`bodyFin:${describeExit(exit)}`)
      );
      try {
        while (true) {
          yield* Stream.emit(1);
        }
      } finally {
        log.push('gen-finally');
      }
    });
    // 아무도 Cancel하지 않은 하류 결함 — 삼키면 종료도 body scope 해제도 없다.
    Stream.make<number, never, never>((env, sink) =>
      body.run(env, signal => {
        if (signal.tag === SinkSignalKind.Push) {
          throw new Error('pipeline-defect');
        }
        sink(signal);
      })
    ).subscribe({
      terminate: exit => log.push(`terminate:${describeExit(exit)}`),
    });

    await tick();

    expect(log).toEqual([
      'terminate:Failure:UE(pipeline-defect)',
      'bodyFin:Failure:UE(pipeline-defect)',
      'gen-finally',
    ]);
  });

  it('(h) Cancel로 닫힌 뒤 push가 던지면 종료를 지어내지 않고 보고한다', async () => {
    const consumerBoom = new Error('consumer boom');
    const ends: unknown[] = [];
    let pull: () => void = () => {};
    const captured = captureUnhandled();
    try {
      Stream.gen(async function* () {
        while (true) {
          yield* Stream.emit(1);
        }
      }).toCallbag()(0, ((type: number, data?: unknown) => {
        if (type === 0) {
          const tb = data as (t: number) => void;
          pull = () => tb(1);
        } else if (type === 1) {
          throw consumerBoom;
        } else {
          ends.push(data);
        }
      }) as unknown as Callbag<number, unknown>);

      pull();
      await tick();

      // toCallbag은 상류를 먼저 Cancel하고 되던진다 — 이음매는 이미 닫혀 Failure를 보내지 않는다.
      expect(ends).toEqual([]);
      await captured.flush();
      expect(captured.errors).toEqual([consumerBoom]);
    } finally {
      captured.restore();
    }
  });
});

describe('stream 빌더 — AbortSignal의 범위(밖에서 끝낼 때만)', () => {
  it('scope 강제 종료는 abort한다 — Cancel 없이도 진행 중 await를 끊는다', async () => {
    let abortedInFinally: boolean | undefined;
    const probe = drive<number, UnknownError>();
    const env = makeRootEnv();
    Stream.gen(async function* ({ signal }) {
      try {
        await new Promise<void>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('aborted')));
        });
        yield* Stream.emit(1);
      } finally {
        abortedInFinally = signal.aborted;
      }
    }).run(env, probe.sink);

    probe.pull();
    await tick();
    env.scope.close(Exit.interrupt); // 하류가 아니라 리소스 경계가 끝낸다
    await tick();

    expect(abortedInFinally).toBe(true);
  });

  it('본문이 스스로 끝내면 abort하지 않는다(정상 종료·타입드 Fail 둘 다)', async () => {
    const seen: Array<boolean | undefined> = [];
    const runBody = async (
      body: (options: {
        signal: AbortSignal;
      }) => AsyncGenerator<EffectInstruction<any, any, never, any>, void, any>
    ) => {
      const probe = drive<unknown, unknown | UnknownError>();
      Stream.gen(body).run(makeRootEnv(), probe.sink);
      probe.pull();
      await tick();
      probe.pull();
      await tick();
      return probe;
    };

    const okProbe = await runBody(async function* ({ signal }) {
      try {
        yield* Stream.emit(1);
      } finally {
        seen.push(signal.aborted);
      }
    });
    const failProbe = await runBody(async function* ({ signal }) {
      try {
        yield* Stream.emit(1);
        yield* Effect.fail('boom');
      } finally {
        seen.push(signal.aborted);
      }
    });

    // 정상 종료·타입드 Fail 어느 쪽도 취소가 아니다 — finally가 signal로 갈래를 가를 수 있어야 한다.
    expect(seen).toEqual([false, false]);
    expect(okProbe.exits.map(Exit.isSuccess)).toEqual([true]);
    expect(failProbe.exits.map(Exit.isFailure)).toEqual([true]);
  });

  it.each([
    ['sync', 'Cancel'],
    ['sync', 'scope 강제 종료'],
    ['async', 'Cancel'],
    ['async', 'scope 강제 종료'],
  ] as const)(
    '%s 본문이 %s 뒤 finally에서 처음 읽은 signal은 abort돼 있다',
    async (kind, stop) => {
      const seen: boolean[] = [];
      const stream =
        kind === 'sync'
          ? Stream.gen(function* (options) {
              try {
                yield* Stream.emit(1);
                yield* Stream.emit(2);
              } finally {
                seen.push(options.signal.aborted);
              }
            })
          : Stream.gen(async function* (options) {
              try {
                yield* Stream.emit(1);
                yield* Stream.emit(2);
              } finally {
                seen.push(options.signal.aborted);
              }
            });
      const probe = drive<number, UnknownError>();
      const env = makeRootEnv();
      stream.run(env, probe.sink);

      probe.pull();
      if (kind === 'async') {
        await tick();
      }
      if (stop === 'Cancel') {
        probe.cancel();
      } else {
        env.scope.close(Exit.interrupt);
      }
      await tick();

      // 바깥 종료가 controller보다 먼저 왔어도 늦게 처음 읽은 신호는 abort된 채다.
      expect(seen).toEqual([true]);
    }
  );

  it.each(['sync', 'async'] as const)(
    '%s 본문이 스스로 끝내면 늦게 처음 읽은 signal도 abort되지 않는다(정상 종료·타입드 Fail)',
    async kind => {
      const seen: boolean[] = [];
      const ending = (fails: boolean) =>
        kind === 'sync'
          ? Stream.gen(function* (options) {
              try {
                yield* Stream.emit(1);
                if (fails) {
                  yield* Effect.fail('boom');
                }
              } finally {
                seen.push(options.signal.aborted);
              }
            })
          : Stream.gen(async function* (options) {
              try {
                yield* Stream.emit(1);
                if (fails) {
                  yield* Effect.fail('boom');
                }
              } finally {
                seen.push(options.signal.aborted);
              }
            });

      const okExit = await runToEnd(ending(false));
      const failExit = await runToEnd(ending(true));

      expect(seen).toEqual([false, false]);
      expect(Exit.isSuccess(okExit.exit)).toBe(true);
      expect(Exit.isFailure(failExit.exit)).toBe(true);
    }
  );
});

// ── 조기 종료·순서·실행 중 Cancel·genFn 경계 ─────────────────────────────────────

const kinds = ['sync', 'async'] as const;
type Kind = (typeof kinds)[number];

/** subscribe로 값·종료를 log에 적고 종료에서 resolve한다 — 종료가 정리보다 앞인지 뒤인지 log 순서로 본다. */
function runLogged<A, E>(stream: Stream<A, E, never>, log: string[]) {
  return new Promise<Exit<void, E | UnknownError>>(resolve => {
    stream.subscribe({
      next: value => log.push(`next:${String(value)}`),
      terminate: exit => {
        log.push(`terminate:${describeExit(exit)}`);
        resolve(exit);
      },
    });
  });
}

/** 본문 finally 안에서 yield*할 정리 instruction — 실행되면 log에 남는다. */
const release = (log: string[]) =>
  Effect.make<void, never, never>(() => {
    log.push('release via yield*');
    return { _tag: 'Value', value: undefined };
  });

/** 실행되면 던지는 instruction — 미제공 DI처럼 exec 자체가 throw하는 결함이다. */
const throwingFx = (error: unknown) =>
  Effect.make<void, never, never>(() => {
    throw error;
  });

/** finally 안에서 던지는 저자 코드 — throw 문을 쓰지 않아 no-unsafe-finally 억제를 늘리지 않는다. */
const raise = (error: unknown): never => {
  throw error;
};

describe('stream 빌더 — 조기 종료의 finally 완주', () => {
  it.each(kinds)(
    '%s — 타입드 Fail로 끝나도 finally 안 yield* 뒤 코드까지 실행하고 그 뒤에 종료한다',
    async kind => {
      const log: string[] = [];
      const stream =
        kind === 'sync'
          ? Stream.gen(function* () {
              try {
                yield* Effect.fail('x');
              } finally {
                yield* release(log);
                log.push('after yield* in finally');
              }
            })
          : Stream.gen(async function* () {
              try {
                yield* Effect.fail('x');
              } finally {
                yield* release(log);
                log.push('after yield* in finally');
              }
            });

      await runLogged(stream, log);

      // 단일 return()이면 finally가 첫 yield*에서 버려져 종료만 남는다.
      expect(log).toEqual([
        'release via yield*',
        'after yield* in finally',
        'terminate:Failure:x',
      ]);
    }
  );

  it.each(kinds)(
    '%s — exec throw로 끝나도 finally 안 yield*를 완주한다',
    async kind => {
      const log: string[] = [];
      const cause = new Error('cause');
      const stream =
        kind === 'sync'
          ? Stream.gen(function* () {
              try {
                yield* throwingFx(cause);
              } finally {
                yield* release(log);
                log.push('after yield* in finally');
              }
            })
          : Stream.gen(async function* () {
              try {
                yield* throwingFx(cause);
              } finally {
                yield* release(log);
                log.push('after yield* in finally');
              }
            });

      await runLogged(stream, log);

      expect(log).toEqual([
        'release via yield*',
        'after yield* in finally',
        'terminate:Failure:UE(cause)',
      ]);
    }
  );

  it.each(kinds)(
    '%s — 하류 Cancel로 끝나도 finally 안 yield*를 완주한다',
    async kind => {
      const log: string[] = [];
      const stream =
        kind === 'sync'
          ? Stream.gen(function* () {
              try {
                let i = 0;
                while (true) yield* Stream.emit(i++);
              } finally {
                yield* release(log);
                log.push('after yield* in finally');
              }
            })
          : Stream.gen(async function* () {
              try {
                let i = 0;
                while (true) yield* Stream.emit(i++);
              } finally {
                yield* release(log);
                log.push('after yield* in finally');
              }
            });

      await runLogged(stream.take(1), log);
      await tick();

      // take가 값과 상류 Cancel을 어떤 순서로 내보내는지는 이 증인의 몫이 아니라 값 줄은 따로 본다.
      expect(log.filter(line => line.startsWith('next:'))).toEqual(['next:0']);
      // 바깥 종료는 정리를 기다리지 않는다 — async는 정리가 종료 뒤에 돈다.
      expect(log.filter(line => !line.startsWith('next:'))).toEqual(
        kind === 'sync'
          ? [
              'release via yield*',
              'after yield* in finally',
              'terminate:Success',
            ]
          : [
              'terminate:Success',
              'release via yield*',
              'after yield* in finally',
            ]
      );
    }
  );

  it.each(kinds)(
    '%s — scope backstop으로 끝나도 finally 안 yield*를 완주한다',
    async kind => {
      const log: string[] = [];
      const env = makeRootEnv();
      const probe = drive<number, UnknownError>();
      const stream =
        kind === 'sync'
          ? Stream.gen(function* () {
              try {
                let i = 0;
                while (true) yield* Stream.emit(i++);
              } finally {
                yield* release(log);
                log.push('after yield* in finally');
              }
            })
          : Stream.gen(async function* () {
              try {
                let i = 0;
                while (true) yield* Stream.emit(i++);
              } finally {
                yield* release(log);
                log.push('after yield* in finally');
              }
            });
      stream.run(env, probe.sink);

      probe.pull();
      await tick();
      env.scope.close(Exit.interrupt);
      await tick();

      expect(probe.values).toEqual([0]);
      expect(log).toEqual(['release via yield*', 'after yield* in finally']);
      expect(probe.exits).toEqual([]);
    }
  );

  it.each(kinds)(
    '%s — finally 안 addFinalizer는 닫힌 body scope의 즉시 실행으로 실제 Exit를 1회 받는다',
    async kind => {
      const log: string[] = [];
      const seen: Array<Exit<unknown, unknown>> = [];
      const onRelease = (exit: Exit<unknown, unknown>) => {
        seen.push(exit);
        log.push(`fin:${describeExit(exit)}`);
      };
      const stream =
        kind === 'sync'
          ? Stream.gen(function* () {
              try {
                yield* Effect.fail('boom');
              } finally {
                yield* Effect.addFinalizer(onRelease);
              }
            })
          : Stream.gen(async function* () {
              try {
                yield* Effect.fail('boom');
              } finally {
                yield* Effect.addFinalizer(onRelease);
              }
            });

      await runLogged(stream, log);

      // 단축되면 등록 자체가 없다 — 획득한 자원이 해제 등록 없이 새어 나간다.
      expect(seen).toEqual([Exit.fail('boom')]);
      expect(log).toEqual(['fin:Failure:boom', 'terminate:Failure:boom']);
    }
  );

  it.each(kinds)(
    '%s — 정리 중 타입드 Fail은 그 finally를 단축하고 보고되며 답을 바꾸지 않는다',
    async kind => {
      const log: string[] = [];
      const stream =
        kind === 'sync'
          ? Stream.gen(function* () {
              try {
                yield* Effect.fail('boom');
              } finally {
                log.push('start');
                yield* Effect.fail('cleanup');
                log.push('unreachable');
              }
            })
          : Stream.gen(async function* () {
              try {
                yield* Effect.fail('boom');
              } finally {
                log.push('start');
                yield* Effect.fail('cleanup');
                log.push('unreachable');
              }
            });
      const captured = captureUnhandled();
      try {
        const exit = await runLogged(stream, log);

        expect(describeExit(exit)).toBe('Failure:boom');
        expect(log).toEqual(['start', 'terminate:Failure:boom']);
        // 받을 처리자가 없는 Failure다 — 무음으로 두지 않는다.
        await captured.flush();
        expect(captured.errors).toEqual(['cleanup']);
      } finally {
        captured.restore();
      }
    }
  );

  it.each(kinds)(
    '%s — 정리 중 exec throw도 바깥 finally까지 완주한다',
    async kind => {
      const log: string[] = [];
      const cleanupBoom = new Error('cleanup exec boom');
      const probe = drive<number, string | UnknownError>();
      const stream =
        kind === 'sync'
          ? Stream.gen(function* () {
              try {
                try {
                  yield* Stream.emit(1);
                  yield* Effect.fail('x');
                } finally {
                  log.push('inner');
                  yield* throwingFx(cleanupBoom);
                }
              } finally {
                log.push('outer');
                yield* Effect.succeed(1);
                log.push('outer-end');
              }
            })
          : Stream.gen(async function* () {
              try {
                try {
                  yield* Stream.emit(1);
                  yield* Effect.fail('x');
                } finally {
                  log.push('inner');
                  yield* throwingFx(cleanupBoom);
                }
              } finally {
                log.push('outer');
                yield* Effect.succeed(1);
                log.push('outer-end');
              }
            });
      const captured = captureUnhandled();
      try {
        stream.run(makeRootEnv(), probe.sink);
        probe.pull();
        await tick();
        if (kind === 'sync') {
          // 동기 자기 종료는 종료를 보낸 뒤 첫 정리 실패를 Pull 호출부로 던진다.
          expect(() => probe.pull()).toThrow(cleanupBoom);
        } else {
          expect(() => probe.pull()).not.toThrow();
        }
        await tick();

        // exec throw에서 멈추면 바깥 finally가 고아로 남아 log가 inner에서 끝난다.
        expect(log).toEqual(['inner', 'outer', 'outer-end']);
        expect(probe.values).toEqual([1]);
        expect(probe.exits.map(describeExit)).toEqual(['Failure:x']);
        // 비동기 드라이버에는 호출부가 없다 — 같은 실패를 훅이 받는다.
        await captured.flush();
        expect(captured.errors).toEqual(kind === 'sync' ? [] : [cleanupBoom]);
      } finally {
        captured.restore();
      }
    }
  );

  it.each(kinds)(
    '%s — 정리 중 push는 값을 버리고 finally의 나머지를 이어 간다 — 세 종료 경로가 같다',
    async kind => {
      const runPath = async (path: 'done' | 'take' | 'fail') => {
        const log: string[] = [];
        const stream =
          kind === 'sync'
            ? Stream.gen(function* () {
                try {
                  yield* Stream.emit('a');
                  if (path === 'take') {
                    while (true) yield* Stream.emit('more');
                  }
                  if (path === 'fail') {
                    yield* Effect.fail('x');
                  }
                } finally {
                  yield* Stream.emit('end');
                  log.push('release');
                }
              })
            : Stream.gen(async function* () {
                try {
                  yield* Stream.emit('a');
                  if (path === 'take') {
                    while (true) yield* Stream.emit('more');
                  }
                  if (path === 'fail') {
                    yield* Effect.fail('x');
                  }
                } finally {
                  yield* Stream.emit('end');
                  log.push('release');
                }
              });
        await runLogged(path === 'take' ? stream.take(1) : stream, log);
        await tick();
        return log;
      };

      // 정상 완료에서는 finally 안 push가 실제로 배달된다 — 본문의 일부다.
      expect(await runPath('done')).toEqual([
        'next:a',
        'next:end',
        'release',
        'terminate:Success',
      ]);
      // 일찍 끝나면 받을 하류가 없어 값은 버리지만 release는 같은 자리에서 돈다.
      const taken = await runPath('take');
      expect(taken.filter(line => line.startsWith('next:'))).toEqual([
        'next:a',
      ]);
      expect(taken.filter(line => !line.startsWith('next:'))).toEqual(
        kind === 'sync'
          ? ['release', 'terminate:Success']
          : ['terminate:Success', 'release']
      );
      expect(await runPath('fail')).toEqual([
        'next:a',
        'release',
        'terminate:Failure:x',
      ]);
    }
  );

  it.each(kinds)(
    '%s — finally가 yield* 뒤에 던져도 그 실패를 잃지 않는다 — 동기는 Pull 호출부로, 비동기는 훅으로',
    async kind => {
      const log: string[] = [];
      const boom = new Error('late cleanup boom');
      const probe = recordSignals<number, string>();
      const stream =
        kind === 'sync'
          ? Stream.gen(function* () {
              try {
                yield* Stream.emit(1);
                yield* Effect.fail('x');
              } finally {
                yield* release(log);
                raise(boom);
              }
            })
          : Stream.gen(async function* () {
              try {
                yield* Stream.emit(1);
                yield* Effect.fail('x');
              } finally {
                yield* release(log);
                raise(boom);
              }
            });
      const captured = captureUnhandled();
      try {
        stream.run(makeRootEnv(), probe.sink);
        probe.pull();
        await tick();
        if (kind === 'sync') {
          // 재개가 던진 것을 기록하지 않으면 Pull 호출부도 훅도 받지 못해 무음이 된다.
          expect(() => probe.pull()).toThrow(boom);
        } else {
          expect(() => probe.pull()).not.toThrow();
        }
        await tick();

        expect(log).toEqual(['release via yield*']);
        expect(probe.log).toEqual(['Start', 'Push:1', 'Terminate:Failure:x']);
        await captured.flush();
        expect(captured.errors).toEqual(kind === 'sync' ? [] : [boom]);
      } finally {
        captured.restore();
      }
    }
  );

  it.each(kinds)(
    '%s — 정리 실패가 여럿이면 하나도 잃지 않는다 — 첫 것만 호출부 몫이고 나머지는 보고된다',
    async kind => {
      const first = new Error('first cleanup boom');
      const second = new Error('second cleanup boom');
      const probe = recordSignals<number, string>();
      const stream =
        kind === 'sync'
          ? Stream.gen(function* () {
              try {
                try {
                  yield* Stream.emit(1);
                  yield* Effect.fail('x');
                } finally {
                  yield* throwingFx(first);
                }
              } finally {
                yield* throwingFx(second);
              }
            })
          : Stream.gen(async function* () {
              try {
                try {
                  yield* Stream.emit(1);
                  yield* Effect.fail('x');
                } finally {
                  yield* throwingFx(first);
                }
              } finally {
                yield* throwingFx(second);
              }
            });
      const captured = captureUnhandled();
      try {
        stream.run(makeRootEnv(), probe.sink);
        probe.pull();
        await tick();
        if (kind === 'sync') {
          expect(() => probe.pull()).toThrow(first);
        } else {
          expect(() => probe.pull()).not.toThrow();
        }
        await tick();

        expect(probe.log).toEqual(['Start', 'Push:1', 'Terminate:Failure:x']);
        // 호출부는 하나라 둘째부터는 훅이 받는다. 비동기 드라이버에는 그 하나도 없다.
        await captured.flush();
        expect(captured.errors).toEqual(
          kind === 'sync' ? [second] : [first, second]
        );
      } finally {
        captured.restore();
      }
    }
  );

  it.each(kinds)(
    '%s — 하류 Cancel의 정리에서 finally가 던지면 그 실패는 보고된다',
    async kind => {
      const boom = new Error('cancel cleanup boom');
      const probe = recordSignals<number, never>();
      const stream =
        kind === 'sync'
          ? Stream.gen(function* () {
              try {
                while (true) yield* Stream.emit(1);
              } finally {
                raise(boom);
              }
            })
          : Stream.gen(async function* () {
              try {
                while (true) yield* Stream.emit(1);
              } finally {
                raise(boom);
              }
            });
      const captured = captureUnhandled();
      try {
        stream.run(makeRootEnv(), probe.sink);
        probe.pull();
        await tick();
        // Cancel에는 보낼 신호도 받을 호출부도 없다 — 첫 return()의 실패를 버리면 무음이다.
        expect(() => probe.cancel()).not.toThrow();
        await tick();

        expect(probe.log).toEqual(['Start', 'Push:1']);
        await captured.flush();
        expect(captured.errors).toEqual([boom]);
      } finally {
        captured.restore();
      }
    }
  );

  it('Effect.gen과 같은 본문이 같은 정리 기록을 남긴다', () => {
    function* body(log: string[]) {
      try {
        yield* Effect.fail('x');
      } finally {
        yield* release(log);
        log.push('after yield* in finally');
      }
    }
    const effectLog: string[] = [];
    const streamLog: string[] = [];

    const effectExit = Effect.run(Effect.gen(() => body(effectLog)));
    const { exit: streamExit } = collect(Stream.gen(() => body(streamLog)));

    // 완주 규칙을 한쪽만 고치면 두 기록이 갈린다.
    expect(streamLog).toEqual([
      'release via yield*',
      'after yield* in finally',
    ]);
    expect(effectLog).toEqual(streamLog);
    expect(describeExit(effectExit)).toBe('Failure:x');
    expect(describeExit(streamExit)).toBe('Failure:x');
  });
});

/** 정리 순서 증인의 본문 — body scope finalizer와 gen finally와 종료가 log에 남는다. */
type OrderMode = 'fail' | 'exec' | 'throw' | 'done' | 'take';

function orderedStream(kind: Kind, mode: OrderMode, log: string[]) {
  const onScope = (exit: Exit<unknown, unknown>) =>
    log.push(`scopeFin(${exit._tag})`);
  const stream =
    kind === 'sync'
      ? Stream.gen(function* () {
          yield* Effect.addFinalizer(onScope);
          try {
            yield* Stream.emit(1);
            if (mode === 'fail') {
              yield* Effect.fail('x');
            }
            if (mode === 'exec') {
              yield* throwingFx(new Error('exec'));
            }
            if (mode === 'throw') {
              throw new Error('body');
            }
            if (mode === 'take') {
              while (true) yield* Stream.emit(2);
            }
          } finally {
            log.push('genFinally');
          }
        })
      : Stream.gen(async function* () {
          yield* Effect.addFinalizer(onScope);
          try {
            yield* Stream.emit(1);
            if (mode === 'fail') {
              yield* Effect.fail('x');
            }
            if (mode === 'exec') {
              yield* throwingFx(new Error('exec'));
            }
            if (mode === 'throw') {
              throw new Error('body');
            }
            if (mode === 'take') {
              while (true) yield* Stream.emit(2);
            }
          } finally {
            await null;
            log.push('genFinally');
          }
        });
  return mode === 'take' ? stream.take(1) : stream;
}

async function runOrdered(kind: Kind, mode: OrderMode): Promise<string[]> {
  const log: string[] = [];
  await new Promise<void>(resolve => {
    orderedStream(kind, mode, log).subscribe({
      terminate: exit => {
        log.push(`terminate:${exit._tag}`);
        resolve();
      },
    });
  });
  await tick();
  return log;
}

describe('stream 빌더 — 정리 순서', () => {
  it('동기 드라이버 — body scope는 gen finally보다 먼저, 하류 종료는 마지막이다', async () => {
    expect(await runOrdered('sync', 'fail')).toEqual([
      'scopeFin(Failure)',
      'genFinally',
      'terminate:Failure',
    ]);
    expect(await runOrdered('sync', 'exec')).toEqual([
      'scopeFin(Failure)',
      'genFinally',
      'terminate:Failure',
    ]);
    // 본문이 스스로 끝낸 두 경로는 finally가 본문 실행의 일부라 먼저 돈다.
    expect(await runOrdered('sync', 'throw')).toEqual([
      'genFinally',
      'scopeFin(Failure)',
      'terminate:Failure',
    ]);
    expect(await runOrdered('sync', 'done')).toEqual([
      'genFinally',
      'scopeFin(Success)',
      'terminate:Success',
    ]);
    expect(await runOrdered('sync', 'take')).toEqual([
      'scopeFin(Interrupt)',
      'genFinally',
      'terminate:Success',
    ]);
  });

  it('비동기 자기 종료도 본문 finally가 끝난 뒤 하류에 알린다', async () => {
    // finally의 await가 끝나기 전에 종료가 나가면 소비자의 재시도가 덜 풀린 자원과 경합한다.
    expect(await runOrdered('async', 'fail')).toEqual([
      'scopeFin(Failure)',
      'genFinally',
      'terminate:Failure',
    ]);
    expect(await runOrdered('async', 'exec')).toEqual([
      'scopeFin(Failure)',
      'genFinally',
      'terminate:Failure',
    ]);
    expect(await runOrdered('async', 'throw')).toEqual([
      'genFinally',
      'scopeFin(Failure)',
      'terminate:Failure',
    ]);
    expect(await runOrdered('async', 'done')).toEqual([
      'genFinally',
      'scopeFin(Success)',
      'terminate:Success',
    ]);
    // 바깥 종료는 보낼 종료가 없어 정리를 기다리지 않는다.
    expect(await runOrdered('async', 'take')).toEqual([
      'scopeFin(Interrupt)',
      'terminate:Success',
      'genFinally',
    ]);
  });

  it('toAsyncIterable 소비자는 본문 finally의 비동기 정리가 끝난 뒤 거부를 받는다', async () => {
    const log: string[] = [];
    const iterator = Stream.gen(async function* () {
      try {
        yield* Stream.emit(1);
        yield* Effect.fail('x');
      } finally {
        await new Promise<void>(resolve => setTimeout(resolve, 5));
        log.push('cleanup done');
      }
    }).toAsyncIterable();

    expect(await iterator.next()).toEqual({ done: false, value: 1 });
    await iterator.next().then(
      () => log.push('next resolved'),
      (error: unknown) => log.push(`next rejected:${String(error)}`)
    );

    expect(log).toEqual(['cleanup done', 'next rejected:x']);
  });

  it.each(kinds)(
    '%s — 자기 종료 정리 중 하류가 Cancel하면 종료를 보내지 않는다',
    async kind => {
      const probe = drive<number, string | UnknownError>();
      const stream =
        kind === 'sync'
          ? Stream.gen(function* () {
              try {
                yield* Stream.emit(1);
                yield* Effect.fail('x');
              } finally {
                probe.cancel();
              }
            })
          : Stream.gen(async function* () {
              try {
                yield* Stream.emit(1);
                yield* Effect.fail('x');
              } finally {
                probe.cancel();
              }
            });
      stream.run(makeRootEnv(), probe.sink);

      probe.pull();
      await tick();
      probe.pull();
      await tick();

      // 떠난 소비자에게 종료를 보내면 Cancel 뒤 신호다.
      expect(probe.values).toEqual([1]);
      expect(probe.exits).toEqual([]);
    }
  );

  it.each(kinds)(
    '%s — 자기 종료 정리 중 하류가 Cancel하고 정리가 던지면 종료 없이 그 실패를 보고한다',
    async kind => {
      const boom = new Error('cleanup boom');
      const probe = recordSignals<number, string>();
      const stream =
        kind === 'sync'
          ? Stream.gen(function* () {
              try {
                yield* Stream.emit(1);
                yield* Effect.fail('x');
              } finally {
                probe.cancel();
                raise(boom);
              }
            })
          : Stream.gen(async function* () {
              try {
                yield* Stream.emit(1);
                yield* Effect.fail('x');
              } finally {
                probe.cancel();
                raise(boom);
              }
            });
      const captured = captureUnhandled();
      try {
        stream.run(makeRootEnv(), probe.sink);
        probe.pull();
        await tick();
        // 종료를 건너뛰면 정리 실패를 실어 보낼 자리도 없다 — 던지지 않고 훅으로 넘긴다.
        expect(() => probe.pull()).not.toThrow();
        await tick();

        expect(probe.log).toEqual(['Start', 'Push:1']);
        await captured.flush();
        expect(captured.errors).toEqual([boom]);
      } finally {
        captured.restore();
      }
    }
  );

  it('동기 자기 종료의 종료 배달이 던지면 그 throw가 Pull 호출부로 가고 정리 실패는 보고된다', async () => {
    const terminateBoom = new Error('terminate boom');
    const cleanupBoom = new Error('cleanup boom');
    const probe = recordSignals<number, string>();
    // 종료를 적은 뒤 그 배달을 던진다.
    const sink: Sink<number, string> = signal => {
      probe.sink(signal);
      if (signal.tag === SinkSignalKind.Terminate) throw terminateBoom;
    };
    Stream.gen(function* () {
      try {
        yield* Stream.emit(1);
        yield* Effect.fail('x');
      } finally {
        raise(cleanupBoom);
      }
    }).run(makeRootEnv(), sink);
    const captured = captureUnhandled();
    try {
      probe.pull();
      // 호출부는 하나라 종료 배달의 throw가 차지하고 정리 실패는 훅으로 비켜난다.
      expect(() => probe.pull()).toThrow(terminateBoom);

      expect(probe.log).toEqual(['Start', 'Push:1', 'Terminate:Failure:x']);
      await captured.flush();
      expect(captured.errors).toEqual([cleanupBoom]);
    } finally {
      captured.restore();
    }
  });

  it('비동기 자기 종료의 정리를 기다리는 동안 scope가 닫히면 정리가 끝나도 종료를 보내지 않는다', async () => {
    const log: string[] = [];
    const env = makeRootEnv();
    const probe = recordSignals<number, string>();
    let finishCleanup: () => void = () => undefined;
    Stream.gen(async function* () {
      try {
        yield* Stream.emit(1);
        yield* Effect.fail('x');
      } finally {
        await new Promise<void>(resolve => {
          finishCleanup = resolve;
        });
        log.push('cleanup done');
      }
    }).run(env, probe.sink);

    probe.pull();
    await tick();
    probe.pull();
    await tick();
    env.scope.close(Exit.interrupt);
    finishCleanup();
    await tick();

    // backstop이 이음매를 닫지 않으면 정리 뒤 종료가 이미 해제된 구독에 간다.
    expect(log).toEqual(['cleanup done']);
    expect(probe.log).toEqual(['Start', 'Push:1']);
  });

  it('비동기 자기 종료는 finally가 끝나지 않으면 종료하지 않고 Cancel로 회수된다', async () => {
    const probe = drive<number, string | UnknownError>();
    Stream.gen(async function* () {
      try {
        yield* Stream.emit(1);
        yield* Effect.fail('x');
      } finally {
        await new Promise<void>(() => undefined);
      }
    }).run(makeRootEnv(), probe.sink);

    probe.pull();
    await tick();
    probe.pull();
    await tick();
    await tick();
    await tick();

    // 선언된 대가 — 종료는 정리 완주 뒤라 끝나지 않는 finally는 종료도 막는다.
    expect(probe.values).toEqual([1]);
    expect(probe.exits).toEqual([]);
    expect(() => probe.cancel()).not.toThrow();
    await tick();
    expect(probe.exits).toEqual([]);
  });
});

describe('stream 빌더 — 본문 실행 중 Cancel', () => {
  it.each(kinds)(
    '%s — 본문이 yield 사이에서 자기 구독을 Cancel해도 gen finally가 돌고 Cancel 뒤 exec·값이 없다',
    async kind => {
      const log: string[] = [];
      const stop = Subject.make<string>();
      const afterCancel = Effect.make<void, never, never>(() => {
        log.push('exec-after-cancel');
        return { _tag: 'Value', value: undefined };
      });
      const stream =
        kind === 'sync'
          ? Stream.gen(function* ({ signal }) {
              signal.addEventListener('abort', () => log.push('listener'));
              yield* Effect.addFinalizer(() => log.push('body-finalizer'));
              try {
                yield* Stream.emit(1);
                log.push('body: stop.push()');
                stop.push('x');
                log.push(`body: after stop.push aborted=${signal.aborted}`);
                yield* afterCancel;
                yield* Stream.emit(2);
              } finally {
                log.push('gen-finally');
              }
            })
          : Stream.gen(async function* ({ signal }) {
              signal.addEventListener('abort', () => log.push('listener'));
              yield* Effect.addFinalizer(() => log.push('body-finalizer'));
              try {
                yield* Stream.emit(1);
                log.push('body: stop.push()');
                stop.push('x');
                log.push(`body: after stop.push aborted=${signal.aborted}`);
                yield* afterCancel;
                yield* Stream.emit(2);
              } finally {
                log.push('gen-finally');
              }
            });
      const captured = captureUnhandled();
      try {
        await runLogged(stream.takeUntil(stop.asStream()), log);
        await tick();

        // 실행 중 생성기의 return()은 거부된다 — 그 자리에서 부르면 finally가 사라지고 본문이 계속 돈다.
        expect(log).toEqual([
          'next:1',
          'body: stop.push()',
          'listener',
          'body-finalizer',
          'terminate:Success',
          'body: after stop.push aborted=true',
          'gen-finally',
        ]);
        await captured.flush();
        expect(captured.errors).toEqual([]);
      } finally {
        captured.restore();
      }
    }
  );

  it('raw sink가 본문 실행 중 Cancel하면 그 걸음의 값을 배달하지 않는다', () => {
    const log: string[] = [];
    let talkback: Talkback = noopTalkback;
    const sink: Sink<number, never> = signal => {
      if (signal.tag === SinkSignalKind.Start) {
        talkback = signal.talkback;
      } else if (signal.tag === SinkSignalKind.Push) {
        log.push(`sink-push:${signal.value}`);
      } else {
        log.push(`sink-terminate:${describeExit(signal.exit)}`);
      }
    };
    Stream.gen(function* () {
      try {
        yield* Stream.emit(1);
        log.push('body: self-cancel');
        talkback(TalkbackKind.Cancel);
        yield* Stream.emit(2);
      } finally {
        log.push('gen-finally');
      }
    }).run(makeRootEnv(), sink);

    talkback(TalkbackKind.Pull);
    talkback(TalkbackKind.Pull);
    log.push('after-pulls');

    expect(log).toEqual([
      'sink-push:1',
      'body: self-cancel',
      'gen-finally',
      'after-pulls',
    ]);
  });

  it.each(kinds)(
    '%s — Cancel 뒤 본문이 던진 오류는 종료 뒤 신호로 버린다',
    async kind => {
      const log: string[] = [];
      const probe = drive<number, UnknownError>();
      const stream =
        kind === 'sync'
          ? Stream.gen(function* ({ signal }) {
              try {
                yield* Stream.emit(1);
                probe.cancel();
                if (signal.aborted) {
                  throw new Error('aborted-throw');
                }
                yield* Stream.emit(2);
              } finally {
                log.push('gen-finally');
              }
            })
          : Stream.gen(async function* ({ signal }) {
              try {
                yield* Stream.emit(1);
                probe.cancel();
                if (signal.aborted) {
                  throw new Error('aborted-throw');
                }
                yield* Stream.emit(2);
              } finally {
                log.push('gen-finally');
              }
            });
      const captured = captureUnhandled();
      try {
        stream.run(makeRootEnv(), probe.sink);
        probe.pull();
        await tick();
        // 전파하면 Pull이 던지고, 보고하면 abort로 끊긴 fetch마다 훅이 울린다.
        expect(() => probe.pull()).not.toThrow();
        await tick();

        expect(log).toEqual(['gen-finally']);
        expect(probe.values).toEqual([1]);
        expect(probe.exits).toEqual([]);
        await captured.flush();
        expect(captured.errors).toEqual([]);
      } finally {
        captured.restore();
      }
    }
  );

  it.each(kinds)(
    '%s — 본문 실행 중 scope가 닫혀도 gen finally는 다음 yield 뒤에 돈다',
    async kind => {
      const log: string[] = [];
      const env = makeRootEnv();
      const probe = drive<number, UnknownError>();
      const stream =
        kind === 'sync'
          ? Stream.gen(function* () {
              try {
                yield* Stream.emit(1);
                env.scope.close(Exit.interrupt);
                yield* Stream.emit(2);
              } finally {
                log.push('gen-finally');
              }
            })
          : Stream.gen(async function* () {
              try {
                yield* Stream.emit(1);
                env.scope.close(Exit.interrupt);
                yield* Stream.emit(2);
              } finally {
                log.push('gen-finally');
              }
            });
      const captured = captureUnhandled();
      try {
        stream.run(env, probe.sink);
        probe.pull();
        await tick();
        probe.pull();
        await tick();

        expect(log).toEqual(['gen-finally']);
        expect(probe.values).toEqual([1]);
        expect(probe.exits).toEqual([]);
        await captured.flush();
        expect(captured.errors).toEqual([]);
      } finally {
        captured.restore();
      }
    }
  );
  it.each(['Emit', 'Fail', 'throw'] as const)(
    'exec 안에서 scope가 닫히면 그 instruction의 결과(%s)를 하류에 내지 않는다',
    outcome => {
      const log: string[] = [];
      const env = makeRootEnv();
      const probe = recordSignals<number, string>();
      const closing = Effect.make<void, string, never>(() => {
        env.scope.close(Exit.interrupt);
        if (outcome === 'throw') {
          throw new Error('late');
        }
        return outcome === 'Emit'
          ? { _tag: 'Emit', value: 9 }
          : { _tag: 'Fail', error: 'late' };
      });
      Stream.gen(function* () {
        try {
          yield* Stream.emit(1);
          yield* closing;
          yield* Stream.emit(2);
        } finally {
          log.push('gen-finally');
        }
      }).run(env, probe.sink);

      probe.pull();
      probe.pull();

      // exec 뒤 정지를 다시 보지 않으면 backstop이 끝낸 구독에 값이나 종료를 지어낸다.
      expect(probe.log).toEqual(['Start', 'Push:1']);
      expect(log).toEqual(['gen-finally']);
    }
  );

  it.each(['Fail', 'throw'] as const)(
    '비동기 — exec 안에서 scope가 닫히면 그 instruction의 결과(%s)로 정리를 다시 열지 않는다',
    async outcome => {
      const log: string[] = [];
      const env = makeRootEnv();
      const probe = recordSignals<number, string>();
      const closing = Effect.make<void, string, never>(() => {
        env.scope.close(Exit.interrupt);
        if (outcome === 'throw') {
          throw new Error('late');
        }
        return { _tag: 'Fail', error: 'late' };
      });
      Stream.gen(async function* () {
        try {
          yield* Stream.emit(1);
          yield* closing;
        } finally {
          yield* release(log);
          log.push('after');
        }
      }).run(env, probe.sink);

      probe.pull();
      await tick();
      probe.pull();
      await tick();
      await tick();

      // backstop이 연 정리에 두 번째 return()이 겹치면 finally가 yield*에서 끊겨 꼬리가 사라진다.
      expect(log).toEqual(['release via yield*', 'after']);
      expect(probe.log).toEqual(['Start', 'Push:1']);
    }
  );

  it.each(kinds)(
    '%s — 본문 실행 중 scope가 닫힌 뒤 본문이 던진 오류도 종료 뒤 신호로 버린다',
    async kind => {
      const log: string[] = [];
      const env = makeRootEnv();
      const probe = recordSignals<number, never>();
      const stream =
        kind === 'sync'
          ? Stream.gen(function* () {
              try {
                yield* Stream.emit(1);
                env.scope.close(Exit.interrupt);
                throw new Error('late');
              } finally {
                log.push('gen-finally');
              }
            })
          : Stream.gen(async function* () {
              try {
                yield* Stream.emit(1);
                env.scope.close(Exit.interrupt);
                throw new Error('late');
              } finally {
                log.push('gen-finally');
              }
            });
      const captured = captureUnhandled();
      try {
        stream.run(env, probe.sink);
        probe.pull();
        await tick();
        // backstop은 하류 Cancel 래치를 세우지 않는다 — 정지 뒤 폐기만이 지어낸 종료를 막는다.
        expect(() => probe.pull()).not.toThrow();
        await tick();

        expect(probe.log).toEqual(['Start', 'Push:1']);
        expect(log).toEqual(['gen-finally']);
        await captured.flush();
        expect(captured.errors).toEqual([]);
      } finally {
        captured.restore();
      }
    }
  );
});

describe('stream 빌더 — AbortSignal의 순서와 범위', () => {
  /** listener·body finalizer·gen finally가 abort 상태와 함께 log에 남는 무한 본문. */
  const observed = (kind: Kind, log: string[]) =>
    kind === 'sync'
      ? Stream.gen(function* ({ signal }) {
          signal.addEventListener('abort', () => log.push('listener'));
          yield* Effect.addFinalizer(() =>
            log.push(`body-finalizer(aborted=${signal.aborted})`)
          );
          try {
            while (true) yield* Stream.emit(0);
          } finally {
            log.push(`gen-finally(aborted=${signal.aborted})`);
          }
        })
      : Stream.gen(async function* ({ signal }) {
          signal.addEventListener('abort', () => log.push('listener'));
          yield* Effect.addFinalizer(() =>
            log.push(`body-finalizer(aborted=${signal.aborted})`)
          );
          try {
            while (true) yield* Stream.emit(0);
          } finally {
            log.push(`gen-finally(aborted=${signal.aborted})`);
          }
        });

  it('동기 Cancel은 반환 전에 listener·body finalizer·gen finally를 모두 마친다', () => {
    const log: string[] = [];
    const probe = drive<number, UnknownError>();
    observed('sync', log).run(makeRootEnv(), probe.sink);

    probe.pull();
    log.push('call');
    probe.cancel();
    log.push('returned');

    expect(log).toEqual([
      'call',
      'listener',
      'body-finalizer(aborted=true)',
      'gen-finally(aborted=true)',
      'returned',
    ]);
  });

  it('비동기 Cancel은 listener·body finalizer까지 반환 전이고 gen finally는 그 뒤다', async () => {
    const log: string[] = [];
    const probe = drive<number, UnknownError>();
    observed('async', log).run(makeRootEnv(), probe.sink);

    probe.pull();
    await tick();
    log.push('call');
    probe.cancel();
    log.push('returned');
    await tick();

    expect(log).toEqual([
      'call',
      'listener',
      'body-finalizer(aborted=true)',
      'returned',
      'gen-finally(aborted=true)',
    ]);
  });

  it.each(kinds)(
    '%s — scope backstop에서는 부모가 닫은 body scope가 abort보다 먼저다',
    async kind => {
      const log: string[] = [];
      const env = makeRootEnv();
      const probe = drive<number, UnknownError>();
      observed(kind, log).run(env, probe.sink);

      probe.pull();
      await tick();
      log.push('call');
      env.scope.close(Exit.interrupt);
      log.push('returned');
      await tick();

      // body scope는 부모의 자식이라 LIFO로 backstop보다 먼저 닫힌다 — 원인은 signal이 아니라 Exit로 가른다.
      expect(log).toEqual(
        kind === 'sync'
          ? [
              'call',
              'body-finalizer(aborted=false)',
              'listener',
              'gen-finally(aborted=true)',
              'returned',
            ]
          : [
              'call',
              'body-finalizer(aborted=false)',
              'listener',
              'returned',
              'gen-finally(aborted=true)',
            ]
      );
    }
  );

  it('동기 본문이 스스로 끝내면 abort하지 않는다 — 정상 종료·타입드 Fail·본문 throw', () => {
    const seen: boolean[] = [];
    const ok = collect(
      Stream.gen(function* ({ signal }) {
        try {
          yield* Stream.emit(1);
        } finally {
          seen.push(signal.aborted);
        }
      })
    );
    const failed = collect(
      Stream.gen(function* ({ signal }) {
        try {
          yield* Stream.emit(1);
          yield* Effect.fail('boom');
        } finally {
          seen.push(signal.aborted);
        }
      })
    );
    const thrown = collect(
      Stream.gen(function* ({ signal }) {
        try {
          yield* Stream.emit(1);
          throw new Error('body');
        } finally {
          seen.push(signal.aborted);
        }
      })
    );

    expect(seen).toEqual([false, false, false]);
    expect([ok.exit, failed.exit, thrown.exit].map(describeExit)).toEqual([
      'Success',
      'Failure:boom',
      'Failure:UE(body)',
    ]);
  });

  it('abort의 reason은 AbortError다', () => {
    let captured: AbortSignal | undefined;
    const probe = drive<number, UnknownError>();
    Stream.gen(function* ({ signal }) {
      captured = signal;
      while (true) yield* Stream.emit(0);
    }).run(makeRootEnv(), probe.sink);

    probe.pull();
    probe.cancel();

    // fetch가 거부할 때 싣는 값이라 reason을 바꾸면 본문의 오류 판별이 갈린다.
    const reason: unknown = captured?.reason;
    expect(reason).toBeInstanceOf(DOMException);
    expect((reason as DOMException).name).toBe('AbortError');
  });

  it('Cancel 뒤 aborted를 확인해 return하는 본문도 gen finally에 닿는다', () => {
    const log: string[] = [];
    const probe = drive<number, UnknownError>();
    Stream.gen(function* ({ signal }) {
      try {
        yield* Stream.emit(1);
        probe.cancel();
        if (signal.aborted) return;
        yield* Stream.emit(2);
      } finally {
        log.push('gen-finally');
      }
    }).run(makeRootEnv(), probe.sink);

    probe.pull();
    probe.pull();

    expect(log).toEqual(['gen-finally']);
    expect(probe.values).toEqual([1]);
    expect(probe.exits).toEqual([]);
  });
});

describe('stream 빌더 — genFn 경계', () => {
  /** 생성기를 만들기 전에 던지는 genFn — function* 본문이 아닌 저자 코드의 throw다. */
  const boom = () =>
    Stream.gen((): Generator<EffectInstruction<void, never, never, number>> => {
      throw new Error('factory');
    });

  /** 종료만 적는 구독 — 종료가 정확히 한 번인지 본다. */
  const exitsOf = <A, E>(stream: Stream<A, E, never>) => {
    const exits: string[] = [];
    stream.subscribe({ terminate: exit => exits.push(describeExit(exit)) });
    return exits;
  };

  it('genFn이 던지면 Start 뒤 Failure(UnknownError) 1회로 끝난다 — 프레임이 달라도 같다', async () => {
    const direct = collect(boom());
    const viaSleep = exitsOf(Stream.sleep(1).flatMap(boom));
    const subject = Subject.make<number>();
    const viaSubject = exitsOf(subject.asStream().flatMap(boom));
    const viaFail = exitsOf(Stream.fail('e').catchAll(boom));
    const viaReject = exitsOf(
      Stream.fromPromise(() => Promise.reject(new Error('e'))).catchAll(boom)
    );

    // hot 생산자로 저자 결함이 역류하지 않는다.
    expect(() => subject.push(1)).not.toThrow();
    await new Promise<void>(resolve => setTimeout(resolve, 20));

    expect(describeExit(direct.exit)).toBe('Failure:UE(factory)');
    expect(viaSleep).toEqual(['Failure:UE(factory)']);
    expect(viaSubject).toEqual(['Failure:UE(factory)']);
    expect(viaFail).toEqual(['Failure:UE(factory)']);
    expect(viaReject).toEqual(['Failure:UE(factory)']);
  });

  it('genFn이 생성기가 아닌 값을 돌려주면 같은 Failure(TypeError)다', () => {
    for (const value of [null, {}]) {
      const notGen = (() => value) as unknown as () => Generator<
        EffectInstruction<void, never, never, number>
      >;
      const { exit } = collect(Stream.gen(notGen));
      const defect = defectOf(exit);
      expect(defect).toBeInstanceOf(TypeError);
      expect((defect as TypeError).message).toBe(
        'Stream.gen: genFn must return a Generator or AsyncGenerator'
      );
    }
  });

  it('genFn throw는 하류 catchAll이 잡는다', () => {
    const { values, exit } = collect(boom().catchAll(() => Stream.of('rec')));

    // 동기 프레임에서 관통시키면 터미널이 접어 catchAll이 못 본다.
    expect(values).toEqual(['rec']);
    expect(describeExit(exit)).toBe('Success');
  });

  it.each(kinds)(
    '%s — 드라이버 시작의 Start 배달 throw는 genFn 결함으로 접지 않고 run 호출부로 간다',
    kind => {
      const boom = new Error('start boom');
      const signals: string[] = [];
      const sink: Sink<number, never> = signal => {
        if (signal.tag === SinkSignalKind.Start) {
          signals.push('Start');
          if (signals.length === 1) {
            throw boom;
          }
        } else {
          signals.push(
            signal.tag === SinkSignalKind.Push ? 'Push' : 'Terminate'
          );
        }
      };
      const stream =
        kind === 'sync'
          ? Stream.gen(function* () {
              yield* Stream.emit(1);
            })
          : Stream.gen(async function* () {
              yield* Stream.emit(1);
            });

      // 시작을 genFn의 try 안에 두면 이 throw가 Failure로 접혀 Start가 한 번 더 간다.
      expect(() => stream.run(makeRootEnv(), sink)).toThrow(boom);
      expect(signals).toEqual(['Start']);
    }
  );

  it.each(kinds)(
    '%s — 닫힌 scope로 run하면 본문을 실행하지 않고 Start만 온다',
    async kind => {
      const bodyLog: string[] = [];
      const env = makeRootEnv();
      env.scope.close(Exit.success);
      const probe = recordSignals<number, never>();
      const stream =
        kind === 'sync'
          ? Stream.gen(function* () {
              bodyLog.push('body');
              yield* Stream.emit(1);
            })
          : Stream.gen(async function* () {
              bodyLog.push('body');
              yield* Stream.emit(1);
            });
      stream.run(env, probe.sink);

      probe.pull();
      probe.pull();
      await tick();

      expect(probe.log).toEqual(['Start']);
      expect(bodyLog).toEqual([]);
    }
  );
});
