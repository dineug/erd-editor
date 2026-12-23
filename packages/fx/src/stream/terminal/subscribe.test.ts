import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vite-plus/test';

import { Exit, type UnknownError } from '@/core/exit';
import { Effect } from '@/effect';
import { Stream } from '@/stream';
import { push, start, terminate } from '@/stream/sink-signal';
import { Subject } from '@/stream/subject';
import type { Observer } from '@/stream/terminal/subscribe';
import { SinkSignalKind, type Talkback, TalkbackKind } from '@/stream/types';
import {
  callbagConsumer,
  captureRejections,
  captureUnhandled,
  collect,
  countedHub,
  defectOf,
  interruptAfterOne,
  listenerSource,
  messagesOf,
} from '@/test-utils';

/** 등록된 리스너를 세는 EventTarget — Cancel과 백스톱이 같은 리스너를 두 번 떼도 한 번만 센다. */
const listenerProbe = () => {
  const target = new EventTarget();
  const live = new Set<unknown>();
  const add = target.addEventListener.bind(target);
  const remove = target.removeEventListener.bind(target);
  target.addEventListener = (type, listener, options) => {
    live.add(listener);
    add(type, listener, options);
  };
  target.removeEventListener = (type, listener, options) => {
    live.delete(listener);
    remove(type, listener, options);
  };
  return { target, live };
};

/** Pull마다 1부터 count까지 하나씩 내고 끝나는 상류 — 해지와 scope 해제를 지켜본다. */
const pulledSource = (
  count: number,
  onRelease?: (exit: Exit<unknown, unknown>) => void
) => {
  const cancelSpy = vi.fn();
  const source = Stream.make<number, never, never>((env, sink) => {
    if (onRelease) env.scope.addFinalizer(onRelease);
    let next = 1;
    let closed = false;
    sink(
      start(signal => {
        if (closed) return;
        if (signal === TalkbackKind.Cancel) {
          closed = true;
          cancelSpy();
          return;
        }
        if (next <= count) {
          sink(push(next++));
          return;
        }
        closed = true;
        sink(terminate(Exit.success));
      })
    );
  });
  return { source, cancelSpy };
};

