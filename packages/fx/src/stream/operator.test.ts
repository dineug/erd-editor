import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { createContext } from '@/core/context';
import { makeRootEnv } from '@/core/env';
import { Exit } from '@/core/exit';
import { Effect } from '@/effect';
import { Stream } from '@/stream';
import { operator, type OperatorContext } from '@/stream/operator';
import { noopTalkback, push, start, terminate } from '@/stream/sink-signal';
import type { Callbag } from '@/stream/source/callbag';
import { Subject } from '@/stream/subject';
import {
  type Sink,
  SinkSignalKind,
  type Source,
  type Talkback,
  TalkbackKind,
} from '@/stream/types';
import {
  burstThen,
  cancelThrowingMember,
  captureUnhandled,
  collect,
  countedHub,
  describeExit,
  drive,
  messagesOf,
  naturals,
  recordSignals,
  throwOnPull,
} from '@/test-utils';

/**
 * 아무것도 emit하지 않고 살아있는 소스. 상한은 계약이 아니라 진단 장치다 — 재-Pull이 폭주하는
 * 변이에서 이 소스가 무응답이면 파일 전체가 정지해 다른 테스트의 단정까지 보고되지 않는다.
 * 정상 경로의 Pull은 테스트당 1회라 닿지 않는다.
 */
const never = (): Stream<number, never, never> =>
  Stream.make<number, never, never>((_env, sink) => {
    let pulls = 0;
    sink(
      start(signal => {
        if (signal !== TalkbackKind.Pull) return;
        pulls += 1;
        if (pulls > 200) throw new Error('LIVELOCK');
      })
    );
  });

/** Pull 횟수만 세고 아무것도 emit하지 않는 상류 — 수요가 상류에 몇 번 닿았는지를 잰다. */
const silentPullCounter = () => {
  let pulls = 0;
  const source: Source<number, never, never> = (_env, sink) => {
    sink(
      start(signal => {
        if (signal === TalkbackKind.Pull) {
          pulls += 1;
        }
      })
    );
  };
  return { source, pulls: () => pulls };
};

/** pull을 times회 당기고 관통해 나온 throw 메시지를 순서대로 모은다. */
const pullCollectingThrows = (pull: () => void, times: number): string[] => {
  const thrown: string[] = [];
  for (let i = 0; i < times; i += 1) {
    try {
      pull();
    } catch (error) {
      thrown.push((error as Error).message);
    }
  }
  return thrown;
};

/** lockstep 항등 연산자 — demand 엔진의 Pull 경로를 그대로 태운다. */
const lockstepId = () =>
  operator<number, number>(ctx => {
    ctx.subscribe({ mode: 'lockstep', next: v => ctx.push(v) });
  });