describe('subscribe (유일 터미널)', () => {
  it('동기 소스는 next로 모든 값을 보고 terminate(Success)로 끝난다', () => {
    const seen: number[] = [];
    let exit: Exit<void, UnknownError> | undefined;
    Stream.of(1, 2, 3).subscribe({
      next: v => seen.push(v),
      terminate: e => {
        exit = e;
      },
    });
    expect(seen).toEqual([1, 2, 3]);
    expect(exit && Exit.isSuccess(exit)).toBe(true);
  });

  it('pull-backpressure: 값을 하나씩 당긴다(직렬)', () => {
    const pulls: number[] = [];
    let counter = 0;
    const source = Stream.make<number, never, never>((_env, sink) => {
      let closed = false;
      const talkback: Talkback = signal => {
        if (closed) return;
        if (signal === TalkbackKind.Cancel) {
          closed = true;
          return;
        }
        pulls.push(++counter);
        if (counter <= 3) {
          sink(push(counter));
        } else {
          sink(terminate(Exit.success));
        }
      };
      sink(start(talkback));
    });

    const seen: number[] = [];
    source.subscribe({
      next: v => {
        expect(pulls.length).toBe(seen.length + 1);
        seen.push(v);
      },
    });
    expect(seen).toEqual([1, 2, 3]);
  });

  it('정상 완료 시 root scope finalizer가 Success로 실행된다', () => {
    const seenExit: Array<Exit<unknown, unknown>> = [];
    const source = Stream.make<number, never, never>((env, sink) => {
      env.scope.addFinalizer(exit => seenExit.push(exit));
      const talkback: Talkback = signal => {
        if (signal === TalkbackKind.Pull) {
          sink(terminate(Exit.success));
        }
      };
      sink(start(talkback));
    });
    source.subscribe({});
    expect(seenExit).toHaveLength(1);
    expect(Exit.isSuccess(seenExit[0])).toBe(true);
  });

  it('소비자 next가 throw하면 보고하고 다음 값을 당긴다 — 상류를 취소하지 않고 Success로 끝난다', async () => {
    const captured = captureUnhandled();
    try {
      const { source, cancelSpy } = pulledSource(3);
      const seen: number[] = [];
      const exits: Array<Exit<void, UnknownError>> = [];
      source.subscribe({
        next: v => {
          seen.push(v);
          throw new Error(`consumer boom ${v}`);
        },
        terminate: e => exits.push(e),
      });
      expect(seen).toEqual([1, 2, 3]);
      expect(exits).toEqual([Exit.success]);
      expect(cancelSpy).not.toHaveBeenCalled();
      await captured.flush();
      expect(messagesOf(captured.errors)).toEqual([
        'consumer boom 1',
        'consumer boom 2',
        'consumer boom 3',
      ]);
    } finally {
      captured.restore();
    }
  });

  it('fail는 terminate(Failure)로 끝난다', () => {
    let exit: Exit<void, string | UnknownError> | undefined;
    Stream.fail('boom').subscribe({
      terminate: e => {
        exit = e;
      },
    });
    expect(exit && Exit.isFailure(exit)).toBe(true);
    if (exit && Exit.isFailure(exit)) {
      expect(exit.error).toBe('boom');
    }
  });

  it('collect 헬퍼: 값 배열 + Success exit', () => {
    const { exit, values } = collect(Stream.of(10, 20));
    expect(values).toEqual([10, 20]);
    expect(Exit.isSuccess(exit)).toBe(true);
  });

  it('비동기 소스는 값 전달 후 terminate(Success)로 끝난다', async () => {
    const seen: number[] = [];
    let exit: Exit<void, UnknownError> | undefined;
    Stream.fromPromise(() => Promise.resolve(42)).subscribe({
      next: v => seen.push(v),
      terminate: e => {
        exit = e;
      },
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(seen).toEqual([42]);
    expect(exit && Exit.isSuccess(exit)).toBe(true);
  });

  it('dispose()는 상류를 취소하고 terminate를 부르지 않으며 늦은 값을 버린다', () => {
    vi.useFakeTimers();
    try {
      const seen: number[] = [];
      const terminateSpy = vi.fn();
      const cancelSpy = vi.fn();
      // pull되면 타이머 후 값을 내보내려는 소스 — dispose가 먼저 끊는다.
      const slow = Stream.make<number, never, never>((_env, sink) => {
        let closed = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const talkback: Talkback = signal => {
          if (closed) return;
          if (signal === TalkbackKind.Cancel) {
            closed = true;
            cancelSpy();
            if (timer !== undefined) {
              clearTimeout(timer);
            }
            return;
          }
          timer = setTimeout(() => {
            if (closed) return;
            sink(push(1));
          }, 1000);
        };
        sink(start(talkback));
      });

      const dispose = slow.subscribe({
        next: v => seen.push(v),
        terminate: terminateSpy,
      });
      dispose(); // in-flight 취소
      expect(cancelSpy).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(2000);
      expect(seen).toEqual([]);
      expect(terminateSpy).not.toHaveBeenCalled(); // 떠난 consumer 역통지 없음

      dispose(); // 멱등 — 추가 호출 no-op
      expect(cancelSpy).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('unhandled-rejection 안전: 거부되는 비동기 소스도 terminate(Failure(UnknownError))', async () => {
    const unhandled = captureRejections();
    try {
      let exit: Exit<void, UnknownError> | undefined;
      Stream.fromPromise<number>(() =>
        Promise.reject(new Error('async boom'))
      ).subscribe({
        terminate: e => {
          exit = e;
        },
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(
        exit && Exit.isFailure(exit) && Exit.isUnknownError(exit.error)
      ).toBe(true);
      // Node의 rejection 판정은 마이크로태스크 큐가 빈 뒤에 선다 — 매크로태스크 경계를 지나 단정한다.
      await new Promise<void>(resolve => setTimeout(resolve, 0));
      expect(unhandled.rejections).toEqual([]);
    } finally {
      unhandled.restore();
    }
  });

  it('완료 후 dispose()는 no-op(상류 재취소 없음)', () => {
    const cancelSpy = vi.fn();
    const source = Stream.make<number, never, never>((_env, sink) => {
      const talkback: Talkback = signal => {
        if (signal === TalkbackKind.Cancel) {
          cancelSpy();
        } else {
          sink(terminate(Exit.success));
        }
      };
      sink(start(talkback));
    });
    let exit: Exit<void, UnknownError> | undefined;
    const dispose = source.subscribe({
      terminate: e => {
        exit = e;
      },
    });
    expect(exit && Exit.isSuccess(exit)).toBe(true);
    dispose(); // 이미 종료 — no-op
    expect(cancelSpy).not.toHaveBeenCalled();
  });

  it('collect 헬퍼: 비동기 소스면 throw(동기 종료 가드)', () => {
    expect(() => collect(Stream.fromPromise(() => Promise.resolve(1)))).toThrow(
      /비동기/
    );
  });

  it('dispose()는 root scope finalizer를 Interrupt로 정확히 1회 실행한다', () => {
    const seenExit: Array<Exit<unknown, unknown>> = [];
    const source = Stream.make<number, never, never>((env, sink) => {
      env.scope.addFinalizer(exit => seenExit.push(exit));
      const talkback: Talkback = () => {};
      sink(start(talkback));
    });
    const dispose = source.subscribe({});
    dispose();
    expect(seenExit).toHaveLength(1);
    expect(Exit.isInterrupt(seenExit[0])).toBe(true);
    dispose(); // 멱등 — 재실행 없음
    expect(seenExit).toHaveLength(1);
  });

  it('소비자 next throw는 root scope를 닫지 않는다 — finalizer는 완료 때 Success로 정확히 1회 돈다', async () => {
    const captured = captureUnhandled();
    try {
      const seenExit: Array<Exit<unknown, unknown>> = [];
      const closedDuringNext: number[] = [];
      const { source, cancelSpy } = pulledSource(2, exit =>
        seenExit.push(exit)
      );
      source.subscribe({
        next: () => {
          closedDuringNext.push(seenExit.length);
          throw new Error('consumer boom');
        },
      });
      expect(closedDuringNext).toEqual([0, 0]);
      expect(cancelSpy).not.toHaveBeenCalled();
      expect(seenExit).toEqual([Exit.success]);
      await captured.flush();
      expect(messagesOf(captured.errors)).toEqual([
        'consumer boom',
        'consumer boom',
      ]);
    } finally {
      captured.restore();
    }
  });
});

describe('subscribe — 중첩 scope 경계별 자동 해제(e2e)', () => {
  // gen + flatMap + addFinalizer 합성 → 정상 완료 시 경계별 LIFO 해제.
  it('정상 완료: 각 경계의 finalizer가 LIFO로 해제된다', () => {
    const order: string[] = [];
    // outer gen이 1개 값을 내고, flatMap inner도 gen으로 finalizer를 건다.
    const program = Stream.gen(function* () {
      yield* Effect.addFinalizer(() => order.push('outer-fin'));
      yield* Stream.emit(1);
      yield* Stream.emit(2);
    }).flatMap((x: number) =>
      Stream.gen(function* () {
        yield* Effect.addFinalizer(() => order.push(`inner-fin-${x}`));
        yield* Stream.emit(x * 10);
      })
    );

    const seen: number[] = [];
    program.subscribe({ next: v => seen.push(v) });
    expect(seen).toEqual([10, 20]);
    // 각 inner는 자기 범위 종료 시 해제되고, outer gen은 자기 done 시 해제된다.
    // inner-fin-1, inner-fin-2는 각 inner 완료 시점, outer-fin은 outer gen done 시점.
    expect(order).toContain('inner-fin-1');
    expect(order).toContain('inner-fin-2');
    expect(order).toContain('outer-fin');
    // inner-1은 inner-2보다 먼저 끝난다(concurrency=Infinity지만 동기 순차).
    expect(order.indexOf('inner-fin-1')).toBeLessThan(
      order.indexOf('inner-fin-2')
    );
  });

  // 17(dispose). mid-flight dispose → 모든 materialized scope가 Interrupt, 타이머 0.
  it('mid-flight dispose: 모든 경계 finalizer가 Interrupt로 해제되고 타이머 0', () => {
    vi.useFakeTimers();
    try {
      const seen: Array<{ where: string; exit: unknown }> = [];
      // 유한 outer gen(1,2)이 finalizer를 걸고, 각 inner는 sleep(100)으로 늦게 끝난다(dispose 전엔 활성).
      // inner: 마커 finalizer를 inner scope(env.scope)에 걸고, sleep(100) 후 x를 emit한다.
      const innerWithTimer = (x: number) =>
        Stream.make<number, never, never>((env, sink) => {
          env.scope.addFinalizer(e =>
            seen.push({ where: `inner-${x}`, exit: e })
          );
          Stream.sleep(100).run(env, signal => {
            if (signal.tag === SinkSignalKind.Start) {
              signal.talkback(TalkbackKind.Pull);
            } else if (signal.tag === SinkSignalKind.Push) {
              sink(push(x));
            } else {
              sink(terminate(signal.exit));
            }
          });
        });

      const program = Stream.gen(function* () {
        yield* Effect.addFinalizer(e => seen.push({ where: 'outer', exit: e }));
        yield* Stream.emit(1);
        yield* Stream.emit(2);
      }).flatMap((x: number) => innerWithTimer(x));

      const dispose = program.subscribe({ next: () => {} });
      // outer gen은 1,2를 동기로 펼친 뒤 done → outer gen 경계는 Success로 닫힌다(자기 범위는 완료).
      // inner 2개는 sleep 타이머로 아직 활성(타이머 2개).
      expect(vi.getTimerCount()).toBe(2);
      const outer = seen.find(s => s.where === 'outer');
      expect(
        outer && Exit.isSuccess(outer.exit as Exit<unknown, unknown>)
      ).toBe(true);

      dispose(); // mid-flight 취소 → 살아있는 inner들만 Interrupt cascade.
      const inner1 = seen.find(s => s.where === 'inner-1');
      const inner2 = seen.find(s => s.where === 'inner-2');
      expect(
        inner1 && Exit.isInterrupt(inner1.exit as Exit<unknown, unknown>)
      ).toBe(true);
      expect(
        inner2 && Exit.isInterrupt(inner2.exit as Exit<unknown, unknown>)
      ).toBe(true);
      expect(vi.getTimerCount()).toBe(0); // 타이머 누수 0
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('terminate 콜백 throw 보고', () => {
  let captured: ReturnType<typeof captureUnhandled>;
  beforeEach(() => {
    captured = captureUnhandled();
  });
  afterEach(() => captured.restore());

  it('observer.terminate의 throw는 구독 경계를 넘지 않는다', async () => {
    expect(() =>
      Stream.of(1).subscribe({
        terminate: () => {
          throw new Error('cleanup fail');
        },
      })
    ).not.toThrow();
    await captured.flush();
    expect(messagesOf(captured.errors)).toEqual(['cleanup fail']);
  });

  it('next+terminate 이중 throw — Subject fan-out이 끊기지 않는다', async () => {
    const subj = Subject.make<number>();
    const received: number[] = [];
    subj.subscribe({
      next: () => {
        throw new Error('render fail');
      },
      terminate: () => {
        throw new Error('cleanup fail');
      },
    });
    const exits: Array<Exit<void, UnknownError>> = [];
    subj.subscribe({
      next: value => received.push(value),
      terminate: exit => exits.push(exit),
    });
    expect(() => subj.push(1)).not.toThrow();
    expect(() => subj.terminate(Exit.success)).not.toThrow();
    expect(received).toEqual([1]); // 뒤 구독자가 통지를 잃지 않는다
    expect(exits).toEqual([Exit.success]);
    await captured.flush();
    // next의 throw는 구독을 끝내지 않으므로 terminate는 실제 종료에서 불리고, 둘은 따로 보고된다.
    expect(messagesOf(captured.errors)).toEqual([
      'render fail',
      'cleanup fail',
    ]);
  });

  it('terminate는 observer의 메서드로 불린다 — this에 기대는 클래스형 observer도 종료를 받는다', async () => {
    class Recorder {
      readonly log: string[] = [];
      next(value: number) {
        this.log.push(`next:${value}`);
      }
      terminate(exit: Exit<void, UnknownError>) {
        this.log.push(`terminate:${exit._tag}`);
      }
    }
    const recorder = new Recorder();

    Stream.of(1).subscribe(recorder);
    expect(recorder.log).toEqual(['next:1', 'terminate:Success']);
    await captured.flush();
    expect(captured.errors).toEqual([]);
  });
});

describe('dispose 취소 정리 경계(연산자 0개)', () => {
  /**
   * Cancel에서 던지는 상류 — 이 경계의 세 케이스가 공유한다. emit은 run 프레임 밖 배달 통로이고
   * 구독 뒤에만 유효하다: 동기 emit이면 바깥 try/catch가 finish를 대신 태워 검출력이 0이다.
   */
  const teardownThrowingStream = (onFinalize: () => void) => {
    let deliver: ((value: number) => void) | undefined;
    const stream = Stream.make<number, never, never>((env, sink) => {
      env.scope.addFinalizer(onFinalize);
      sink(
        start(signal => {
          if (signal === TalkbackKind.Cancel) throw new Error('teardown boom');
        })
      );
      deliver = value => sink(push(value));
    });
    return { stream, emit: (value: number) => deliver!(value) };
  };

  it('상류 teardown이 던져도 root scope는 닫히고 throw는 소비자에게 전파된다', () => {
    let finalized = 0;
    const { stream } = teardownThrowingStream(() => {
      finalized += 1;
    });

    const dispose = stream.subscribe({ next: () => {} });
    expect(() => dispose()).toThrow('teardown boom'); // 삼키면 호출부가 실패를 못 본다
    expect(finalized).toBe(1); // finally가 없으면 0 — root scope가 영영 안 닫힌다
  });

  it('teardown이 던진 뒤에도 dispose는 멱등이고 종료는 재통지되지 않는다', () => {
    const exits: Array<Exit<void, UnknownError>> = [];
    let finalized = 0;
    const { stream } = teardownThrowingStream(() => {
      finalized += 1;
    });

    const dispose = stream.subscribe({
      next: () => {},
      terminate: exit => exits.push(exit),
    });
    expect(() => dispose()).toThrow('teardown boom');
    expect(() => dispose()).not.toThrow(); // settled 가드 — 두 번째는 no-op
    expect(finalized).toBe(1);
    expect(exits).toEqual([]); // dispose는 terminate 역통지가 없다
  });

  it('비동기 emit의 소비 콜백 throw는 상류를 끊지 않는다 — 보고 1건이고 해지는 소비자의 dispose가 한다', async () => {
    const captured = captureUnhandled();
    try {
      let finalized = 0;
      const exits: Array<Exit<void, UnknownError>> = [];
      const { stream, emit } = teardownThrowingStream(() => {
        finalized += 1;
      });

      const dispose = stream.subscribe({
        next: () => {
          throw new Error('consume boom');
        },
        terminate: exit => exits.push(exit),
      });

      expect(() => emit(1)).not.toThrow();
      expect(finalized).toBe(0);
      expect(exits).toEqual([]);
      expect(() => dispose()).toThrow('teardown boom');
      expect(finalized).toBe(1);
      await captured.flush();
      expect(messagesOf(captured.errors)).toEqual(['consume boom']);
    } finally {
      captured.restore();
    }
  });

  it('비동기 emit 뒤의 Pull이 던지고 상류 Cancel도 던지면 해제·종료 통지가 돌고 Cancel 오류는 보고된다', async () => {
    const captured = captureUnhandled();
    try {
      let finalized = 0;
      const exits: Array<Exit<void, UnknownError>> = [];
      let emit: ((value: number) => void) | undefined;
      Stream.make<number, never, never>((env, sink) => {
        env.scope.addFinalizer(() => {
          finalized += 1;
        });
        sink(
          start(signal => {
            if (signal === TalkbackKind.Cancel) throw new Error('cancel boom');
            if (emit !== undefined) throw new Error('pull boom');
          })
        );
        emit = value => sink(push(value));
      }).subscribe({ terminate: exit => exits.push(exit) });

      // 터미널이 스스로 보낸 Cancel이다 — 생산자(emit 호출부)는 그 오류를 받을 자리가 아니다.
      expect(() => emit!(1)).not.toThrow();
      expect(finalized).toBe(1); // 나열이면 0 — root scope가 영영 안 닫힌다
      expect(exits).toHaveLength(1); // 종료 통지도 함께 스킵된다
      expect((defectOf(exits[0]) as Error).message).toBe('pull boom');
      await captured.flush();
      expect(messagesOf(captured.errors)).toEqual(['cancel boom']);
    } finally {
      captured.restore();
    }
  });
});

describe('subscribe — 실패 정산의 상류 Cancel', () => {
  let captured: ReturnType<typeof captureUnhandled>;
  beforeEach(() => {
    captured = captureUnhandled();
  });
  afterEach(() => captured.restore());

  it('run 프레임에 도착한 throw를 Failure로 접을 때 확보한 talkback에 Cancel을 보낸다 — hot 상류에 구독이 남지 않는다', async () => {
    const subj = Subject.make<number>();
    const { hub, counter } = countedHub(subj);
    const exits: Array<Exit<void, UnknownError>> = [];
    // hot 구독을 쥔 뒤 던지는 파이프라인 결함 — 그 구독을 놓을 수 있는 것은 터미널의 Cancel뿐이다.
    Stream.make<number, never, never>((env, sink) => {
      hub.run(env, sink);
      throw new Error('run-boom');
    }).subscribe({ terminate: e => exits.push(e) });

    expect(exits).toHaveLength(1);
    expect((defectOf(exits[0]) as Error).message).toBe('run-boom');
    expect(counter.subscribers).toBe(0);
    await captured.flush();
    expect(captured.errors).toEqual([]);
  });

  it('실패 정산의 Cancel이 던져도 Failure 통지와 scope 해제는 돌고 Cancel 오류는 보고된다', async () => {
    let finalized = 0;
    const exits: Array<Exit<void, UnknownError>> = [];
    Stream.make<number, never, never>((env, sink) => {
      env.scope.addFinalizer(() => {
        finalized += 1;
      });
      sink(
        start(signal => {
          if (signal === TalkbackKind.Cancel) throw new Error('cancel boom');
        })
      );
      throw new Error('run boom');
    }).subscribe({ terminate: e => exits.push(e) });

    expect(exits).toHaveLength(1);
    expect((defectOf(exits[0]) as Error).message).toBe('run boom');
    expect(finalized).toBe(1);
    await captured.flush();
    expect(messagesOf(captured.errors)).toEqual(['cancel boom']);
  });

  it('비동기 프레임의 Pull이 던지면 이 구독의 Failure로 접고 상류에 Cancel을 보낸다', async () => {
    vi.useFakeTimers();
    try {
      const log: string[] = [];
      const values: number[] = [];
      const exits: Array<Exit<void, UnknownError>> = [];
      let pulls = 0;
      Stream.make<number, never, never>((_env, sink) => {
        sink(
          start(signal => {
            if (signal === TalkbackKind.Cancel) {
              log.push('Cancel');
              return;
            }
            pulls += 1;
            if (pulls === 2) {
              throw new Error('pull boom');
            }
            setTimeout(() => sink(push(pulls)), 1);
          })
        );
      }).subscribe({
        next: v => values.push(v),
        terminate: e => exits.push(e),
      });

      vi.advanceTimersByTime(1);
      expect(values).toEqual([1]);
      expect(exits).toHaveLength(1);
      expect((defectOf(exits[0]) as Error).message).toBe('pull boom');
      expect(log).toEqual(['Cancel']);
    } finally {
      vi.useRealTimers();
    }
    await captured.flush();
    expect(captured.errors).toEqual([]);
  });
});

describe('subscribe — 정지 래치', () => {
  const nameOf = (signal: TalkbackKind) =>
    signal === TalkbackKind.Pull ? 'Pull' : 'Cancel';

  it('Pull이 던진 뒤 Cancel에 동기로 응답한 값과 종료는 소비자에게 닿지 않는다', () => {
    const values: number[] = [];
    const exits: Array<Exit<void, UnknownError>> = [];
    Stream.make<number, never, never>((_env, sink) => {
      sink(
        start(signal => {
          if (signal === TalkbackKind.Cancel) {
            sink(push(1));
            sink(terminate(Exit.success));
            return;
          }
          throw new Error('pull boom');
        })
      );
    }).subscribe({
      next: v => values.push(v),
      terminate: e => exits.push(e),
    });

    expect(values).toEqual([]);
    expect(exits).toHaveLength(1);
    expect((defectOf(exits[0]) as Error).message).toBe('pull boom');
  });

  it('dispose 중 상류가 보낸 값과 종료는 next·terminate에 닿지 않는다', () => {
    const values: string[] = [];
    const exits: Array<Exit<void, UnknownError>> = [];
    const dispose = Stream.make<string, never, never>((_env, sink) => {
      sink(
        start(signal => {
          if (signal === TalkbackKind.Cancel) {
            sink(push('late'));
            sink(terminate(Exit.interrupt));
          }
        })
      );
    }).subscribe({ next: v => values.push(v), terminate: e => exits.push(e) });

    dispose();
    expect(values).toEqual([]);
    expect(exits).toEqual([]);
  });

  it('next 안에서 dispose하면 그 뒤 Pull을 보내지 않는다', () => {
    vi.useFakeTimers();
    try {
      const log: string[] = [];
      const holder: { dispose?: () => void } = {};
      holder.dispose = Stream.make<number, never, never>((_env, sink) => {
        sink(
          start(signal => {
            log.push(nameOf(signal));
            if (signal === TalkbackKind.Pull) {
              setTimeout(() => sink(push(0)), 1);
            }
          })
        );
      }).subscribe({ next: () => holder.dispose?.() });

      vi.advanceTimersByTime(5);
      expect(log).toEqual(['Pull', 'Cancel']);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('종료 뒤 도착한 Start에는 Cancel을 보낸다', () => {
    const log: string[] = [];
    let lateStart: (() => void) | undefined;
    const dispose = Stream.make<number, never, never>((_env, sink) => {
      lateStart = () => sink(start(signal => log.push(nameOf(signal))));
    }).subscribe({});

    dispose();
    lateStart!();
    expect(log).toEqual(['Cancel']);
  });

  it('두 번째 Start의 talkback은 쓰지 않고 바로 Cancel한다 — 첫 talkback이 수요와 해지를 받는다', () => {
    const log: string[] = [];
    const values: string[] = [];
    const dispose = Stream.make<string, never, never>((_env, sink) => {
      // Start 전 Push는 진단하지 않고 수요 없이 온 값으로 배달한다(선언된 정책).
      sink(push('early'));
      sink(start(signal => log.push(`tb1:${nameOf(signal)}`)));
      sink(start(signal => log.push(`tb2:${nameOf(signal)}`)));
    }).subscribe({ next: v => values.push(v) });

    dispose();
    expect(values).toEqual(['early']);
    expect(log).toEqual(['tb1:Pull', 'tb2:Cancel', 'tb1:Cancel']);
  });
});

describe('subscribe — 쓰지 않을 talkback의 Cancel 보고', () => {
  let captured: ReturnType<typeof captureUnhandled>;
  beforeEach(() => {
    captured = captureUnhandled();
  });
  afterEach(() => captured.restore());

  const throwingOnCancel =
    (message: string): Talkback =>
    signal => {
      if (signal === TalkbackKind.Cancel) throw new Error(message);
    };

  it('종료 뒤 도착한 Start의 Cancel이 던지면 보고하고 Start를 보낸 생산자에게 되던지지 않는다', async () => {
    let lateStart: (() => void) | undefined;
    const dispose = Stream.make<number, never, never>((_env, sink) => {
      lateStart = () => sink(start(throwingOnCancel('late-cancel-boom')));
    }).subscribe({});

    dispose();
    expect(() => lateStart!()).not.toThrow();
    await captured.flush();
    expect(messagesOf(captured.errors)).toEqual(['late-cancel-boom']);
  });

  it('두 번째 Start의 Cancel이 던지면 보고하고 첫 talkback이 수요를 이어 받는다', async () => {
    const log: string[] = [];
    const values: number[] = [];
    let emit: ((value: number) => void) | undefined;
    let secondStart: (() => void) | undefined;
    Stream.make<number, never, never>((_env, sink) => {
      sink(
        start(signal => {
          log.push(signal === TalkbackKind.Pull ? 'Pull' : 'Cancel');
        })
      );
      emit = value => sink(push(value));
      secondStart = () => sink(start(throwingOnCancel('second-cancel-boom')));
    }).subscribe({ next: v => values.push(v) });

    expect(() => secondStart!()).not.toThrow();
    emit!(1);
    expect(values).toEqual([1]);
    expect(log).toEqual(['Pull', 'Pull']); // 값을 받은 뒤 다음 수요도 첫 talkback으로 간다
    await captured.flush();
    expect(messagesOf(captured.errors)).toEqual(['second-cancel-boom']);
  });
});

describe('subscribe — 처리자 없는 오류의 보고', () => {
  let captured: ReturnType<typeof captureUnhandled>;
  beforeEach(() => {
    captured = captureUnhandled();
  });
  afterEach(() => captured.restore());

  it('terminate 없이 끝난 Failure는 보고된다 — 타입드 오류는 그대로, 결함은 원래 throw 값으로', async () => {
    const defect = new Error('defect');
    Stream.fail('typed-lost').subscribe({});
    Stream.of(1)
      .map(() => {
        throw defect;
      })
      .subscribe({});

    await captured.flush();
    expect(captured.errors).toEqual(['typed-lost', defect]);
    expect(captured.errors[1]).toBe(defect);
  });

  it('terminate 없이 next가 던지면 값마다 그 throw가 보고된다', async () => {
    const boom = new Error('next boom');
    const seen: number[] = [];
    Stream.of(1, 2).subscribe({
      next: v => {
        seen.push(v);
        throw boom;
      },
    });

    expect(seen).toEqual([1, 2]); // 던져도 구독은 끝까지 간다
    await captured.flush();
    expect(captured.errors).toHaveLength(2);
    expect(captured.errors[0]).toBe(boom);
    expect(captured.errors[1]).toBe(boom);
  });

  it('Success·Interrupt와 terminate로 전달된 Failure는 보고하지 않는다', async () => {
    Stream.of(1).subscribe({});
    Stream.make<number, never, never>((_env, sink) => {
      sink(start(() => {}));
    }).subscribe({})();
    Stream.fail('delivered').subscribe({ terminate: () => {} });

    await captured.flush();
    expect(captured.errors).toEqual([]);
  });

  it('함수가 아닌 terminate(null)는 처리자 부재다 — Success는 보고하지 않고 Failure는 그 오류 하나를 보고한다', async () => {
    // 타입을 우회한 JS 호출자의 모양이다.
    const absent = { terminate: null } as unknown as Observer<number, string>;
    Stream.of(1).subscribe(absent);
    Stream.fail('lost-null').subscribe(absent);

    await captured.flush();
    expect(captured.errors).toEqual(['lost-null']);
  });

  it('종료한 뒤 run이 던지면 Failure를 바꾸지 않고 보고한다', async () => {
    const exits: Array<Exit<void, string | UnknownError>> = [];
    Stream.make<number, string, never>((_env, sink) => {
      sink(start(() => {}));
      sink(terminate(Exit.fail('first')));
      throw new Error('after terminate');
    }).subscribe({ terminate: e => exits.push(e) });

    expect(exits).toEqual([Exit.fail('first')]);
    await captured.flush();
    expect(messagesOf(captured.errors)).toEqual(['after terminate']);
  });
});

describe('subscribe — 형제의 throw는 이 구독에 귀속되지 않는다', () => {
  let captured: ReturnType<typeof captureUnhandled>;
  beforeEach(() => {
    captured = captureUnhandled();
  });
  afterEach(() => captured.restore());

  it('share 형제의 소비자 throw는 이 구독의 Pull 프레임에 오지 않는다 — 끝까지 받는다', async () => {
    vi.useFakeTimers();
    try {
      const shared = Stream.concat(Stream.of(0), Stream.interval(5))
        .take(4)
        .share();
      shared.toCallbag()(
        0,
        callbagConsumer<number>({ throwOn: 1, message: 'A-consumer-boom' })
          .consumer
      );
      const values: number[] = [];
      const exits: Array<Exit<void, UnknownError>> = [];
      shared.subscribe({
        next: v => values.push(v),
        terminate: e => exits.push(e),
      });

      vi.advanceTimersByTime(20);
      expect(values).toEqual([0, 0, 1, 2]);
      expect(exits).toEqual([Exit.success]);
    } finally {
      vi.useRealTimers();
    }
    await captured.flush();
    expect(messagesOf(captured.errors)).toEqual(['A-consumer-boom']);
  });

  it.each([
    [
      'Start 전에 던지는 형제',
      () =>
        Stream.make<number, never, never>(() => {
          throw new Error('sibling boom');
        }),
    ],
    [
      'Start 뒤에 던지는 형제',
      () =>
        Stream.make<number, never, never>((_env, sink) => {
          sink(start(() => {}));
          throw new Error('sibling boom');
        }),
    ],
  ])(
    '%s로 실패한 병합 뒤 push가 좀비 inner를 만들지 않는다 — 리스너 0, Subject 구독 0',
    async (_label, sibling) => {
      const subj = Subject.make<number>();
      const { hub, counter } = countedHub(subj);
      const { target, live } = listenerProbe();
      let projected = 0;
      const exits: Array<Exit<void, UnknownError>> = [];
      Stream.merge(
        hub.flatMap(() => {
          projected += 1;
          return listenerSource(target, 'x');
        }),
        sibling()
      ).subscribe({ terminate: e => exits.push(e) });

      subj.push(1);
      subj.push(2);
      expect(exits).toHaveLength(1);
      expect((defectOf(exits[0]) as Error).message).toBe('sibling boom');
      expect(counter.subscribers).toBe(0);
      expect(projected).toBe(0);
      expect(live.size).toBe(0);
      await captured.flush();
      expect(captured.errors).toEqual([]);
    }
  );
});

describe('subscribe — 함수 observer와 종료 순서', () => {
  let captured: ReturnType<typeof captureUnhandled>;
  beforeEach(() => {
    captured = captureUnhandled();
  });
  afterEach(() => captured.restore());

  it('함수 하나를 주면 next로 듣고, 그 함수의 throw와 종료 Failure는 보고된다', async () => {
    const seen: number[] = [];
    Stream.concat(Stream.of(1, 2), Stream.fail('typed-lost')).subscribe(v => {
      seen.push(v);
      if (v === 1) throw new Error('next boom');
    });
    expect(seen).toEqual([1, 2]);
    await captured.flush();
    expect(messagesOf(captured.errors)).toEqual(['next boom', 'typed-lost']);
  });

  it('인자 없이 구독해도 상류는 돈다', async () => {
    const seen: number[] = [];
    Stream.of(1, 2)
      .tap(v => void seen.push(v))
      .subscribe();
    expect(seen).toEqual([1, 2]);
    await captured.flush();
    expect(captured.errors).toEqual([]);
  });

  it('종료를 먼저 알리고 scope를 닫는다 — terminate의 throw에도 해제는 돈다', async () => {
    const log: string[] = [];
    pulledSource(0, exit => log.push(`release:${exit._tag}`)).source.subscribe({
      terminate: exit => {
        log.push(`terminate:${exit._tag}`);
        throw new Error('terminate boom');
      },
    });
    expect(log).toEqual(['terminate:Success', 'release:Success']);
    await captured.flush();
    expect(messagesOf(captured.errors)).toEqual(['terminate boom']);
  });

  // 타입 전용(미실행) — rxjs 모양의 observer는 처리자를 조용히 잃으므로 타입이 거부한다.
  function _rxjsObserverWitnesses() {
    const next = (_value: number) => {};
    // @ts-expect-error error 처리자는 없다 — terminate가 Exit로 받는다
    Stream.of(1).subscribe({ next, error: (_e: unknown) => {} });
    const rxjsShaped = { next, complete: () => {} };
    // @ts-expect-error 변수로 넘겨도 막는다
    Stream.of(1).subscribe(rxjsShaped);
  }
  void _rxjsObserverWitnesses;
});