describe('operator 저작 헬퍼', () => {
  it('(a) map형 — 값 변환 + Success Exit', () => {
    const double = operator<number, number>(ctx => {
      ctx.subscribe({ mode: 'lockstep', next: v => ctx.push(v * 2) });
    });
    const { values, exit } = collect(Stream.of(1, 2, 3).pipe(double));
    expect(values).toEqual([2, 4, 6]);
    expect(Exit.isSuccess(exit)).toBe(true);
  });

  it('(b) filter형 — push 안 하면 demand가 자동 재-pull한다', () => {
    const evens = Stream.operator<number, number>(ctx => {
      ctx.subscribe({
        mode: 'lockstep',
        next: v => {
          if (v % 2 === 0) {
            ctx.push(v);
          }
        },
      });
    });
    const { values, exit } = collect(Stream.of(1, 2, 3, 4, 5).pipe(evens));
    expect(values).toEqual([2, 4]);
    expect(Exit.isSuccess(exit)).toBe(true);
  });

  it('(c) flat형 다중 push — toAsyncIterable로 1개씩 pull해도 순서 보존(lockstep 버퍼)', async () => {
    const dup = operator<number, number>(ctx => {
      ctx.subscribe({
        mode: 'lockstep',
        next: v => {
          ctx.push(v);
          ctx.push(v * 10);
        },
      });
    });
    const out: number[] = [];
    for await (const x of Stream.of(1, 2).pipe(dup).toAsyncIterable()) {
      out.push(x);
    }
    expect(out).toEqual([1, 10, 2, 20]);
  });

  it('(d) terminate drain — 마지막 push 값 배달 후 Success (take형)', () => {
    const onCancel = vi.fn();
    const take2 = operator<number, number>(ctx => {
      let k = 0;
      ctx.subscribe({
        mode: 'lockstep',
        next: v => {
          ctx.push(v);
          if (++k >= 2) {
            ctx.terminate();
          }
        },
      });
    });
    const { values, exit } = collect(naturals(onCancel).pipe(take2));
    expect(values).toEqual([0, 1]);
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(onCancel).toHaveBeenCalledTimes(1); // 상류 즉시 Cancel
  });

  it('(e) Failure — 같은 프레임에 낸 값이 먼저 나가고 Failure가 따른다', () => {
    const triple = operator<number, number>(ctx => {
      ctx.subscribe({
        mode: 'lockstep',
        next: v => {
          ctx.push(v);
          ctx.push(v + 1);
          ctx.push(v + 2);
        },
      });
    });
    const { values, exit } = collect(
      burstThen([1], Exit.fail('boom')).pipe(triple)
    );
    expect(values).toEqual([1, 2, 3]);
    expect(describeExit(exit)).toBe('Failure:boom');
  });

  it('(e) Interrupt — 같은 프레임에 낸 값이 먼저 나가고 Interrupt가 따른다', () => {
    const dup = operator<number, number>(ctx => {
      ctx.subscribe({
        mode: 'lockstep',
        next: v => {
          ctx.push(v);
          ctx.push(v * 10);
        },
      });
    });
    const { values, exit } = collect(burstThen([1], Exit.interrupt).pipe(dup));
    expect(values).toEqual([1, 10]);
    expect(describeExit(exit)).toBe('Interrupt');
  });

  it('(f) terminate-before-subscribe — 상류 미구독, start 직후 동기 terminate, cleanup 실행', () => {
    let subscribed = 0;
    let cleanups = 0;
    const src = Stream.make<number, never, never>((_env, sink) => {
      subscribed += 1;
      sink(start(() => {}));
    });
    const empty = operator<number, number>(ctx => {
      ctx.terminate();
      return () => {
        cleanups += 1;
      };
    });
    const { values, exit } = collect(src.pipe(empty));
    expect(values).toEqual([]);
    expect(Exit.isSuccess(exit)).toBe(true); // start 직후 동기 terminate(collect가 동기 완료)
    expect(subscribed).toBe(0); // 상류는 아예 구독하지 않음
    expect(cleanups).toBe(1);
  });

  it('(g) subscribe 2회 → 터미널에서 UnknownError(TypeError) Failure', () => {
    const bad = operator<number, number>(ctx => {
      ctx.subscribe({ mode: 'lockstep', next: v => ctx.push(v) });
      ctx.subscribe({ mode: 'lockstep', next: v => ctx.push(v) });
    });
    const { exit } = collect(Stream.of(1).pipe(bad));
    expect(
      Exit.isFailure(exit) &&
        Exit.isUnknownError(exit.error) &&
        exit.error.defect
    ).toBeInstanceOf(TypeError);
  });

  it('(g) subscribe/terminate 둘 다 없음 → UnknownError(TypeError) Failure', () => {
    const noop = operator<number, number>(() => {});
    const { exit } = collect(Stream.of(1).pipe(noop));
    expect(
      Exit.isFailure(exit) &&
        Exit.isUnknownError(exit.error) &&
        exit.error.defect
    ).toBeInstanceOf(TypeError);
  });

  it('(h) cleanup 정확히 1회 — dispose 경로', () => {
    let cleanups = 0;
    const id = operator<number, number>(ctx => {
      ctx.subscribe({ mode: 'lockstep', next: v => ctx.push(v) });
      return () => {
        cleanups += 1;
      };
    });
    const dispose = never().pipe(id).subscribe({});
    expect(cleanups).toBe(0);
    dispose(); // 하류 Cancel + scope backstop — 그래도 1회
    expect(cleanups).toBe(1);
  });

  it('(h) cleanup 정확히 1회 — 상류 종료 경로', () => {
    let cleanups = 0;
    const id = operator<number, number>(ctx => {
      ctx.subscribe({ mode: 'lockstep', next: v => ctx.push(v) });
      return () => {
        cleanups += 1;
      };
    });
    const { exit } = collect(Stream.of(1, 2).pipe(id));
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(cleanups).toBe(1);
  });

  it('(h) cleanup 정확히 1회 — ctx.terminate 경로', () => {
    let cleanups = 0;
    const first = operator<number, number>(ctx => {
      ctx.subscribe({
        mode: 'lockstep',
        next: v => {
          ctx.push(v);
          ctx.terminate();
        },
      });
      return () => {
        cleanups += 1;
      };
    });
    const { values } = collect(naturals().pipe(first));
    expect(values).toEqual([0]);
    expect(cleanups).toBe(1);
  });

  it('(i) 스택 안전 — fromIterable 100_000개 lockstep 통과', () => {
    const n = 100_000;
    const arr = Array.from({ length: n }, (_, i) => i);
    const id = operator<number, number>(ctx => {
      ctx.subscribe({ mode: 'lockstep', next: v => ctx.push(v) });
    });
    const { values, exit } = collect(Stream.fromIterable(arr).pipe(id));
    expect(values.length).toBe(n);
    expect(values[n - 1]).toBe(n - 1);
    expect(Exit.isSuccess(exit)).toBe(true);
  });

  it('(i) 스택 안전 — fromIterable 100_000개 eager 통과', () => {
    const n = 100_000;
    const arr = Array.from({ length: n }, (_, i) => i);
    const id = operator<number, number>(ctx => {
      ctx.subscribe({ mode: 'eager', next: v => ctx.push(v) });
    });
    const { values, exit } = collect(Stream.fromIterable(arr).pipe(id));
    expect(values.length).toBe(n);
    expect(values[n - 1]).toBe(n - 1);
    expect(Exit.isSuccess(exit)).toBe(true);
  });

  it('(i) 스택 안전 — fromIterable 100_000개 passthrough 통과', () => {
    // 재진입 소유권은 소스(fromIterable의 pullPending 트램펄린) — passthrough는 전달만.
    const n = 100_000;
    const arr = Array.from({ length: n }, (_, i) => i);
    const id = operator<number, number>(ctx => {
      ctx.subscribe({ mode: 'passthrough', next: v => ctx.push(v) });
    });
    const { values, exit } = collect(Stream.fromIterable(arr).pipe(id));
    expect(values.length).toBe(n);
    expect(values[n - 1]).toBe(n - 1);
    expect(Exit.isSuccess(exit)).toBe(true);
  });

  it('(j) eager — 첫 하류 Pull 전 상류 Pull 없음, 이후 하류 Pull 무시', () => {
    const upstream = silentPullCounter();
    const id = operator<number, number>(ctx => {
      ctx.subscribe({ mode: 'eager', next: v => ctx.push(v) });
    });
    const probe = drive<number, never>();
    id(upstream.source)(makeRootEnv(), probe.sink);

    expect(upstream.pulls()).toBe(0); // 하류가 아직 Pull하지 않음 → 상류 미구동
    probe.pull();
    expect(upstream.pulls()).toBe(1); // 첫 Pull에서 구동 시작
    probe.pull();
    expect(upstream.pulls()).toBe(1); // 이후 하류 Pull 무시
  });

  it('(k) inputDone 후 상류 Push 도착 시 next 미호출', () => {
    // Cancel을 무시하고 Pull 1번에 값 2개를 밀어넣는 비협조 소스.
    const rude = Stream.make<number, never, never>((_env, sink) => {
      sink(
        start(signal => {
          if (signal !== TalkbackKind.Pull) return;
          sink(push(1));
          sink(push(2)); // ctx.terminate 이후 도착
        })
      );
    });
    const seen: number[] = [];
    const firstOnly = operator<number, number>(ctx => {
      ctx.subscribe({
        mode: 'lockstep',
        next: v => {
          seen.push(v);
          ctx.push(v);
          ctx.terminate();
        },
      });
    });
    const { values } = collect(rude.pipe(firstOnly));
    expect(seen).toEqual([1]); // 2는 observer.next에 도달하지 않음
    expect(values).toEqual([1]);
  });

  it('(l) cold — 재구독 시 setup 상태 격리', () => {
    let setups = 0;
    const runningSum = operator<number, number>(ctx => {
      setups += 1;
      let sum = 0;
      ctx.subscribe({
        mode: 'lockstep',
        next: v => {
          sum += v;
          ctx.push(sum);
        },
      });
    });
    const s = Stream.of(1, 2, 3).pipe(runningSum);
    expect(collect(s).values).toEqual([1, 3, 6]);
    expect(collect(s).values).toEqual([1, 3, 6]); // 2,5,9가 아님
    expect(setups).toBe(2);
  });

  it('(m) passthrough — 다중 outstanding Pull이 그대로 상류로 관통한다', () => {
    // lockstep이면 ≤1로 직렬화(concurrent(n) 붕괴), passthrough는 횟수 그대로.
    const upstream = silentPullCounter();
    const id = operator<number, number>(ctx => {
      ctx.subscribe({ mode: 'passthrough', next: v => ctx.push(v) });
    });
    const probe = drive<number, never>();
    id(upstream.source)(makeRootEnv(), probe.sink);

    probe.pull();
    probe.pull();
    probe.pull();
    expect(upstream.pulls()).toBe(3);
  });

  it('(n) passthrough — 상류 Start 전 도착한 Pull을 횟수 그대로 replay한다', () => {
    const upstream = silentPullCounter();
    const id = operator<number, number>(ctx => {
      ctx.subscribe({ mode: 'passthrough', next: v => ctx.push(v) });
    });
    id(upstream.source)(makeRootEnv(), signal => {
      if (signal.tag === SinkSignalKind.Start) {
        // 하류 start 핸들러에서 동기 Pull ×2 — 상류 handshake 전이라 큐잉되어야 한다.
        signal.talkback(TalkbackKind.Pull);
        signal.talkback(TalkbackKind.Pull);
      }
    });
    expect(upstream.pulls()).toBe(2);
  });

  it('(o) passthrough — demand 무검사 직행: 상류 burst가 그대로 하류로 흐른다', () => {
    // Pull 1회에 값 3개 + 종료를 burst — lockstep이면 demand만큼 배달하고 버퍼링한다.
    const burst = burstThen([0, 1, 2], Exit.success);
    const id = operator<number, number>(ctx => {
      ctx.subscribe({ mode: 'passthrough', next: v => ctx.push(v) });
    });
    const { values, exit } = collect(burst.pipe(id));
    expect(values).toEqual([0, 1, 2]);
    expect(Exit.isSuccess(exit)).toBe(true);
  });

  it('(o) passthrough — ctx.terminate가 즉시 settle하고 상류를 Cancel한다', () => {
    // passthrough는 push→재-pull 재진입을 중재하지 않으므로(소스 소유) 트램펄린 있는 무한 소스를 쓴다.
    const onCancel = vi.fn();
    const flatNaturals = Stream.make<number, never, never>((_env, sink) => {
      let i = 0;
      let closed = false;
      let inLoop = false;
      let pending = false;
      const talkback: Talkback = signal => {
        if (closed) return;
        if (signal === TalkbackKind.Cancel) {
          closed = true;
          onCancel();
          return;
        }
        pending = true;
        if (inLoop) return;
        inLoop = true;
        while (pending && !closed) {
          pending = false;
          sink(push(i++));
        }
        inLoop = false;
      };
      sink(start(talkback));
    });
    let cleanups = 0;
    const firstOnly = operator<number, number>(ctx => {
      ctx.subscribe({
        mode: 'passthrough',
        next: v => {
          ctx.push(v);
          ctx.terminate();
        },
      });
      return () => {
        cleanups += 1;
      };
    });
    const { values, exit } = collect(flatNaturals.pipe(firstOnly));
    expect(values).toEqual([0]);
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(cleanups).toBe(1);
  });

  it('(q) mode는 필수 선언이다(타입 게이트)', () => {
    operator<number, number>(ctx => {
      // @ts-expect-error — mode 생략 불가: demand 계약은 명시적으로 선언해야 한다
      ctx.subscribe({ next: v => ctx.push(v) });
    });
    expect(true).toBe(true); // 구독 전이라 런타임 무영향 — tsc --noEmit이 게이트다
  });

  it('observer.terminate로 종료를 유예할 수 있다(debounce형 eager) + cleanup', async () => {
    vi.useFakeTimers();
    let cleanups = 0;
    const debounced = operator<number, number>(ctx => {
      let id: ReturnType<typeof setTimeout> | undefined;
      let pending = false;
      ctx.subscribe({
        mode: 'eager',
        next: v => {
          clearTimeout(id);
          id = setTimeout(() => {
            id = undefined;
            ctx.push(v);
            if (pending) {
              ctx.terminate();
            }
          }, 50);
        },
        terminate: exit => {
          if (Exit.isSuccess(exit) && id !== undefined) {
            pending = true;
          } else {
            ctx.terminate(exit);
          }
        },
      });
      return () => {
        clearTimeout(id);
        cleanups += 1;
      };
    });
    const values: number[] = [];
    let exit: Exit<void, unknown> | undefined;
    Stream.of(1, 2, 3)
      .pipe(debounced)
      .subscribe({
        next: v => values.push(v),
        terminate: e => {
          exit = e;
        },
      });
    expect(values).toEqual([]); // 상류는 동기 완료, 마지막 값은 타이머 대기
    await vi.advanceTimersByTimeAsync(60);
    expect(values).toEqual([3]);
    expect(exit && Exit.isSuccess(exit)).toBe(true);
    expect(cleanups).toBe(1);
  });

  it('take(0)형 — setup terminate 단락이 pipe 체인에서도 동작한다', () => {
    const takeN = (n: number) =>
      operator<number, number>(ctx => {
        if (n <= 0) return ctx.terminate();
        let k = 0;
        ctx.subscribe({
          mode: 'lockstep',
          next: v => {
            ctx.push(v);
            if (++k >= n) {
              ctx.terminate();
            }
          },
        });
      });
    const zero = collect(naturals().pipe(takeN(0)));
    expect(zero.values).toEqual([]);
    expect(Exit.isSuccess(zero.exit)).toBe(true);
    const two = collect(naturals().pipe(takeN(2)));
    expect(two.values).toEqual([0, 1]);
  });

  describe('ctx.observe (보조 구독)', () => {
    /** 주어진 값들을 순서대로 emit(값-당-1 pull)한 뒤 idle로 살아있는 소스(Cancel spy 포함). */
    const emitThenIdle = (
      vals: number[],
      onCancel?: () => void
    ): Stream<number, never, never> =>
      Stream.make<number, never, never>((_env, sink) => {
        let i = 0;
        let closed = false;
        sink(
          start(signal => {
            if (closed) return;
            if (signal === TalkbackKind.Cancel) {
              closed = true;
              onCancel?.();
              return;
            }
            if (i < vals.length) {
              sink(push(vals[i++]));
            }
            // 소진 후 Pull은 무시 — idle로 살아있음(종료 안 함).
          })
        );
      });

    /** Pull 시 주어진 Exit로 즉시 종료하는 보조 소스(비대칭 종료 검증용). */
    const terminatingNotifier = (
      exit: Exit<void, string>
    ): Stream<number, string, never> =>
      Stream.make<number, string, never>((_env, sink) => {
        sink(
          start(signal => {
            if (signal === TalkbackKind.Pull) {
              sink(terminate(exit));
            }
          })
        );
      });

    /** run 횟수를 세는 소스 — values를 그대로 낸다. */
    const countingStream = (...values: number[]) => {
      const stat = { runs: 0 };
      const stream = Stream.make<number, never, never>((env, sink) => {
        stat.runs += 1;
        Stream.of(...values).run(env, sink);
      });
      return { stream, stat };
    };

    /** 보조 talkback의 Cancel을 세는 래퍼. */
    const countingCancel = <A>(
      inner: Stream<A, never, never>,
      stat: { cancels: number }
    ): Stream<A, never, never> =>
      Stream.make<A, never, never>((env, sink) => {
        inner.run(env, signal => {
          if (signal.tag !== SinkSignalKind.Start) {
            sink(signal);
            return;
          }
          const upstream = signal.talkback;
          sink(
            start(t => {
              if (t === TalkbackKind.Cancel) {
                stat.cancels += 1;
              }
              upstream(t);
            })
          );
        });
      });

    it('setup에서 observe한 보조가 구동 중 동기 완료해도 다음 보조를 건너뛰지 않는다', () => {
      const seen: number[] = [];
      const counting = countingStream(7);
      const op = operator<number, number>(ctx => {
        ctx.observe(Stream.of<number>(), {});
        ctx.observe(counting.stream, { next: x => seen.push(x) });
        ctx.subscribe({ mode: 'passthrough', next: v => ctx.push(v) });
      });
      const { values, exit } = collect(Stream.of(1).pipe(op));
      expect(counting.stat.runs).toBe(1);
      expect(seen).toEqual([7]);
      expect(values).toEqual([1]);
      expect(Exit.isSuccess(exit)).toBe(true);
    });

    it('settle 뒤 observe는 구독하지 않고 해지 핸들은 무동작이다', () => {
      const counting = countingStream(7);
      const op = operator<number, number>(ctx => {
        ctx.subscribe({
          mode: 'passthrough',
          next: () => {
            ctx.terminate();
            const h = ctx.observe(counting.stream, {});
            expect(() => h()).not.toThrow();
          },
        });
      });
      const { exit } = collect(Stream.of(1, 2).pipe(op));
      expect(counting.stat.runs).toBe(0);
      expect(describeExit(exit)).toBe('Success');
    });

    it('lockstep 지연-drain 창에서 연 observe는 구독하지 않는다', () => {
      const counting = countingStream(7);
      const notif = Subject.make<number>();
      const burst = burstThen([1], Exit.success);
      const op = operator<number, number>(ctx => {
        ctx.observe(notif.asStream(), {
          next: () => {
            ctx.observe(counting.stream, {});
          },
        });
        ctx.subscribe({
          mode: 'lockstep',
          next: v => {
            ctx.push(v);
            ctx.push(v * 10);
          },
        });
      });
      // 수동 하류의 증분 Pull이어야 잔여 버퍼가 남아 창(inputDone && !settled)이 열린다.
      const down = drive<number, never>();
      burst.pipe(op).run(makeRootEnv(), down.sink);
      down.pull();
      expect(down.values).toEqual([1]);
      expect(down.exits).toEqual([]);
      notif.push(0);
      expect(counting.stat.runs).toBe(0);
      down.pull();
      expect(down.values).toEqual([1, 10]);
      expect(down.exits.map(describeExit)).toEqual(['Success']);
      expect(counting.stat.runs).toBe(0);
    });

    it('값마다 연 동적 보조가 끝나면 settle 때 다시 Cancel되지 않는다', () => {
      const stat = { cancels: 0 };
      const op = operator<number, number>(ctx => {
        ctx.subscribe({
          mode: 'passthrough',
          next: v => {
            ctx.observe(countingCancel(Stream.of(v * 10), stat), {
              next: x => ctx.push(x),
            });
          },
        });
      });
      const { values, exit } = collect(Stream.of(1, 2, 3).pipe(op));
      expect(values).toEqual([10, 20, 30]);
      expect(stat.cancels).toBe(0);
      expect(Exit.isSuccess(exit)).toBe(true);
    });

    it('(a) 보조 값 관찰 — notifier Push마다 observer.next 호출', () => {
      const seen: number[] = [];
      const op = operator<number, number>(ctx => {
        ctx.observe(Stream.of(10, 20, 30), { next: v => seen.push(v) });
        ctx.subscribe({ mode: 'passthrough', next: v => ctx.push(v) });
      });
      const { values, exit } = collect(Stream.of(1, 2, 3).pipe(op));
      expect(seen).toEqual([10, 20, 30]); // 보조가 먼저 소진
      expect(values).toEqual([1, 2, 3]);
      expect(Exit.isSuccess(exit)).toBe(true);
    });

    it('(b) 보조 먼저 구독 + 단락 — 즉시 발화 notifier가 주류를 아예 구독하지 않음', () => {
      let mainSubs = 0;
      let cleanups = 0;
      const main = Stream.make<number, never, never>((_env, sink) => {
        mainSubs += 1;
        sink(start(() => {}));
      });
      const op = operator<number, number>(ctx => {
        ctx.observe(Stream.of(1), { next: () => ctx.terminate() });
        ctx.subscribe({ mode: 'passthrough', next: v => ctx.push(v) });
        return () => {
          cleanups += 1;
        };
      });
      const { values, exit } = collect(main.pipe(op));
      expect(values).toEqual([]);
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(mainSubs).toBe(0); // 주류는 아예 구독되지 않음(take(0) 단락 일반화)
      expect(cleanups).toBe(1);
    });

    it('(c) 기본 terminate 비대칭 — Success는 무시(주류 계속)', () => {
      const op = operator<number, number, string>(ctx => {
        ctx.observe(terminatingNotifier(Exit.success), { next: () => {} });
        ctx.subscribe({ mode: 'passthrough', next: v => ctx.push(v) });
      });
      const { values, exit } = collect(Stream.of(1, 2, 3).pipe(op));
      expect(values).toEqual([1, 2, 3]);
      expect(Exit.isSuccess(exit)).toBe(true);
    });

    it('(c) 기본 terminate 비대칭 — Interrupt는 무시(주류 계속)', () => {
      const op = operator<number, number, string>(ctx => {
        ctx.observe(terminatingNotifier(Exit.interrupt), { next: () => {} });
        ctx.subscribe({ mode: 'passthrough', next: v => ctx.push(v) });
      });
      const { values, exit } = collect(Stream.of(1, 2, 3).pipe(op));
      expect(values).toEqual([1, 2, 3]);
      expect(Exit.isSuccess(exit)).toBe(true);
    });

    it('(c) 기본 terminate 비대칭 — Failure는 ctx.terminate로 전파', () => {
      let mainSubs = 0;
      const main = Stream.make<number, never, never>((_env, sink) => {
        mainSubs += 1;
        sink(start(() => {}));
      });
      const op = operator<number, number, string>(ctx => {
        ctx.observe(terminatingNotifier(Exit.fail('boom')), { next: () => {} });
        ctx.subscribe({ mode: 'passthrough', next: v => ctx.push(v) });
      });
      const { values, exit } = collect(main.pipe(op));
      expect(values).toEqual([]);
      expect(Exit.isFailure(exit) && exit.error).toBe('boom');
      expect(mainSubs).toBe(0); // 보조 먼저 발화 → 주류 미구독
    });

    it('(d) 값-당-1 pull — Push N개에 pull N+1회', () => {
      let pulls = 0;
      const seen: number[] = [];
      const twoThenDone = Stream.make<number, never, never>((_env, sink) => {
        let i = 0;
        sink(
          start(signal => {
            if (signal !== TalkbackKind.Pull) return;
            pulls += 1;
            if (i < 2) {
              sink(push(i++));
            } else {
              sink(terminate(Exit.success));
            }
          })
        );
      });
      const op = operator<number, number>(ctx => {
        ctx.observe(twoThenDone, { next: v => seen.push(v) });
        ctx.subscribe({ mode: 'passthrough', next: v => ctx.push(v) });
      });
      const { values } = collect(Stream.of(9).pipe(op));
      expect(seen).toEqual([0, 1]);
      expect(pulls).toBe(3); // 2 Push + 1 종료 pull = N+1
      expect(values).toEqual([9]);
    });

    it('(e) teardown 시 보조 Cancel — 주류 종료 시 보조 talkback Cancel + scope 정리', () => {
      const onCancel = vi.fn();
      const scopeClosed = vi.fn();
      let cleanups = 0;
      const liveNotifier = Stream.make<number, never, never>((env, sink) => {
        env.scope.addFinalizer(() => scopeClosed());
        // Pull은 무시한다 — idle로 살아있고 Cancel만 기록한다.
        sink(
          start(signal => {
            if (signal === TalkbackKind.Cancel) {
              onCancel();
            }
          })
        );
      });
      const op = operator<number, number>(ctx => {
        ctx.observe(liveNotifier, { next: () => {} });
        ctx.subscribe({ mode: 'passthrough', next: v => ctx.push(v) });
        return () => {
          cleanups += 1;
        };
      });
      const { values, exit } = collect(Stream.of(1, 2).pipe(op));
      expect(values).toEqual([1, 2]);
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(onCancel).toHaveBeenCalledTimes(1);
      expect(scopeClosed).toHaveBeenCalledTimes(1);
      expect(cleanups).toBe(1);
    });

    it('(e) teardown 시 보조 Cancel — 하류 dispose 경로', () => {
      const onCancel = vi.fn();
      const liveNotifier = emitThenIdle([], onCancel);
      let cleanups = 0;
      const op = operator<number, number>(ctx => {
        ctx.observe(liveNotifier, { next: () => {} });
        ctx.subscribe({ mode: 'lockstep', next: v => ctx.push(v) });
        return () => {
          cleanups += 1;
        };
      });
      const dispose = never().pipe(op).subscribe({});
      expect(onCancel).toHaveBeenCalledTimes(0);
      dispose(); // 하류 Cancel → 보조 dispose
      expect(onCancel).toHaveBeenCalledTimes(1);
      expect(cleanups).toBe(1);
    });

    it('(f) 개별 해지 핸들 — 그 보조만 Cancel(멱등)', () => {
      const cancelA = vi.fn();
      const cancelB = vi.fn();
      let handleA: (() => void) | undefined;
      const op = operator<number, number>(ctx => {
        handleA = ctx.observe(emitThenIdle([], cancelA), { next: () => {} });
        ctx.observe(emitThenIdle([], cancelB), { next: () => {} });
        ctx.subscribe({
          mode: 'lockstep',
          next: v => {
            ctx.push(v);
            handleA!();
            handleA!(); // 멱등 — 2회 호출 안전
          },
        });
      });
      const { values, exit } = collect(Stream.of(1).pipe(op));
      expect(values).toEqual([1]);
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(cancelA).toHaveBeenCalledTimes(1); // 핸들로 A만 조기 해지
      expect(cancelB).toHaveBeenCalledTimes(1); // B는 종료 teardown서 해지
    });

    it('(g) 다중 observe — 2개 보조 등록·둘 다 관찰·둘 다 teardown', () => {
      const seenA: number[] = [];
      const seenB: number[] = [];
      const cancelA = vi.fn();
      const cancelB = vi.fn();
      const op = operator<number, number>(ctx => {
        ctx.observe(emitThenIdle([1], cancelA), { next: v => seenA.push(v) });
        ctx.observe(emitThenIdle([2], cancelB), { next: v => seenB.push(v) });
        ctx.subscribe({ mode: 'passthrough', next: v => ctx.push(v) });
      });
      const { values, exit } = collect(Stream.of(100).pipe(op));
      expect(seenA).toEqual([1]);
      expect(seenB).toEqual([2]);
      expect(values).toEqual([100]);
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(cancelA).toHaveBeenCalledTimes(1);
      expect(cancelB).toHaveBeenCalledTimes(1);
    });

    it('(h) 동적 observe — setup 이후 observe 시 즉시 구독', () => {
      let subs = 0;
      const seen: number[] = [];
      const dyn = Stream.make<number, never, never>((_env, sink) => {
        subs += 1;
        let done = false;
        sink(
          start(signal => {
            if (signal !== TalkbackKind.Pull || done) return;
            done = true;
            sink(push(42));
          })
        );
      });
      const op = operator<number, number>(ctx => {
        ctx.subscribe({
          mode: 'lockstep',
          next: v => {
            ctx.push(v);
            if (v === 1) {
              ctx.observe(dyn, { next: x => seen.push(x) });
            }
          },
        });
      });
      const { values } = collect(Stream.of(1, 2).pipe(op));
      expect(values).toEqual([1, 2]);
      expect(subs).toBe(1); // 주류 첫 값에서 즉시 구독
      expect(seen).toEqual([42]);
    });

    it('(i) B≠A 결합형 — withLatestFrom 모양(latest 저장 + [v, latest] push)', () => {
      const op = operator<number, [number, number]>(ctx => {
        let latest: number | undefined;
        ctx.observe(emitThenIdle([100]), { next: x => (latest = x) });
        ctx.subscribe({
          mode: 'lockstep',
          next: v => {
            if (latest !== undefined) {
              ctx.push([v, latest]);
            }
          },
        });
      });
      const { values, exit } = collect(Stream.of(1, 2, 3).pipe(op));
      expect(values).toEqual([
        [1, 100],
        [2, 100],
        [3, 100],
      ]);
      expect(Exit.isSuccess(exit)).toBe(true);
    });
  });

  describe('저자 콜백 throw — 실패 종료로 전환', () => {
    it('동기 상류에서 next throw는 UnknownError 실패로 종료된다', () => {
      const boom = new Error('boom');
      const op = operator<number, number>(ctx => {
        ctx.subscribe({
          mode: 'passthrough',
          next: () => {
            throw boom;
          },
        });
      });
      const { values, exit } = collect(Stream.of(1, 2, 3).pipe(op));

      expect(values).toEqual([]);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Exit.isUnknownError(exit.error)).toBe(true);
        expect((exit.error as { defect: unknown }).defect).toBe(boom);
      }
    });

    it('타이머 뒤 next throw도 호스트로 새지 않는다(터미널 try/catch 밖)', () => {
      vi.useFakeTimers();
      const boom = new Error('async boom');
      let exit: Exit<void, unknown> | undefined;
      const op = operator<number, number>(ctx => {
        ctx.subscribe({
          mode: 'passthrough',
          next: () => {
            throw boom;
          },
        });
      });
      const dispose = Stream.interval(10)
        .pipe(op)
        .subscribe({
          next: () => {},
          terminate: e => {
            exit = e;
          },
        });

      // 상류 push가 setTimeout 콜백 안에서 일어난다 — 옛 코드는 여기서 호스트로 throw했다.
      expect(() => vi.advanceTimersByTime(10)).not.toThrow();

      expect(exit).toBeDefined();
      expect(Exit.isFailure(exit!)).toBe(true);
      expect(
        Exit.isFailure(exit!) &&
          Exit.isUnknownError(exit.error) &&
          exit.error.defect
      ).toBe(boom);
      expect(vi.getTimerCount()).toBe(0); // 상류 취소까지 태운다
      dispose();
    });

    it('cleanup은 콜백 throw 경로에서도 실행된다', () => {
      const boom = new Error('boom');
      let cleaned = 0;
      const op = operator<number, number>(ctx => {
        ctx.subscribe({
          mode: 'passthrough',
          next: () => {
            throw boom;
          },
        });
        return () => {
          cleaned += 1;
        };
      });
      collect(Stream.of(1).pipe(op));
      expect(cleaned).toBe(1);
    });

    it('observer.terminate throw도 실패 종료가 된다', () => {
      const boom = new Error('terminate boom');
      const op = operator<number, number>(ctx => {
        ctx.subscribe({
          mode: 'passthrough',
          next: v => ctx.push(v),
          terminate: () => {
            throw boom;
          },
        });
      });
      const { values, exit } = collect(Stream.of(1, 2).pipe(op));

      expect(values).toEqual([1, 2]);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect((exit.error as { defect: unknown }).defect).toBe(boom);
      }
    });
  });
});

describe('operator — 상류 Pull 관통 throw', () => {
  it('(A) lockstep — 관통 throw 뒤에도 다음 Pull이 상류에 도달한다', () => {
    // 첫 Pull에서만 던지고 그 뒤로는 0,1,2…를 주는 살아있는 상류. 상류 Pull 횟수를 센다.
    let upstreamPulls = 0;
    let armed = true;
    const stream = Stream.make<number, never, never>((_env, sink) => {
      let i = 0;
      const talkback: Talkback = signal => {
        if (signal === TalkbackKind.Cancel) return;
        upstreamPulls += 1;
        if (armed) {
          armed = false;
          throw new Error('pull boom');
        }
        sink(push(i++));
      };
      sink(start(talkback));
    });

    const probe = drive<number, never>();
    stream.pipe(lockstepId()).run(makeRootEnv(), probe.sink);

    const thrown = pullCollectingThrows(probe.pull, 4);

    // 5가 4가 아닌 것이 계약이다 — 던진 Pull의 demand는 좌초하지 않고 다음 Pull에 함께 회수된다.
    expect(upstreamPulls).toBe(5);
    expect(probe.values).toEqual([0, 1, 2, 3]);
    expect(probe.exits).toHaveLength(0);
    expect(thrown).toEqual(['pull boom']);
  });

  it('(B) lockstep — 공개 API(fromCallbag → 연산자 → toCallbag)로 도달한다', () => {
    // 상류는 fromCallbag이어야 한다 — fromIterable은 자기 봉인이 latch를 가리고, collect·subscribe는
    // stream.run 바깥 try/catch가 Failure로 바꿔 가린다(둘 다 상류 Pull 1회로 관측된다).
    let upstreamPulls = 0;
    let armed = true;
    const cb = ((type: number, payload?: unknown) => {
      if (type !== 0) return;
      const consumer = payload as (t: number, data?: unknown) => void;
      let i = 0;
      consumer(0, (t: number) => {
        if (t !== 1) return;
        upstreamPulls += 1;
        if (armed) {
          armed = false;
          throw new Error('pull boom');
        }
        consumer(1, i++);
      });
    }) as unknown as Callbag<unknown, number>;

    const seen: number[] = [];
    const ends: string[] = [];
    let pull: () => void = () => {};
    Stream.fromCallbag(cb).pipe(lockstepId()).toCallbag()(0, ((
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

    const thrown = pullCollectingThrows(pull, 4);

    expect(seen).toEqual([0, 1, 2, 3]);
    expect(upstreamPulls).toBe(5);
    expect(thrown).toEqual(['pull boom']);
    // 지어낸 종료가 섞이면 소비자는 이것을 정상 완료로 받는다.
    expect(ends).toEqual([]);
  });

  it('(C) lockstep — 비동기 상류에서 재-Pull이 폭주하지 않는다', () => {
    // 이 테스트는 수리 전에도 초록이다. 증인 자격은 catch를 finally로 바꾸는 변이에 있다 — Pull 뒤의
    // continue가 같은 자리를 다시 당겨 상한까지 간다. 지우지 마라. 그 변이는 idle 상류를 쓰는 다른
    // 파일들도 정지시키니 vitest run src/stream/operator.test.ts로 이 파일만 돌려야 이름이 남는다.
    let upstreamPulls = 0;
    const stream = Stream.make<number, never, never>((_env, sink) => {
      const talkback: Talkback = signal => {
        if (signal === TalkbackKind.Cancel) return;
        upstreamPulls += 1;
        // 상한은 소스가 쥔다 — 폭주가 hang이면 실패가 이름을 갖지 못한다.
        if (upstreamPulls > 1000) throw new Error('LIVELOCK');
      };
      sink(start(talkback));
    });

    const probe = drive<number, never>();
    stream.pipe(lockstepId()).run(makeRootEnv(), probe.sink);

    expect(() => probe.pull()).not.toThrow();
    expect(upstreamPulls).toBe(1);
  });

  it('(D) lockstep — 수요 병합이 살아 있다(하류 Pull 3회 → 동기 시점 상류 Pull 1회)', async () => {
    // 이 테스트도 수리 전에 초록이고 증인은 (C)와 같은 finally 변이다. (C)가 종료성을,
    // 이쪽이 계약을 잡는다 — 마커를 정상 경로에서 지우면 병합이 죽는다.
    let upstreamPulls = 0;
    const stream = Stream.make<number, never, never>((_env, sink) => {
      let i = 0;
      const talkback: Talkback = signal => {
        if (signal === TalkbackKind.Cancel) return;
        upstreamPulls += 1;
        if (upstreamPulls > 50) throw new Error('LIVELOCK');
        queueMicrotask(() => sink(push(i++)));
      };
      sink(start(talkback));
    });

    const probe = drive<number, never>();
    stream.pipe(lockstepId()).run(makeRootEnv(), probe.sink);

    for (let i = 0; i < 3; i += 1) {
      try {
        probe.pull();
      } catch {
        // 상한 도달 — 정상 경로에서는 발화하지 않는다. 변이의 폭주를 유한하게 끊어
        // 아래 단정이 이름 붙은 실패로 보고되게 한다.
      }
    }
    const pullsAtSync = upstreamPulls;
    await Promise.resolve();
    await Promise.resolve();

    expect(pullsAtSync).toBe(1);
    expect(upstreamPulls).toBe(3);
    expect(probe.values).toEqual([0, 1]);
  });

  it('(E) lockstep — 하류 drain throw는 in-flight 마커를 지우지 않는다', () => {
    // 이 테스트도 수리 전에 초록이다. 증인 자격은 catch를 flush 전체로 넓히는 변이에 있다 —
    // 마커의 유효 범위는 이 Pull 호출 프레임뿐이라 살아있는 in-flight를 지우면 과당김이 된다.
    let upstreamPulls = 0;
    const stream = Stream.make<number, never, never>((_env, sink) => {
      const talkback: Talkback = signal => {
        if (signal === TalkbackKind.Cancel) return;
        upstreamPulls += 1;
        if (upstreamPulls > 200) throw new Error('LIVELOCK');
      };
      sink(start(talkback));
    });

    // 빌트인은 전부 next 안에서만 push한다 — drain을 상류 Push와 무관하게 일으키려면 저작이 필요하다.
    let emit: (value: number) => void = () => {};
    const externallyDriven = operator<number, number>(ctx => {
      emit = value => ctx.push(value);
      ctx.subscribe({ mode: 'lockstep', next: v => ctx.push(v) });
    });

    const probe = drive<number, never>();
    let armed = false;
    const probeThrowingOnce: Sink<number, never> = signal => {
      probe.sink(signal);
      if (signal.tag !== SinkSignalKind.Push || !armed) return;
      armed = false;
      throw new Error('drain boom');
    };
    stream.pipe(externallyDriven).run(makeRootEnv(), probeThrowingOnce);

    probe.pull();
    expect(upstreamPulls).toBe(1); // 상류 Pull 1개가 in-flight다
    // 외부 emit은 저자 소유 프레임이라 그 배달 throw는 연산자 Failure로 정산된다. drain throw를
    // 호출부로 받으려면 drain을 하류 Pull 프레임에서 일으켜야 한다 — 98은 수요를 쓰고 99는 쌓인다.
    emit(98);
    emit(99);
    armed = true;

    expect(() => probe.pull()).toThrow('drain boom');
    probe.pull(); // 마커가 살아 있으면 이 Pull은 in-flight에 병합된다

    expect(upstreamPulls).toBe(1);
    expect(probe.values).toEqual([98, 99]);
  });

  it('(F) lockstep — 형제 구독자의 throw가 무고한 가지를 죽이지 않는다', async () => {
    // 던지는 형제를 앞에 세운다 — broadcast가 격리돼 있으므로 뒤에 선 가지도 그 라운드를
    // 받는다. 첫 값이 빠지면 배달 격리가 뚫린 것이고, 값이 멈추면 마커가 latch된 것이다.
    let upstreamPulls = 0;
    const stream = Stream.make<number, never, never>((_env, sink) => {
      let i = 0;
      const talkback: Talkback = signal => {
        if (signal === TalkbackKind.Cancel) return;
        upstreamPulls += 1;
        sink(push(i++));
      };
      sink(start(talkback));
    });

    const shared = stream.share();
    let armed = true;
    const siblingErrors: unknown[] = [];
    const sibling: Sink<number, never> = signal => {
      if (signal.tag === SinkSignalKind.Terminate) {
        const exit: Exit<void, unknown> = signal.exit;
        if (Exit.isFailure(exit)) {
          siblingErrors.push(exit.error);
        }
        return;
      }
      if (signal.tag !== SinkSignalKind.Push || !armed) return;
      armed = false;
      throw new Error('sibling boom');
    };
    shared.run(makeRootEnv(), sibling);

    const probe = drive<number, never>();
    shared.pipe(lockstepId()).run(makeRootEnv(), probe.sink);

    captured = captureUnhandled();
    const thrown = pullCollectingThrows(probe.pull, 4);

    // 상류는 건강하다 — 죽는다면 그것은 남의 throw 때문이다.
    expect(probe.values).toEqual([0, 1, 2, 3]);
    expect(upstreamPulls).toBe(4); // 유실 라운드를 메우던 여분이 없다 — 하류 Pull과 1:1이다
    expect(probe.exits).toHaveLength(0);
    // fan-out은 형제의 throw를 Pull 호출부로 되던지지 않는다 — 그 형제만 Failure로 끝난다.
    expect(thrown).toEqual([]);
    expect(siblingErrors).toHaveLength(1);
    const [error] = siblingErrors;
    expect(Exit.isUnknownError(error) && (error.defect as Error).message).toBe(
      'sibling boom'
    );
    await captured.flush();
    expect(captured.errors).toEqual([]);
  });

  it('(G) lockstep 뒤 share — 구독자 둘이 값과 종료를 모두 받는다', () => {
    // 110이 「완결이 아니다」로 적은 체인이다. B의 값 배열은 두 수리가 모두 있어야 나온다 —
    // share의 마커(110)와 이 엔진의 마커(여기).
    let upstreamPulls = 0;
    let armed = true;
    const stream = Stream.make<number, never, never>((_env, sink) => {
      let i = 0;
      const talkback: Talkback = signal => {
        if (signal === TalkbackKind.Cancel) return;
        upstreamPulls += 1;
        if (armed) {
          armed = false;
          throw new Error('pull boom');
        }
        sink(push(i++));
      };
      sink(start(talkback));
    });

    const shared = stream.pipe(lockstepId()).share();
    const a = drive<number, never>();
    const b = drive<number, never>();
    shared.run(makeRootEnv(), a.sink);
    shared.run(makeRootEnv(), b.sink);

    const thrown = pullCollectingThrows(a.pull, 4);

    expect(a.values).toEqual([0, 1, 2, 3]);
    expect(b.values).toEqual([0, 1, 2, 3]);
    expect(upstreamPulls).toBe(5);
    expect(a.exits).toHaveLength(0);
    expect(thrown).toEqual(['pull boom']);
  });

  it('(H) eager — 관통 throw 뒤 자가구동이 재개된다', () => {
    // 축 ①(lockstep 마커)만으로는 여기가 붉다. eager는 latch가 아니라 자가구동 사슬(상류 Push)이
    // 끊겨 멈추므로 처방이 다르다 — 두 축이 독립임의 증인이다.
    let upstreamPulls = 0;
    let armed = true;
    const stream = Stream.make<number, never, never>((_env, sink) => {
      let i = 0;
      const talkback: Talkback = signal => {
        if (signal === TalkbackKind.Cancel) return;
        upstreamPulls += 1;
        if (armed) {
          armed = false;
          throw new Error('pull boom');
        }
        if (i < 5) {
          sink(push(i++));
        }
      };
      sink(start(talkback));
    });

    const eagerId = operator<number, number>(ctx => {
      ctx.subscribe({ mode: 'eager', next: v => ctx.push(v) });
    });

    const probe = drive<number, never>();
    stream.pipe(eagerId).run(makeRootEnv(), probe.sink);

    const thrown = pullCollectingThrows(probe.pull, 4);

    // 7 = 던진 1 + 값 5 + 소진 확인 1. 하류 Pull 넷 중 셋은 여전히 무시된다.
    expect(upstreamPulls).toBe(7);
    expect(probe.values).toEqual([0, 1, 2, 3, 4]);
    expect(probe.exits).toHaveLength(0);
    expect(thrown).toEqual(['pull boom']);
  });
});

describe('operator — 구독 격리', () => {
  it('구독 둘이 각자 버퍼를 갖는다 — 잔여가 서로 새지 않는다', () => {
    // 상류 값 하나마다 셋을 방출하는 lockstep — demand보다 많이 밀어 버퍼에 잔여를 남긴다.
    // demand 상태가 구독당이 아니라 모듈에 살면 두 구독의 잔여가 한 자리에서 섞인다.
    const fanOut = () =>
      operator<number, number>(ctx => {
        ctx.subscribe({
          mode: 'lockstep',
          next: v => {
            ctx.push(v * 10);
            ctx.push(v * 10 + 1);
            ctx.push(v * 10 + 2);
          },
        });
      });

    const a = drive<number, never>();
    const b = drive<number, never>();
    Stream.fromIterable([1]).pipe(fanOut()).run(makeRootEnv(), a.sink);
    Stream.fromIterable([2]).pipe(fanOut()).run(makeRootEnv(), b.sink);

    a.pull();
    b.pull();
    b.pull();
    a.pull();

    expect(a.values).toEqual([10, 11]);
    expect(b.values).toEqual([20, 21]);
    expect(a.exits).toHaveLength(0);
    expect(b.exits).toHaveLength(0);
  });
});

describe('operator — 저작 표면', () => {
  it('ctx의 메서드를 떼어 써도 동작한다 — 구조분해 저작', () => {
    // 저자가 쥐는 것은 ctx라는 객체가 아니라 그 위의 네 함수다. 프로토타입 메서드로 내리면
    // this가 끊겨 이 저작이 조용히 죽는다(값 0개 + Failure).
    const double = operator<number, number>(ctx => {
      const { push, subscribe } = ctx;
      subscribe({ mode: 'passthrough', next: v => push(v * 2) });
    });

    const probe = drive<number, never>();
    Stream.fromIterable([1, 2, 3]).pipe(double).run(makeRootEnv(), probe.sink);

    probe.pull();
    probe.pull();
    probe.pull();

    expect(probe.values).toEqual([2, 4, 6]);
    expect(probe.exits).toHaveLength(0);
  });
});

/**
 * passthrough의 수요 계약은 횟수 보존이다 — 하류 Pull N회가 상류 Pull N회가 된다(share는 반대로 접는다).
 * 상류가 비동기로 greet하기 전에 온 Pull은 pendingPulls에 쌓이고 Start에서 replay된다. replay가 관통 throw로
 * 중단되면 남은 큐가 잠들므로, 직결 경로가 큐부터 태운다.
 */
describe('operator — passthrough 수요 큐', () => {
  /** 지연 greet 상류 — throwOnPull 번째 Pull에서 던진다. */
  const lateGreet = (throwOnPull: number) => {
    let pulls = 0;
    let greetError: unknown;
    const stream = Stream.make<number, never, never>((_env, sink) => {
      let i = 0;
      const talkback: Talkback = signal => {
        if (signal === TalkbackKind.Cancel) {
          return;
        }
        pulls += 1;
        if (pulls === throwOnPull) {
          throw new Error('upstream boom');
        }
        sink(push(i++));
      };
      // replay를 관통한 throw는 greet 호출부로 되돌아온다 — 그 자리가 상류 저작의 몫이다.
      // 여기서 받지 않으면 microtask 밖으로 새어 러너의 unhandled가 된다(관측이 아니라 오염).
      queueMicrotask(() => {
        try {
          sink(start(talkback));
        } catch (error) {
          greetError = error;
        }
      });
    });
    return { stream, pulls: () => pulls, greetError: () => greetError };
  };

  // 정상 경로의 횟수 보존은 (n)이 이미 잰다(동기 greet · Pull 2회). 여기 하나만 두는 것은
  // 그 증인과 검출력이 겹치지 않는 갈래이기 때문이다 — replay가 중단된 뒤의 큐.
  it('(J) replay가 throw로 끊겨도 남은 큐는 다음 Pull이 이어 태운다', async () => {
    const { stream, pulls, greetError } = lateGreet(1); // 첫 replay Pull에서 던진다
    const probe = drive<number, never>();
    stream.map(v => v).run(makeRootEnv(), probe.sink);

    probe.pull();
    probe.pull();
    probe.pull();
    await Promise.resolve();
    expect(pulls()).toBe(1); // 첫 Pull이 던져 replay가 거기서 끊겼다
    // 관통 throw는 삼켜지지 않고 greet 호출부로 되돌아간다(연산자가 종료를 지어내지 않는다).
    expect((greetError() as Error | undefined)?.message).toBe('upstream boom');

    probe.pull();
    probe.pull();

    // 하류 Pull 5회 = 상류 Pull 5회. 큐를 이어 태우지 않으면 3에서 멈춘다(수요 2개 실종).
    expect(pulls()).toBe(5);
    // 값은 4개 — 던진 Pull 하나는 상류에 도달했고 소비됐다(재시도하지 않는다).
    expect(probe.values).toEqual([0, 1, 2, 3]);
  });
});

/** 기록 sink — 신호를 문자열로 남긴다. throwOn에 든 신호에서 던진다(push는 첫 번만). */
const recorder = (...throwOn: Array<'push' | 'terminate'>) => {
  const log: string[] = [];
  let talkback: Talkback = noopTalkback;
  let armed = true;
  const sink: Sink<number, unknown> = signal => {
    if (signal.tag === SinkSignalKind.Start) {
      talkback = signal.talkback;
      return;
    }
    if (signal.tag === SinkSignalKind.Push) {
      log.push(`push:${signal.value}`);
      if (throwOn.includes('push') && armed) {
        armed = false;
        throw new Error('sink boom');
      }
      return;
    }
    log.push(`terminate:${describeExit(signal.exit)}`);
    if (throwOn.includes('terminate')) throw new Error('sink terminate boom');
  };
  return {
    log,
    sink,
    pull: () => talkback(TalkbackKind.Pull),
    cancel: () => talkback(TalkbackKind.Cancel),
  };
};

/** Pull마다 0,1,2…를 동기로 내고 Cancel 횟수를 센다. */
const counted = () => {
  const stat = { pulls: 0, cancels: 0 };
  const stream = Stream.make<number, never, never>((_env, sink) => {
    let i = 0;
    sink(
      start(signal => {
        if (signal === TalkbackKind.Cancel) {
          stat.cancels += 1;
          return;
        }
        stat.pulls += 1;
        sink(push(i++));
      })
    );
  });
  return { stream, stat };
};

let captured: ReturnType<typeof captureUnhandled> | undefined;
afterEach(() => {
  captured?.restore();
  captured = undefined;
  vi.useRealTimers();
});

describe('operator — 저자 throw와 배달 throw의 출처', () => {
  /** next마다 1ms 타이머 뒤에 ctx.push하는 연산자 — 그 push의 호출부는 저자 소유 프레임이다. */
  const pushAfterTimer = () =>
    operator<number, number>(ctx => {
      const ids = new Set<ReturnType<typeof setTimeout>>();
      ctx.subscribe({
        mode: 'passthrough',
        next: v => {
          const id = setTimeout(() => {
            ids.delete(id);
            ctx.push(v);
          }, 1);
          ids.add(id);
        },
      });
      return () => ids.forEach(clearTimeout);
    });

  /** Pull에는 답하지 않고 Cancel에서 던지는 보조 — 해지 핸들이 새는 throw의 출처다. */
  const throwsOnCancel = () =>
    Stream.make<number, never, never>((_env, sink) => {
      sink(
        start(signal => {
          if (signal === TalkbackKind.Cancel) {
            throw new Error('secondary cancel boom');
          }
        })
      );
    });

  it('저자 콜백 안 ctx.push의 하류 throw는 연산자 Failure로 바뀌지 않고 Pull 호출부로 간다', () => {
    const { stream, stat } = counted();
    const down = recorder('push');
    stream
      .pipe(
        operator<number, number>(ctx =>
          ctx.subscribe({ mode: 'passthrough', next: v => ctx.push(v) })
        )
      )
      .run(makeRootEnv(), down.sink);

    expect(() => down.pull()).toThrow('sink boom');
    expect(down.log).toEqual(['push:0']);
    expect(stat.cancels).toBe(0);
    down.pull();
    expect(down.log).toEqual(['push:0', 'push:1']);
  });

  it('저자 콜백 안 ctx.terminate의 하류 throw도 Failure로 바뀌지 않고 호출부로 간다', () => {
    const { stream } = counted();
    const down = recorder('terminate');
    stream
      .pipe(
        operator<number, number, string>(ctx =>
          ctx.subscribe({
            mode: 'passthrough',
            next: () => ctx.terminate(Exit.fail('stop')),
          })
        )
      )
      .run(makeRootEnv(), down.sink);

    expect(() => down.pull()).toThrow('sink terminate boom');
    expect(down.log).toEqual(['terminate:Failure:stop']);
  });

  it('저자가 하류 throw를 잡아 제 오류를 던지면 그것은 저자 오류로 Failure가 된다', () => {
    const { stream, stat } = counted();
    const down = recorder('push');
    stream
      .pipe(
        operator<number, number>(ctx =>
          ctx.subscribe({
            mode: 'passthrough',
            next: v => {
              try {
                ctx.push(v);
              } catch {
                throw new Error('author wraps');
              }
            },
          })
        )
      )
      .run(makeRootEnv(), down.sink);

    expect(() => down.pull()).not.toThrow();
    expect(down.log).toEqual(['push:0', 'terminate:Failure:UE(author wraps)']);
    expect(stat.cancels).toBe(1);
  });

  it('저자 소유 프레임(타이머)의 배달 throw는 살아 있는 하류를 Failure(UnknownError)로 1회 끝내고 상류를 끊는다', async () => {
    vi.useFakeTimers();
    captured = captureUnhandled();
    const { stream, stat } = counted();
    const down = recorder('push');
    stream.pipe(pushAfterTimer()).run(makeRootEnv(), down.sink);
    down.pull();

    expect(() => vi.advanceTimersByTime(1)).not.toThrow();
    expect(down.log).toEqual(['push:0', 'terminate:Failure:UE(sink boom)']);
    expect(stat.cancels).toBe(1);
    // Failure로 전한 오류는 보고하지 않는다 — 같은 사고를 두 번 보이지 않는다.
    vi.useRealTimers();
    await captured.flush();
    expect(captured.errors).toEqual([]);
  });

  // 정산이 다시 던져도 타이머 프레임에는 받을 호출부가 없다 — 새면 호스트 uncaught다.
  it.each([
    [
      '하류 종료 배달도 던진다',
      () => counted().stream,
      () => recorder('push', 'terminate'),
      'sink terminate boom',
    ],
    [
      '상류 Cancel이 던진다',
      () =>
        naturals(() => {
          throw new Error('upstream boom');
        }),
      () => recorder('push'),
      'upstream boom',
    ],
  ])(
    '저자 소유 프레임의 Failure 정산에서 %s — 타이머로 새지 않고 Failure 1회 뒤 그 throw를 보고한다',
    async (_name, upstream, makeDown, reported) => {
      vi.useFakeTimers();
      captured = captureUnhandled();
      const down = makeDown();
      upstream().pipe(pushAfterTimer()).run(makeRootEnv(), down.sink);
      down.pull();

      expect(() => vi.advanceTimersByTime(1)).not.toThrow();
      expect(down.log).toEqual(['push:0', 'terminate:Failure:UE(sink boom)']);
      vi.useRealTimers();
      await captured.flush();
      expect(messagesOf(captured.errors)).toEqual([reported]);
    }
  );

  it('저자 콜백 안에서 부른 보조 해지 핸들의 Cancel throw는 Failure로 바뀌지 않고 Pull 호출부로 간다', () => {
    const { stream, stat } = counted();
    const down = recorder();
    stream
      .pipe(
        operator<number, number>(ctx => {
          const stop = ctx.observe(throwsOnCancel(), {});
          ctx.subscribe({
            mode: 'passthrough',
            next: v => {
              stop();
              ctx.push(v);
            },
          });
        })
      )
      .run(makeRootEnv(), down.sink);

    expect(() => down.pull()).toThrow('secondary cancel boom');
    expect(down.log).toEqual([]);
    expect(stat.cancels).toBe(0);
    // 해지는 멱등이고 연산자는 살아 있다 — 다음 Pull의 값은 그대로 흐른다.
    down.pull();
    expect(down.log).toEqual(['push:1']);
  });

  it('저자 소유 프레임(타이머)에서 부른 보조 해지 핸들의 Cancel throw는 하류를 Failure(UnknownError)로 1회 끝낸다', async () => {
    vi.useFakeTimers();
    captured = captureUnhandled();
    const { stream, stat } = counted();
    const down = recorder();
    stream
      .pipe(
        operator<number, number>(ctx => {
          const stop = ctx.observe(throwsOnCancel(), {});
          const id = setTimeout(stop, 1);
          ctx.subscribe({ mode: 'passthrough', next: v => ctx.push(v) });
          return () => clearTimeout(id);
        })
      )
      .run(makeRootEnv(), down.sink);
    down.pull();

    expect(() => vi.advanceTimersByTime(1)).not.toThrow();
    expect(down.log).toEqual([
      'push:0',
      'terminate:Failure:UE(secondary cancel boom)',
    ]);
    expect(stat.cancels).toBe(1);
    vi.useRealTimers();
    await captured.flush();
    expect(captured.errors).toEqual([]);
  });

  it('저자 소유 프레임의 배달 throw가 이미 끝난 하류에서 오면 종료를 지어내지 않고 보고한다', async () => {
    vi.useFakeTimers();
    captured = captureUnhandled();
    const { stream } = counted();
    const log: string[] = [];
    let pull = () => {};
    stream
      .pipe(
        operator<number, number>(ctx =>
          ctx.subscribe({
            mode: 'passthrough',
            next: v => void setTimeout(() => ctx.push(v), 1),
          })
        )
      )
      .toCallbag()(0, ((t: number, d?: unknown) => {
      if (t === 0) {
        pull = () => (d as (t: number) => void)(1);
        return;
      }
      log.push(t === 1 ? `data:${String(d)}` : 'end');
      if (t === 1) throw new Error('consumer boom');
    }) as never);
    pull();

    expect(() => vi.advanceTimersByTime(1)).not.toThrow();
    vi.useRealTimers();
    await captured.flush();
    expect(log).toEqual(['data:0']);
    expect(messagesOf(captured.errors)).toEqual(['consumer boom']);
  });

  it('하류 Cancel로 이미 끝난 뒤의 저자 throw는 버리지 않고 보고한다', async () => {
    captured = captureUnhandled();
    const { stream } = counted();
    const down = recorder();
    stream
      .pipe(
        operator<number, number>(ctx =>
          ctx.subscribe({
            mode: 'passthrough',
            next: v => {
              ctx.push(v);
              throw new Error('late author');
            },
          })
        )
      )
      .run(makeRootEnv(), signal => {
        down.sink(signal);
        if (signal.tag === SinkSignalKind.Push) {
          down.cancel();
        }
      });
    down.pull();
    await captured.flush();

    expect(down.log).toEqual(['push:0']);
    expect(messagesOf(captured.errors)).toEqual(['late author']);
  });
});

describe('operator — failFromCallback의 상류 Cancel 래치', () => {
  it('상류 Terminate 뒤 observer.terminate가 던져도 그 상류에 Cancel을 보내지 않는다', () => {
    const log: string[] = [];
    const up = Stream.make<number, never, never>((_env, sink) => {
      sink(
        start(signal => {
          log.push(signal === TalkbackKind.Cancel ? 'Cancel' : 'Pull');
          if (signal === TalkbackKind.Pull) {
            sink(terminate(Exit.success));
          }
        })
      );
    });
    const { exit } = collect(
      up.pipe(
        operator<number, number>(ctx =>
          ctx.subscribe({
            mode: 'passthrough',
            next: v => ctx.push(v),
            terminate: () => {
              throw new Error('terminate boom');
            },
          })
        )
      )
    );

    expect(log).toEqual(['Pull']);
    expect(describeExit(exit)).toBe('Failure:UE(terminate boom)');
  });

  it('ctx.terminate로 이미 Cancel한 상류에는 뒤따른 저자 throw가 Cancel을 다시 보내지 않는다', () => {
    const { stream, stat } = counted();
    const { values, exit } = collect(
      stream.pipe(
        operator<number, number>(ctx =>
          ctx.subscribe({
            mode: 'lockstep',
            next: v => {
              ctx.push(v);
              ctx.terminate();
              throw new Error('after terminate');
            },
          })
        )
      )
    );

    expect(stat.cancels).toBe(1);
    expect(values).toEqual([0]); // 던지기 전에 낸 값은 먼저 나간다
    expect(describeExit(exit)).toBe('Failure:UE(after terminate)');
  });
});

describe('operator — 상류 Cancel과 종료 배달이 함께 던질 때', () => {
  const cancelThrows = () =>
    naturals(() => {
      throw new Error('upstream boom');
    });

  it('저자 throw 정산이면 배달 throw는 Pull 호출부로 가고 Cancel throw는 보고된다', async () => {
    captured = captureUnhandled();
    const down = recorder('terminate');
    cancelThrows()
      .pipe(
        operator<number, number>(ctx =>
          ctx.subscribe({
            mode: 'passthrough',
            next: () => {
              throw new Error('next boom');
            },
          })
        )
      )
      .run(makeRootEnv(), down.sink);

    expect(() => down.pull()).toThrow('sink terminate boom');
    expect(down.log).toEqual(['terminate:Failure:UE(next boom)']);
    // finally가 배달 throw로 Cancel throw를 덮으면 그 오류는 흔적 없이 사라진다.
    await captured.flush();
    expect(messagesOf(captured.errors)).toEqual(['upstream boom']);
  });

  it('ctx.terminate 정산이면 배달 throw는 Pull 호출부로 가고 Cancel throw는 보고된다', async () => {
    captured = captureUnhandled();
    const down = recorder('terminate');
    cancelThrows()
      .pipe(
        operator<number, number, string>(ctx =>
          ctx.subscribe({
            mode: 'passthrough',
            next: () => ctx.terminate(Exit.fail('stop')),
          })
        )
      )
      .run(makeRootEnv(), down.sink);

    expect(() => down.pull()).toThrow('sink terminate boom');
    expect(down.log).toEqual(['terminate:Failure:stop']);
    await captured.flush();
    expect(messagesOf(captured.errors)).toEqual(['upstream boom']);
  });
});

describe('operator — setup은 배달 깊이 0의 저자 콜백이다', () => {
  const setupThrows = () =>
    operator<number, number>(() => {
      throw new Error('setup boom');
    });

  it('setup throw는 start 뒤 Failure(UnknownError)로 끝나고 상류를 구독하지 않는다', () => {
    let subscribed = 0;
    const up = Stream.make<number, never, never>((_env, sink) => {
      subscribed += 1;
      sink(start(() => {}));
    });
    const signals: string[] = [];
    expect(() =>
      up.pipe(setupThrows()).run(makeRootEnv(), signal => {
        signals.push(
          signal.tag === SinkSignalKind.Start
            ? 'start'
            : signal.tag === SinkSignalKind.Push
              ? 'push'
              : `terminate:${describeExit(signal.exit)}`
        );
      })
    ).not.toThrow();

    expect(signals).toEqual(['start', 'terminate:Failure:UE(setup boom)']);
    expect(subscribed).toBe(0);
  });

  // setup 적재분은 start 뒤 나갈 길이 있다 — 버리지 않으면 실패한 setup의 값이 Failure보다 먼저 나간다.
  it.each(['lockstep', 'passthrough', 'eager'] as const)(
    '%s — setup이 적재한 값은 setup throw 뒤 하류로 나가지 않는다',
    mode => {
      const { values, exit } = collect(
        Stream.of(1, 2).pipe(
          operator<number, number>(ctx => {
            ctx.subscribe({ mode, next: v => ctx.push(v) });
            ctx.push(-1);
            throw new Error('setup boom');
          })
        )
      );
      expect(values).toEqual([]);
      expect(describeExit(exit)).toBe('Failure:UE(setup boom)');
    }
  );

  it('하류 catchAll이 setup throw를 next throw와 같은 채널로 잡는다', () => {
    const { values, exit } = collect(
      Stream.of(1)
        .pipe(setupThrows())
        .catchAll(() => Stream.of(99))
    );
    expect(values).toEqual([99]);
    expect(Exit.isSuccess(exit)).toBe(true);
  });

  // 둘째 행은 inner 맨 위 연산자가 Start를 먼저 보낸다 — 관통 throw가 flatMap의 Start 뒤 run에
  // 닿으면 되던져져 터미널이 접고 catchAll을 우회한다. 첫 행은 flatMap의 Start 전 접기도 같은 답을 낸다.
  it.each([
    ['inner가 곧 setup 연산자', () => Stream.of(1).pipe(setupThrows())],
    [
      'inner 위에 Start를 먼저 보낸 연산자',
      () =>
        Stream.of(1)
          .pipe(setupThrows())
          .map(x => x),
    ],
  ])(
    'flatMap 경유 동기 프레임에서도 setup throw를 하류 catchAll이 잡는다 — %s',
    (_name, inner) => {
      const { values, exit } = collect(
        Stream.of(1)
          .flatMap(inner)
          .catchAll(() => Stream.of(-1))
      );
      expect(values).toEqual([-1]);
      expect(Exit.isSuccess(exit)).toBe(true);
    }
  );

  it('계약 위반 TypeError도 같은 채널이다 — 등록만 된 보조는 구독되지 않고 반환된 cleanup은 돈다', () => {
    let notifierRuns = 0;
    const notifier = Stream.make<number, never, never>((_env, sink) => {
      notifierRuns += 1;
      sink(start(() => {}));
    });
    let cleaned = 0;
    const missingSubscribe = operator<number, number>(ctx => {
      ctx.observe(notifier, {});
      return () => {
        cleaned += 1;
      };
    });
    const caught: unknown[] = [];
    const { values } = collect(
      Stream.of(1)
        .pipe(missingSubscribe)
        .catchAll(error => {
          caught.push(error);
          return Stream.of(99);
        })
    );

    expect(values).toEqual([99]);
    expect(caught).toHaveLength(1);
    expect(
      Exit.isUnknownError(caught[0]) && (caught[0].defect as Error).message
    ).toBe('operator: setup must call ctx.subscribe or ctx.terminate');
    expect(notifierRuns).toBe(0);
    expect(cleaned).toBe(1);
  });

  it('비동기 프레임의 inner에서도 setup throw가 종료로 도착한다', () => {
    vi.useFakeTimers();
    const exits: string[] = [];
    Stream.sleep(5)
      .flatMap(() => Stream.of(1).pipe(setupThrows()))
      .subscribe({ terminate: e => exits.push(describeExit(e)) });
    vi.advanceTimersByTime(5);
    expect(exits).toEqual(['Failure:UE(setup boom)']);
  });

  it('hot 프레임에서 subscribe 2회 계약 위반은 push 호출부로 새지 않고 Failure가 된다', () => {
    const doubleSubscribe = operator<number, number>(ctx => {
      ctx.subscribe({ mode: 'passthrough', next: v => ctx.push(v) });
      ctx.subscribe({ mode: 'passthrough', next: v => ctx.push(v) });
    });
    const subject = Subject.make<number>();
    const exits: string[] = [];
    subject
      .asStream()
      .switchMap(() => Stream.of(1).pipe(doubleSubscribe))
      .subscribe({ terminate: e => exits.push(describeExit(e)) });

    expect(() => subject.push(1)).not.toThrow();
    expect(exits).toEqual([
      'Failure:UE(operator: ctx.subscribe can be called once per setup)',
    ]);
  });

  it('setup이 실패 종료를 선언한 뒤 던지면 선언이 이기고 throw는 보고된다', async () => {
    captured = captureUnhandled();
    const { exit } = collect(
      Stream.of(1).pipe(
        operator<number, number, string>(ctx => {
          ctx.terminate(Exit.fail('declared'));
          throw new Error('after declare');
        })
      )
    );
    await captured.flush();
    expect(describeExit(exit)).toBe('Failure:declared');
    expect(messagesOf(captured.errors)).toEqual(['after declare']);
  });
});

describe('operator — cleanup throw는 경로와 무관하게 보고 1건이다', () => {
  const throwingCleanup = (
    next?: (
      ctx: { push(v: number): void; terminate(e?: Exit<void, unknown>): void },
      v: number
    ) => void,
    mode: 'passthrough' | 'lockstep' = 'passthrough'
  ) =>
    operator<number, number>(ctx => {
      ctx.subscribe({
        mode,
        next: next ? v => next(ctx, v) : v => ctx.push(v),
      });
      return () => {
        throw new Error('cleanup boom');
      };
    });

  const cases: Array<
    [string, () => { thrown: unknown; exit?: unknown }, unknown]
  > = [
    [
      '터미널 직결 dispose',
      () => {
        vi.useFakeTimers();
        const dispose = Stream.interval(2)
          .pipe(throwingCleanup())
          .subscribe({});
        vi.advanceTimersByTime(5);
        try {
          dispose();
          return { thrown: null };
        } catch (e) {
          return { thrown: e };
        }
      },
      undefined,
    ],
    [
      '연산자 경유 dispose',
      () => {
        vi.useFakeTimers();
        const dispose = Stream.interval(2)
          .pipe(throwingCleanup())
          .map(x => x)
          .subscribe({});
        vi.advanceTimersByTime(5);
        try {
          dispose();
          return { thrown: null };
        } catch (e) {
          return { thrown: e };
        }
      },
      undefined,
    ],
    [
      '정상 완료',
      () => {
        try {
          return {
            thrown: null,
            exit: describeExit(
              collect(Stream.of(1, 2).pipe(throwingCleanup())).exit
            ),
          };
        } catch (e) {
          return { thrown: e };
        }
      },
      'Success',
    ],
    [
      'ctx.terminate 완료',
      () => ({
        thrown: null,
        exit: describeExit(
          collect(
            Stream.of(1, 2, 3).pipe(
              throwingCleanup((ctx, v) => {
                ctx.push(v);
                if (v === 2) {
                  ctx.terminate();
                }
              }, 'lockstep')
            )
          ).exit
        ),
      }),
      'Success',
    ],
    [
      '저자 throw',
      () => ({
        thrown: null,
        exit: describeExit(
          collect(
            Stream.of(1).pipe(
              throwingCleanup(() => {
                throw new Error('next boom');
              })
            )
          ).exit
        ),
      }),
      'Failure:UE(next boom)',
    ],
    [
      '수동 sink settle',
      () => {
        const log: string[] = [];
        let tb: Talkback = noopTalkback;
        try {
          Stream.of(1)
            .pipe(throwingCleanup())
            .run(makeRootEnv(), signal => {
              if (signal.tag === SinkSignalKind.Start) {
                tb = signal.talkback;
                tb(TalkbackKind.Pull);
              } else if (signal.tag === SinkSignalKind.Push) {
                log.push('push');
                tb(TalkbackKind.Pull);
              } else {
                log.push(describeExit(signal.exit));
              }
            });
          return { thrown: null, exit: log };
        } catch (e) {
          return { thrown: e };
        }
      },
      ['push', 'Success'],
    ],
    [
      'toCallbag talkback(2)',
      () => {
        let tb: (t: number) => void = () => {};
        Stream.interval(2).pipe(throwingCleanup()).toCallbag()(0, ((
          t: number,
          d?: unknown
        ) => {
          if (t === 0) {
            tb = d as (t: number) => void;
          }
        }) as never);
        try {
          tb(2);
          return { thrown: null };
        } catch (e) {
          return { thrown: e };
        }
      },
      undefined,
    ],
  ];

  it.each(cases)('%s', async (_name, run, expectedExit) => {
    captured = captureUnhandled();
    const result = run();
    vi.useRealTimers();
    await captured.flush();
    expect(result.thrown).toBeNull();
    expect(messagesOf(captured.errors)).toEqual(['cleanup boom']);
    expect(result.exit).toEqual(expectedExit);
  });
});

describe('operator — 닫힌 scope에서 시작된 구독', () => {
  it('닫힌 env로 run하면 Start 뒤 setup·보조·상류를 열지 않고 자원도 남기지 않는다', () => {
    const log: string[] = [];
    let live = 0;
    const op = operator<number, number>(ctx => {
      log.push('setup');
      ctx.subscribe({
        mode: 'passthrough',
        next: v => {
          live += 1;
          ctx.push(v);
        },
      });
      return () => {
        live = 0;
      };
    });
    const subject = Subject.make<number>();
    const env = makeRootEnv();
    env.scope.close(Exit.success);
    const signals: number[] = [];
    subject
      .asStream()
      .pipe(op)
      .run(env, signal => signals.push(signal.tag));
    subject.push(1);
    subject.push(2);

    expect(log).toEqual([]);
    expect(signals).toEqual([SinkSignalKind.Start]);
    expect(live).toBe(0);
  });

  it('열린 env에서는 같은 연산자가 next 시점 자원을 cleanup으로 전부 돌려받는다', () => {
    let live = 0;
    const op = operator<number, number>(ctx => {
      ctx.subscribe({
        mode: 'passthrough',
        next: v => {
          live += 1;
          ctx.push(v);
        },
      });
      return () => {
        live = 0;
      };
    });
    const subject = Subject.make<number>();
    const env = makeRootEnv();
    let tb: Talkback = noopTalkback;
    subject
      .asStream()
      .pipe(op)
      .run(env, signal => {
        if (signal.tag === SinkSignalKind.Start) {
          tb = signal.talkback;
        }
      });
    subject.push(1);
    subject.push(2);
    expect(live).toBe(2);
    tb(TalkbackKind.Cancel);
    expect(live).toBe(0);
  });

  /**
   * scope를 보지 않고 Cancel 뒤에도 방출을 멈추지 않는 상류 — 닫힌 뒤 next 0회는 연산자의 래치와
   * 해제가 보낸 상류 Cancel이 각각 보장하고, Cancel 횟수는 해제만 진다.
   */
  const hotIgnoringCancel = (onCancel: () => void) => {
    let emit: (value: number) => void = () => {};
    const stream = Stream.make<number, never, never>((_env, sink) => {
      emit = value => sink(push(value));
      sink(
        start(signal => {
          if (signal === TalkbackKind.Cancel) {
            onCancel();
          }
        })
      );
    });
    return { stream, emit: (value: number) => emit(value) };
  };

  /** 아무것도 내지 않고 Cancel만 알리는 소스 — 보조로도 상류로도 쓴다. */
  const idleSource = (onCancel: () => void) =>
    Stream.make<number, never, never>((_env, sink) => {
      sink(
        start(signal => {
          if (signal === TalkbackKind.Cancel) {
            onCancel();
          }
        })
      );
    });

  it('연 뒤 Cancel 없이 scope만 닫혀도 신호 없이 inert가 되고 상류와 보조를 끊는다', () => {
    let nexts = 0;
    let cleaned = 0;
    const cancels = { upstream: 0, secondary: 0 };
    const up = hotIgnoringCancel(() => {
      cancels.upstream += 1;
    });
    const op = operator<number, number>(ctx => {
      ctx.observe(
        idleSource(() => {
          cancels.secondary += 1;
        }),
        {}
      );
      ctx.subscribe({
        mode: 'passthrough',
        next: v => {
          nexts += 1;
          ctx.push(v);
        },
      });
      return () => {
        cleaned += 1;
      };
    });
    const env = makeRootEnv();
    const signals: number[] = [];
    up.stream.pipe(op).run(env, signal => signals.push(signal.tag));
    up.emit(1);

    env.scope.close(Exit.success);
    up.emit(2);

    expect(nexts).toBe(1);
    expect(signals).toEqual([SinkSignalKind.Start, SinkSignalKind.Push]);
    expect(cleaned).toBe(1);
    expect(cancels).toEqual({ upstream: 1, secondary: 1 });
  });

  it('scope 종료가 보낸 상류 Cancel이 던져도 close는 던지지 않고 보조·cleanup을 이어 가며 그 throw를 보고한다', async () => {
    captured = captureUnhandled();
    let cleaned = 0;
    let secondaryCancels = 0;
    const up = hotIgnoringCancel(() => {
      throw new Error('upstream boom');
    });
    const op = operator<number, number>(ctx => {
      ctx.observe(
        idleSource(() => {
          secondaryCancels += 1;
        }),
        {}
      );
      ctx.subscribe({ mode: 'passthrough', next: v => ctx.push(v) });
      return () => {
        cleaned += 1;
      };
    });
    const env = makeRootEnv();
    up.stream.pipe(op).run(env, () => {});

    // 뒤에 보낼 신호가 없는 자리다 — close 호출부로 되던지지 않는다.
    expect(() => env.scope.close(Exit.success)).not.toThrow();
    expect(secondaryCancels).toBe(1);
    expect(cleaned).toBe(1);
    await captured.flush();
    expect(messagesOf(captured.errors)).toEqual(['upstream boom']);
  });

  type LateCall = <E>(ctx: OperatorContext<number, number, E | string>) => void;
  const lateCalls: Array<[string, LateCall]> = [
    ['push(7)', ctx => ctx.push(7)],
    ['terminate()', ctx => ctx.terminate()],
    ["terminate(Exit.fail('late'))", ctx => ctx.terminate(Exit.fail('late'))],
  ];

  it.each(lateCalls)(
    '연 뒤 scope가 닫히면 setup이 쥔 ctx의 %s도 하류로 신호를 내지 않는다',
    (_name, call) => {
      // ctx의 E는 setup이 받는 상류 E라 밖으로 꺼내지 않는다 — 쥔 ctx에 호출을 대는 함수로 잡는다.
      let held: ((late: LateCall) => void) | undefined;
      let cleaned = 0;
      const op = operator<number, number, string>(ctx => {
        held = late => late(ctx);
        ctx.subscribe({ mode: 'passthrough', next: v => ctx.push(v) });
        return () => {
          cleaned += 1;
        };
      });
      const env = makeRootEnv();
      const signals: number[] = [];
      idleSource(() => {})
        .pipe(op)
        .run(env, signal => signals.push(signal.tag));

      env.scope.close(Exit.success);
      held!(call);

      expect(signals).toEqual([SinkSignalKind.Start]);
      expect(cleaned).toBe(1);
    }
  );
});

describe('operator — 늦은 Start에 보내는 Cancel이 던질 때', () => {
  /** 5ms 뒤에야 greet하고 Cancel에서 던지는 소스. */
  const lateThrowingOnCancel = (cancels: string[]) =>
    Stream.make<number, never, never>((_env, sink) => {
      setTimeout(() => {
        sink(
          start(signal => {
            if (signal !== TalkbackKind.Cancel) return;
            cancels.push('Cancel');
            throw new Error('late cancel boom');
          })
        );
      }, 5);
    });

  it.each(['upstream', 'secondary'] as const)(
    '%s — 받을 프레임이 없어 보고한다',
    async which => {
      vi.useFakeTimers();
      captured = captureUnhandled();
      const cancels: string[] = [];
      const late = lateThrowingOnCancel(cancels);
      const src =
        which === 'upstream'
          ? late.pipe(
              operator<number, number>(ctx =>
                ctx.subscribe({ mode: 'passthrough', next: v => ctx.push(v) })
              )
            )
          : never().pipe(
              operator<number, number>(ctx => {
                ctx.observe(late, {});
                ctx.subscribe({ mode: 'passthrough', next: v => ctx.push(v) });
              })
            );
      const down = recorder();
      src.run(makeRootEnv(), down.sink);
      down.cancel();

      // Start를 배달한 상류 프레임은 그 Cancel 오류를 받을 자격이 없다 — 되던지면 타이머로 샌다.
      expect(() => vi.advanceTimersByTime(5)).not.toThrow();
      expect(cancels).toEqual(['Cancel']);
      vi.useRealTimers();
      await captured.flush();
      expect(messagesOf(captured.errors)).toEqual(['late cancel boom']);
    }
  );
});

describe('operator — 보조 늦은 Start', () => {
  it('settle 뒤 도착한 보조 Start에 Cancel을 정확히 1회 보낸다', () => {
    vi.useFakeTimers();
    const log: string[] = [];
    let ticks = 0;
    const late = Stream.make<number, never, never>((_env, sink) => {
      setTimeout(() => {
        let closed = false;
        let id: ReturnType<typeof setInterval> | undefined;
        sink(
          start(signal => {
            if (signal !== TalkbackKind.Cancel) return;
            log.push('Cancel');
            closed = true;
            clearInterval(id);
          })
        );
        if (!closed) {
          id = setInterval(() => {
            ticks += 1;
            sink(push(0));
          }, 2);
        }
      }, 5);
    });
    const { values, exit } = collect(Stream.of(1, 2, 3).takeUntil(late));
    vi.advanceTimersByTime(30);

    expect(values).toEqual([1, 2, 3]);
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(log).toEqual(['Cancel']);
    expect(ticks).toBe(0);
  });

  /** 5ms 뒤에야 greet하고 Cancel에서 던지는 소스. */
  const lateCancelThrows = () =>
    Stream.make<number, never, never>((_env, sink) => {
      setTimeout(() => {
        sink(
          start(signal => {
            if (signal === TalkbackKind.Cancel) throw new Error('late cancel');
          })
        );
      }, 5);
    });

  it('settle 뒤 도착한 보조 Start에 보낸 Cancel이 던지면 보고하고 Start를 배달한 타이머 프레임으로 넘기지 않는다', async () => {
    vi.useFakeTimers();
    captured = captureUnhandled();
    const { values, exit } = collect(
      Stream.of(1, 2, 3).takeUntil(lateCancelThrows())
    );
    expect(() => vi.advanceTimersByTime(10)).not.toThrow();
    vi.useRealTimers();
    await captured.flush();

    expect(values).toEqual([1, 2, 3]);
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(messagesOf(captured.errors)).toEqual(['late cancel']);
  });

  it('하류가 떠난 뒤 늦게 온 상류 Start에 보낸 Cancel이 던지면 보고하고 Start를 배달한 프레임으로 넘기지 않는다', async () => {
    vi.useFakeTimers();
    captured = captureUnhandled();
    const dispose = lateCancelThrows()
      .map(x => x)
      .subscribe({});
    dispose();
    expect(() => vi.advanceTimersByTime(10)).not.toThrow();
    vi.useRealTimers();
    await captured.flush();

    expect(messagesOf(captured.errors)).toEqual(['late cancel']);
  });
});

describe('operator — 종료 순서', () => {
  it('터미널은 소비자에게 종료를 알린 뒤 root scope를 닫으므로 cleanup은 terminate 뒤에 돈다', () => {
    const order: string[] = [];
    const op = operator<number, number>(ctx => {
      ctx.subscribe({ mode: 'passthrough', next: v => ctx.push(v) });
      return () => order.push('cleanup');
    });
    Stream.fail('E')
      .pipe(op)
      .subscribe({
        terminate: e => order.push(`terminate:${describeExit(e)}`),
      });
    expect(order).toEqual(['terminate:Failure:E', 'cleanup']);
  });

  it('scope를 닫지 않는 수동 sink는 terminate를 cleanup보다 먼저 받는다', () => {
    const order: string[] = [];
    const op = operator<number, number>(ctx => {
      ctx.subscribe({ mode: 'passthrough', next: v => ctx.push(v) });
      return () => order.push('cleanup');
    });
    Stream.fail('E')
      .pipe(op)
      .run(makeRootEnv(), signal => {
        if (signal.tag === SinkSignalKind.Terminate) {
          order.push(`terminate:${describeExit(signal.exit)}`);
        }
      });
    expect(order).toEqual(['terminate:Failure:E', 'cleanup']);
  });
});

describe('operator — 보조 구독 실패는 observe 시점과 무관하다', () => {
  const observing = (when: 'setup' | 'dynamic') =>
    operator<number, number>(ctx => {
      if (when === 'setup') {
        ctx.observe(throwOnPull(new Error('n2')), {});
      }
      let observed = false;
      ctx.subscribe({
        mode: 'passthrough',
        next: v => {
          if (when === 'dynamic' && !observed) {
            observed = true;
            ctx.observe(throwOnPull(new Error('n2')), {});
          }
          ctx.push(v);
        },
      });
    });

  it.each(['setup', 'dynamic'] as const)(
    '동기 프레임 %s — 관통해 터미널에서 Failure, catchAll은 잡지 않는다',
    when => {
      const { values, exit } = collect(
        Stream.of(10, 20)
          .pipe(observing(when))
          .catchAll(() => Stream.of(-1))
      );
      expect(values).toEqual([]);
      expect(describeExit(exit)).toBe('Failure:UE(n2)');
    }
  );

  it.each(['setup', 'dynamic'] as const)(
    '비동기 프레임 %s — 이음매가 Failure(UnknownError)로 끝낸다',
    when => {
      vi.useFakeTimers();
      const exits: string[] = [];
      Stream.sleep(2)
        .flatMap(() => Stream.interval(2).pipe(observing(when)))
        .subscribe({ terminate: e => exits.push(describeExit(e)) });
      vi.advanceTimersByTime(20);
      expect(exits).toEqual(['Failure:UE(n2)']);
    }
  );
});

describe('operator — 타입 밖 null 옵저버 콜백은 생략과 같다', () => {
  // JS 호출부나 캐스트가 넘긴 null을 부르면 TypeError가 저자 오류로 접혀 종료 원인이 바뀐다.
  const nil = null as never;
  it.each([
    [
      '상류 terminate — 기본 전달로 끝난다',
      () =>
        Stream.of(1, 2).pipe(
          operator<number, number>(ctx =>
            ctx.subscribe({
              mode: 'passthrough',
              next: v => ctx.push(v),
              terminate: nil,
            })
          )
        ),
      [1, 2],
      'Success',
    ],
    [
      '보조 next — 값을 건너뛰고 주류는 그대로 흐른다',
      () =>
        Stream.of(1, 2).pipe(
          operator<number, number>(ctx => {
            ctx.observe(Stream.of(0), { next: nil });
            ctx.subscribe({ mode: 'passthrough', next: v => ctx.push(v) });
          })
        ),
      [1, 2],
      'Success',
    ],
    [
      '보조 terminate — 기본 비대칭 전파로 Failure를 그대로 넘긴다',
      () =>
        Stream.of(1, 2).pipe(
          operator<number, number, string>(ctx => {
            ctx.observe(Stream.fail('notifier'), { terminate: nil });
            ctx.subscribe({ mode: 'passthrough', next: v => ctx.push(v) });
          })
        ),
      [],
      'Failure:notifier',
    ],
  ])('%s', (_name, make, expected, exitTag) => {
    const { values, exit } = collect(make());
    expect(values).toEqual(expected);
    expect(describeExit(exit)).toBe(exitTag);
  });
});

describe('저작 표면의 오류·요구 채널', () => {
  const Cfg = createContext('Cfg')<number>();
  const needCfg = Stream.fromEffect(Effect.context(Cfg));
  const forward = operator<number, number>(ctx => {
    ctx.subscribe({
      mode: 'passthrough',
      next: v => ctx.push(v),
      terminate: exit => ctx.terminate(exit),
    });
  });

  // 타입 전용(미실행) — setup은 상류 E에 다형이라 저자는 EX에 선언한 Failure와 UnknownError만 만든다.
  function _authorChannelWitnesses(
    notifier: Stream<never, 'NotifierErr', never>
  ) {
    operator<number, number>(ctx => {
      // @ts-expect-error 실패하는 notifier는 EX에 선언해야 붙인다
      ctx.observe(notifier, {});
      ctx.subscribe({
        mode: 'passthrough',
        next: v => ctx.push(v),
        // @ts-expect-error 상류 E를 지어낼 수 없다 — 새 Failure는 EX에 선언한다
        terminate: () => ctx.terminate(Exit.fail('forged')),
      });
    });
    operator<number, number>(ctx => {
      // @ts-expect-error 서비스를 요구하는 notifier는 RX에 선언해야 붙인다
      ctx.observe(needCfg, {});
      ctx.subscribe({ mode: 'passthrough', next: v => ctx.push(v) });
      ctx.terminate(Exit.fail(Exit.unknownError('x')));
    });
    operator<number, number>(ctx => {
      // @ts-expect-error 넓은 E 자리에 올려 담아 Failure를 지어낼 수 없다
      const wide: OperatorContext<number, number, unknown> = ctx;
      wide.terminate(Exit.fail('forged'));
      ctx.subscribe({ mode: 'passthrough', next: v => ctx.push(v) });
    });
    const forging = (ctx: OperatorContext<number, number, unknown>) =>
      ctx.terminate(Exit.fail('forged'));
    // @ts-expect-error setup을 unknown E로 주석해도 상류 E 다형을 벗어나지 못한다
    operator<number, number>(forging);
    const collapsed = (ctx: OperatorContext<number, number>) => {
      ctx.subscribe({ mode: 'passthrough', next: v => ctx.push(v) });
    };
    // @ts-expect-error 기본 E로 주석한 setup은 상류 E를 never로 무너뜨리므로 받지 않는다
    operator<number, number>(collapsed);
    const widenedR = <E>(
      ctx: OperatorContext<number, number, E, typeof Cfg>
    ) => {
      ctx.observe(needCfg, {});
      ctx.subscribe({ mode: 'passthrough', next: v => ctx.push(v) });
    };
    // @ts-expect-error R을 주석으로 넓혀도 RX 선언 없이는 요구가 있는 notifier를 붙이지 못한다
    operator<number, number>(widenedR);
    const declared = operator<number, number, 'NotifierErr', typeof Cfg>(
      ctx => {
        ctx.observe(notifier, {});
        ctx.observe(needCfg, {});
        ctx.subscribe({
          mode: 'passthrough',
          next: v => ctx.push(v),
          terminate: () => ctx.terminate(Exit.fail('NotifierErr')),
        });
      }
    );
    const s1: Stream<number, never, never> = Stream.of(1).pipe(forward);
    const s2: Stream<number, 'NotifierErr', typeof Cfg> =
      Stream.of(1).pipe(declared);
    // @ts-expect-error 선언한 EX·RX는 결과 스트림에 남는다
    const s3: Stream<number, never, never> = Stream.of(1).pipe(declared);
    void [s1, s2, s3];
  }
  void _authorChannelWitnesses;

  it('상류 종료를 그대로 넘기는 저자 연산자는 선언 밖 Failure를 만들지 않는다', () => {
    const { values, exit } = collect(Stream.fail<'up'>('up').pipe(forward));
    expect(values).toEqual([]);
    expect(exit).toEqual(Exit.fail('up'));
  });
});

describe('operator — 종료 앞에 낸 값은 먼저 나간다', () => {
  it.each([
    ['Failure', Exit.fail('boom'), 'Failure:boom'],
    ['Interrupt', Exit.interrupt, 'Interrupt'],
  ] as const)(
    '한 프레임에 몰려 온 값은 Pull마다 하나씩 나가고 %s는 마지막 값을 낸 Pull에 실린다',
    async (_name, exit, expected) => {
      captured = captureUnhandled();
      const down = recordSignals<number, string>();
      burstThen<number, string>([1, 2, 3], exit)
        .pipe(lockstepId())
        .run(makeRootEnv(), down.sink);
      down.pull();
      expect(down.log).toEqual(['Start', 'Push:1']);
      down.pull();
      expect(down.log).toEqual(['Start', 'Push:1', 'Push:2']);
      down.pull();
      expect(down.log).toEqual([
        'Start',
        'Push:1',
        'Push:2',
        'Push:3',
        `Terminate:${expected}`,
      ]);
      await captured.flush();
      expect(captured.errors).toEqual([]);
    }
  );

  it('배달 안의 재진입 Pull은 남은 값을 같은 프레임에 잇고 Failure가 따른다', async () => {
    captured = captureUnhandled();
    const down = recordSignals<number, string>(undefined, undefined, {
      onPush: (_value, talkback) => talkback(TalkbackKind.Pull),
    });
    burstThen<number, string>([1, 2, 3], Exit.fail('boom'))
      .pipe(lockstepId())
      .run(makeRootEnv(), down.sink);
    down.pull();
    expect(down.log).toEqual([
      'Start',
      'Push:1',
      'Push:2',
      'Push:3',
      'Terminate:Failure:boom',
    ]);
    await captured.flush();
    expect(captured.errors).toEqual([]);
  });

  it('실패 창에서 하류가 배달 안에서 Cancel하면 남은 값과 실패를 버리고 보고하지 않는다', async () => {
    captured = captureUnhandled();
    const cleaned: string[] = [];
    const down = recordSignals<number, string>(undefined, undefined, {
      onPush: (value, talkback) => {
        if (value === 2) {
          talkback(TalkbackKind.Cancel);
        }
      },
    });
    burstThen<number, string>([1, 2, 3], Exit.fail('boom'))
      .pipe(
        operator<number, number>(ctx => {
          ctx.subscribe({ mode: 'lockstep', next: v => ctx.push(v) });
          return () => cleaned.push('cleanup');
        })
      )
      .run(makeRootEnv(), down.sink);
    down.pull();
    expect(cleaned).toEqual([]);
    down.pull();
    down.pull();
    expect(down.log).toEqual(['Start', 'Push:1', 'Push:2']);
    expect(cleaned).toEqual(['cleanup']);
    await captured.flush();
    expect(captured.errors).toEqual([]);
  });

  it('값을 낸 뒤 저자가 실패를 선언하면 상류는 그 자리에서 Cancel되고 값이 먼저 나간다', async () => {
    captured = captureUnhandled();
    let cancels = 0;
    const down = recordSignals<number, string>();
    naturals(() => {
      cancels += 1;
    })
      .pipe(
        operator<number, number, string>(ctx => {
          ctx.subscribe({
            mode: 'lockstep',
            next: v => {
              ctx.push(v);
              ctx.push(v + 1);
              ctx.terminate(Exit.fail('author'));
            },
          });
        })
      )
      .run(makeRootEnv(), down.sink);
    down.pull();
    expect(down.log).toEqual(['Start', 'Push:0']);
    expect(cancels).toBe(1);
    down.pull();
    expect(down.log).toEqual([
      'Start',
      'Push:0',
      'Push:1',
      'Terminate:Failure:author',
    ]);
    expect(cancels).toBe(1);
    await captured.flush();
    expect(captured.errors).toEqual([]);
  });

  it('값을 낸 뒤 저자 콜백이 던지면 값이 먼저 나가고 Failure(UnknownError)가 따른다', async () => {
    captured = captureUnhandled();
    const { values, exit } = collect(
      burstThen([1, 2, 3, 4], Exit.success).pipe(
        operator<number, number>(ctx => {
          ctx.subscribe({
            mode: 'lockstep',
            next: v => {
              if (v === 3) throw new Error('next boom');
              ctx.push(v);
            },
          });
        })
      )
    );
    expect(values).toEqual([1, 2]);
    expect(describeExit(exit)).toBe('Failure:UE(next boom)');
    await captured.flush();
    expect(captured.errors).toEqual([]);
  });

  it('실패를 선언한 콜백이 이어 던지면 선언이 이기고 값이 먼저 나가며 throw는 보고된다', async () => {
    captured = captureUnhandled();
    const { values, exit } = collect(
      Stream.of(1).pipe(
        operator<number, number, string>(ctx => {
          ctx.subscribe({
            mode: 'lockstep',
            next: v => {
              ctx.push(v);
              ctx.push(v + 1);
              ctx.terminate(Exit.fail('declared'));
              throw new Error('after declare');
            },
          });
        })
      )
    );
    expect(values).toEqual([1, 2]);
    expect(describeExit(exit)).toBe('Failure:declared');
    await captured.flush();
    expect(messagesOf(captured.errors)).toEqual(['after declare']);
  });

  it('실패가 실리면 보조를 그 자리에서 놓는다 — 창에서는 보조의 값이 저자 콜백에 닿지 않는다', async () => {
    captured = captureUnhandled();
    const notif = Subject.make<number>();
    const { hub, counter } = countedHub(notif);
    const seen: number[] = [];
    const down = recordSignals<number, string>();
    burstThen<number, string>([1], Exit.fail('boom'))
      .pipe(
        operator<number, number>(ctx => {
          ctx.observe(hub, { next: v => seen.push(v) });
          ctx.subscribe({
            mode: 'lockstep',
            next: v => {
              ctx.push(v);
              ctx.push(v * 10);
            },
          });
        })
      )
      .run(makeRootEnv(), down.sink);
    expect(counter.subscribers).toBe(1);
    down.pull();
    expect(down.log).toEqual(['Start', 'Push:1']);
    expect(counter.subscribers).toBe(0);
    notif.push(5);
    expect(seen).toEqual([]);
    down.pull();
    expect(down.log).toEqual([
      'Start',
      'Push:1',
      'Push:10',
      'Terminate:Failure:boom',
    ]);
    await captured.flush();
    expect(captured.errors).toEqual([]);
  });

  it('실패 창을 여는 자리의 상류 Cancel throw는 보고되고 값과 선언한 실패는 그대로 나간다', async () => {
    captured = captureUnhandled();
    const down = recordSignals<number, string>();
    naturals(() => {
      throw new Error('upstream boom');
    })
      .pipe(
        operator<number, number, string>(ctx => {
          ctx.subscribe({
            mode: 'lockstep',
            next: v => {
              ctx.push(v);
              ctx.push(v + 1);
              ctx.terminate(Exit.fail('author'));
            },
          });
        })
      )
      .run(makeRootEnv(), down.sink);
    expect(() => down.pull()).not.toThrow();
    expect(down.log).toEqual(['Start', 'Push:0']);
    down.pull();
    expect(down.log).toEqual([
      'Start',
      'Push:0',
      'Push:1',
      'Terminate:Failure:author',
    ]);
    await captured.flush();
    expect(messagesOf(captured.errors)).toEqual(['upstream boom']);
  });

  it('실패 창을 여는 자리의 보조 Cancel throw는 보고되고 값과 실패는 그대로 나간다', async () => {
    captured = captureUnhandled();
    const seen = { cancelled: [] as number[], released: [] as number[] };
    const down = recordSignals<number, string>();
    burstThen<number, string>([1], Exit.fail('boom'))
      .pipe(
        operator<number, number>(ctx => {
          ctx.observe(cancelThrowingMember(1, seen, 1), {});
          ctx.subscribe({
            mode: 'lockstep',
            next: v => {
              ctx.push(v);
              ctx.push(v * 10);
            },
          });
        })
      )
      .run(makeRootEnv(), down.sink);
    expect(() => down.pull()).not.toThrow();
    expect(seen.released).toEqual([1]);
    expect(down.log).toEqual(['Start', 'Push:1']);
    down.pull();
    expect(down.log).toEqual([
      'Start',
      'Push:1',
      'Push:10',
      'Terminate:Failure:boom',
    ]);
    await captured.flush();
    expect(messagesOf(captured.errors)).toEqual(['cancel boom']);
  });

  it.each([
    [
      '저자가 선언한 실패와 던지는 상류 Cancel',
      () =>
        naturals(() => {
          throw new Error('cancel boom');
        }).pipe(
          operator<number, number, string>(ctx => {
            ctx.subscribe({
              mode: 'lockstep',
              next: v => {
                ctx.push(v);
                ctx.push(v + 1);
                ctx.terminate(Exit.fail('author'));
              },
            });
          })
        ),
      [0, 1],
      'Failure:author',
    ],
    [
      '저자 콜백 throw와 던지는 상류 Cancel',
      () =>
        naturals(() => {
          throw new Error('cancel boom');
        }).pipe(
          operator<number, number>(ctx => {
            ctx.subscribe({
              mode: 'lockstep',
              next: v => {
                ctx.push(v);
                ctx.push(v + 1);
                throw new Error('next boom');
              },
            });
          })
        ),
      [0, 1],
      'Failure:UE(next boom)',
    ],
    [
      '상류 실패와 던지는 보조 Cancel',
      () =>
        burstThen<number, string>([1], Exit.fail('boom')).pipe(
          operator<number, number>(ctx => {
            ctx.observe(
              cancelThrowingMember(1, { cancelled: [], released: [] }, 1),
              {}
            );
            ctx.subscribe({
              mode: 'lockstep',
              next: v => {
                ctx.push(v);
                ctx.push(v * 10);
              },
            });
          })
        ),
      [1, 10],
      'Failure:boom',
    ],
  ] as const)(
    '실터미널에서도 버퍼가 남은 실패의 정리 throw는 값과 종료 원인을 갈아치우지 않는다 — %s',
    async (_name, make, values, exit) => {
      captured = captureUnhandled();
      const result = collect<number, unknown>(make());
      expect(result.values).toEqual(values);
      expect(describeExit(result.exit)).toBe(exit);
      await captured.flush();
      expect(messagesOf(captured.errors)).toEqual(['cancel boom']);
    }
  );

  it('Success 창을 여는 자리의 상류 Cancel throw는 Pull 호출부로 가고, 다음 Pull이 남은 값과 종료를 낸다', async () => {
    captured = captureUnhandled();
    const down = recordSignals<number>();
    naturals(() => {
      throw new Error('upstream boom');
    })
      .pipe(
        operator<number, number>(ctx => {
          ctx.subscribe({
            mode: 'lockstep',
            next: v => {
              ctx.push(v);
              ctx.push(v + 1);
              ctx.terminate();
            },
          });
        })
      )
      .run(makeRootEnv(), down.sink);
    expect(() => down.pull()).toThrow('upstream boom');
    expect(down.log).toEqual(['Start']);
    down.pull();
    expect(down.log).toEqual([
      'Start',
      'Push:0',
      'Push:1',
      'Terminate:Success',
    ]);
    await captured.flush();
    expect(captured.errors).toEqual([]);
  });

  it('실패 창에서 뒤따른 ctx.terminate·ctx.push·ctx.observe는 무동작이다 — 먼저 실린 종료가 나간다', async () => {
    captured = captureUnhandled();
    let runs = 0;
    const extra = Stream.make<number, never, never>((_env, sink) => {
      runs += 1;
      sink(start(noopTalkback));
    });
    const { values, exit } = collect(
      Stream.of(1).pipe(
        operator<number, number, string>(ctx => {
          ctx.subscribe({
            mode: 'lockstep',
            next: v => {
              ctx.push(v);
              ctx.push(v + 1);
              ctx.terminate(Exit.fail('first'));
              ctx.terminate(Exit.fail('second'));
              ctx.terminate(Exit.interrupt);
              ctx.push(99);
              ctx.observe(extra, {});
            },
          });
        })
      )
    );
    expect(values).toEqual([1, 2]);
    expect(describeExit(exit)).toBe('Failure:first');
    expect(runs).toBe(0);
    await captured.flush();
    expect(captured.errors).toEqual([]);
  });

  it.each(['하류 Cancel', 'scope 종료'] as const)(
    '저자 throw가 실린 실패 창이 %s로 닫히면 남은 값과 그 결함을 버리고 보고하지 않는다',
    async how => {
      captured = captureUnhandled();
      const env = makeRootEnv();
      const down = recordSignals<number>();
      burstThen([1, 2, 3], Exit.success)
        .pipe(
          operator<number, number>(ctx => {
            ctx.subscribe({
              mode: 'lockstep',
              next: v => {
                if (v === 3) throw new Error('author defect');
                ctx.push(v);
              },
            });
          })
        )
        .run(env, down.sink);
      down.pull();
      expect(down.log).toEqual(['Start', 'Push:1']);
      if (how === '하류 Cancel') {
        down.cancel();
      } else {
        env.scope.close(Exit.success);
      }
      down.pull();
      expect(down.log).toEqual(['Start', 'Push:1']);
      await captured.flush();
      expect(captured.errors).toEqual([]);
    }
  );

  it('지연-drain 창에서 실패로 승격되면 남은 값이 먼저 나가고 살아 있던 보조는 그 자리에서 놓인다', async () => {
    captured = captureUnhandled();
    const failing = Subject.make<void, string>();
    const other = Subject.make<number>();
    const { hub, counter } = countedHub(other);
    const down = recordSignals<number, string>();
    burstThen([1], Exit.success)
      .pipe(
        operator<number, number, string>(ctx => {
          ctx.observe(failing.asStream(), {});
          ctx.observe(hub, {});
          ctx.subscribe({
            mode: 'lockstep',
            next: v => {
              ctx.push(v);
              ctx.push(v * 10);
            },
          });
        })
      )
      .run(makeRootEnv(), down.sink);
    down.pull();
    expect(down.log).toEqual(['Start', 'Push:1']);
    expect(counter.subscribers).toBe(1);
    failing.terminate(Exit.fail('boom'));
    expect(down.log).toEqual(['Start', 'Push:1']);
    expect(counter.subscribers).toBe(0);
    down.pull();
    expect(down.log).toEqual([
      'Start',
      'Push:1',
      'Push:10',
      'Terminate:Failure:boom',
    ]);
    await captured.flush();
    expect(captured.errors).toEqual([]);
  });

  it.each(['lockstep', 'passthrough', 'eager'] as const)(
    '%s — setup에서 값을 낸 뒤 실패를 선언하면 Start 뒤 값이 먼저 나가고 상류는 구독하지 않는다',
    async mode => {
      captured = captureUnhandled();
      let subscribed = 0;
      const up = Stream.make<number, never, never>((_env, sink) => {
        subscribed += 1;
        sink(start(() => {}));
      });
      const { values, exit } = collect(
        up.pipe(
          operator<number, number, string>(ctx => {
            ctx.subscribe({ mode, next: v => ctx.push(v) });
            ctx.push(7);
            ctx.push(8);
            ctx.terminate(Exit.fail('setup-fail'));
          })
        )
      );
      expect(values).toEqual([7, 8]);
      expect(describeExit(exit)).toBe('Failure:setup-fail');
      expect(subscribed).toBe(0);
      await captured.flush();
      expect(captured.errors).toEqual([]);
    }
  );

  it('setup에서 Success를 선언한 뒤 실패로 승격해도 종료는 Start 뒤에, 값 뒤에 간다', async () => {
    captured = captureUnhandled();
    const down = recordSignals<number, string>();
    Stream.of(1)
      .pipe(
        operator<number, number, string>(ctx => {
          ctx.push(7);
          ctx.terminate();
          ctx.terminate(Exit.fail('late'));
        })
      )
      .run(makeRootEnv(), down.sink);
    expect(down.log).toEqual(['Start']);
    down.pull();
    expect(down.log).toEqual(['Start', 'Push:7', 'Terminate:Failure:late']);
    await captured.flush();
    expect(captured.errors).toEqual([]);
  });

  it('setup에서 값 없이 Success를 선언한 뒤 실패로 승격해도 종료는 Start 뒤에 간다', async () => {
    captured = captureUnhandled();
    const down = recordSignals<number, string>();
    Stream.of(1)
      .pipe(
        operator<number, number, string>(ctx => {
          ctx.terminate();
          ctx.terminate(Exit.fail('late'));
        })
      )
      .run(makeRootEnv(), down.sink);
    expect(down.log).toEqual(['Start', 'Terminate:Failure:late']);
    await captured.flush();
    expect(captured.errors).toEqual([]);
  });

  it('setup에서 값을 내고 실패를 선언한 뒤 던지면 선언은 지키고 적재한 값은 버리며 throw는 보고된다', async () => {
    captured = captureUnhandled();
    const { values, exit } = collect(
      Stream.of(1).pipe(
        operator<number, number, string>(ctx => {
          ctx.push(7);
          ctx.terminate(Exit.fail('declared'));
          throw new Error('setup boom');
        })
      )
    );
    expect(values).toEqual([]);
    expect(describeExit(exit)).toBe('Failure:declared');
    await captured.flush();
    expect(messagesOf(captured.errors)).toEqual(['setup boom']);
  });
});
