import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vite-plus/test';

import { makeRootEnv } from '@/core/env';
import { Exit } from '@/core/exit';
import { type Tracer, TracerRef } from '@/core/tracer';
import { Effect } from '@/effect';
import { Stream } from '@/stream';
import { noopTalkback, push, start, terminate } from '@/stream/sink-signal';
import { Subject } from '@/stream/subject';
import {
  type Sink,
  SinkSignalKind,
  type Talkback,
  TalkbackKind,
} from '@/stream/types';
import {
  cancelThrowingMember,
  captureUnhandled,
  collect,
  drive,
  fakeSpan,
  pullCounter,
  scriptedMember,
  throwingDrive,
} from '@/test-utils';

describe('flatMap 계열 (sync)', () => {
  it('Stream.flatMap(mergeMap)은 inner를 펼쳐 병합한다', () => {
    const { exit, values } = collect(
      Stream.of(1, 2, 3).flatMap((x: number) => Stream.of(x * 10, x * 10 + 1))
    );
    expect(values).toEqual([10, 11, 20, 21, 30, 31]);
    expect(Exit.isSuccess(exit)).toBe(true);
  });

  it('concatMap은 inner를 순차로 펼친다', () => {
    const { exit, values } = collect(
      Stream.of(1, 2).concatMap((x: number) => Stream.of(x * 10, x * 10 + 1))
    );
    expect(values).toEqual([10, 11, 20, 21]);
    expect(Exit.isSuccess(exit)).toBe(true);
  });

  it('switchMap은 sync inner를 펼친다(동기 inner는 다음 outer 전에 완료)', () => {
    const { exit, values } = collect(
      Stream.of(1, 2, 3).switchMap((x: number) => Stream.of(x * 10))
    );
    expect(values).toEqual([10, 20, 30]);
    expect(Exit.isSuccess(exit)).toBe(true);
  });

  it('inner 실패는 Failure로 전파한다', () => {
    const { exit } = collect(
      Stream.of(1, 2, 3).flatMap((x: number) =>
        x === 2 ? Stream.fail(`fail-${x}`) : Stream.of(x)
      )
    );
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      expect(exit.error).toBe('fail-2');
    } else {
      throw new Error('Failure 가 아님');
    }
  });

  // ⑤ eager-push라도 하류 cancel은 동기 전파 → 초과 생산 없음.
  it('take cancel이 동기 전파돼 상류 초과 생산이 없다(eager-push 안전)', () => {
    let emitted = 0;
    const outer = Stream.make<number, never, never>((_env, sink) => {
      let i = 0;
      let closed = false;
      const talkback: Talkback = signal => {
        if (closed) return;
        if (signal === TalkbackKind.Cancel) {
          closed = true;
          return;
        }
        if (i < 10) {
          emitted += 1;
          sink(push(++i));
        } else {
          closed = true;
          sink(terminate(Exit.success));
        }
      };
      sink(start(talkback));
    });

    const { values } = collect(
      outer.flatMap((x: number) => Stream.of(x * 10, x * 10 + 1)).take(3)
    );
    expect(values).toEqual([10, 11, 20]);
    // Stream.take(3)이 3번째 값(20)에서 동기 cancel → outer는 1,2만 emit(10까지 드레인 안 함).
    expect(emitted).toBe(2);
  });
});

/**
 * pull 규율 감사 — flatMap 계열은 eager-push(하류 값 단위 pull을 전파하지 않고, outer·inner를
 * 자기 페이스로 구동해 즉시 push)다. 내부 버퍼가 없고 모든 소스가 pull-gated이므로 overrun이 없으며,
 * 제동은 concurrency(동시 inner 수)와 cancel뿐이다. 아래는 그 불변식을 고정한다.
 */
describe('flatMap 계열 — pull 규율(eager-push) 감사 (async)', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  // ① mergeMap(concurrency=Infinity): 동시 inner를 완료 시각 순으로 인터리브.
  it('mergeMap은 동시 inner를 완료 시각 순으로 인터리브한다', () => {
    const values: number[] = [];
    Stream.of(1, 2)
      .flatMap((x: number) => Stream.sleep(x === 1 ? 100 : 50).map(() => x))
      .subscribe({ next: v => values.push(v) });
    // 두 inner가 동시에 무장(eager). 늦게 만든 x=2(50ms)가 x=1(100ms)보다 먼저 완료.
    vi.advanceTimersByTime(50);
    expect(values).toEqual([2]);
    vi.advanceTimersByTime(50);
    expect(values).toEqual([2, 1]);
  });

  // ② Stream.concatMap(concurrency=1): inner가 사는 동안 outer를 당기지 않는다(outer 무버퍼).
  it('concatMap은 inner 활성 중 outer를 당기지 않는다(outer 무버퍼)', () => {
    let outerPulls = 0;
    const outer = Stream.make<number, never, never>((_env, sink) => {
      let i = 0;
      let closed = false;
      const talkback: Talkback = signal => {
        if (closed) return;
        if (signal === TalkbackKind.Cancel) {
          closed = true;
          return;
        }
        outerPulls += 1;
        if (i < 3) {
          sink(push(++i));
        } else {
          closed = true;
          sink(terminate(Exit.success));
        }
      };
      sink(start(talkback));
    });

    const values: number[] = [];
    outer
      .concatMap((x: number) => Stream.sleep(100).map(() => x))
      .subscribe({ next: v => values.push(v) });
    // 부트스트랩: outer 1회만 pull → 1, inner 활성. 도는 동안 추가 pull 없음(큐 없음).
    expect(outerPulls).toBe(1);
    vi.advanceTimersByTime(100); // inner1 완료 → 다음 outer pull
    expect(values).toEqual([1]);
    expect(outerPulls).toBe(2);
    vi.advanceTimersByTime(100);
    expect(values).toEqual([1, 2]);
    expect(outerPulls).toBe(3);
  });

  it('concatMap은 inner 활성 중 온 핫 outer 값을 줄 세워 하나씩 펼친다', () => {
    const outer = Subject.make<number>();
    const log: string[] = [];
    const dispose = outer
      .concatMap(x => {
        log.push(`f${x}`);
        return Stream.sleep(100).map(() => x);
      })
      .subscribe(v => log.push(`v${v}`));
    [1, 2, 3].forEach(v => outer.push(v));
    expect(log).toEqual(['f1']);
    vi.advanceTimersByTime(100);
    expect(log).toEqual(['f1', 'v1', 'f2']);
    dispose(); // 줄 선 3은 버려진다
    vi.advanceTimersByTime(1000);
    expect(log).toEqual(['f1', 'v1', 'f2']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('줄 선 값 2만 개가 동기 inner로 풀려도 스택을 쌓지 않는다', () => {
    const outer = Subject.make<number>();
    const gate = Subject.make<number>();
    let count = 0;
    let done = false;
    outer
      .concatMap(x => (x === 0 ? gate : Stream.of(x)))
      .subscribe({
        next: () => (count += 1),
        terminate: exit => (done = Exit.isSuccess(exit)),
      });
    for (let i = 0; i <= 20_000; i++) outer.push(i);
    outer.terminate(Exit.success);
    expect([count, done]).toEqual([0, false]);
    gate.terminate(Exit.success);
    expect([count, done]).toEqual([20_000, true]);
  });

  it('끝난 inner의 run이 던져 멈춘 줄은 다음 하류 Pull이 잇는다', async () => {
    const captured = captureUnhandled();
    try {
      const outer = Subject.make<number>();
      const gate = Subject.make<number>();
      const boom = new Error('late run boom');
      const endThenThrow = Stream.make<number, never, never>((env, sink) => {
        Stream.of(1).run(env, sink);
        throw boom;
      });
      const d = drive<number, never>();
      outer
        .concatMap(x => [gate, endThenThrow, Stream.of(2)][x])
        .run(makeRootEnv(), d.sink);
      d.pull();
      [0, 1, 2].forEach(v => outer.push(v));
      gate.terminate(Exit.success);
      expect(d.values).toEqual([1]);
      d.pull();
      expect(d.values).toEqual([1, 2]);
      await captured.flush();
      expect(captured.errors).toEqual([boom]);
    } finally {
      captured.restore();
    }
  });

  // ③ switchMap: 새 outer 값에 직전 inner를 취소(누수 0).
  it('switchMap은 새 outer 값에 직전 inner를 취소한다(타이머 누수 0)', () => {
    const values: string[] = [];
    const dispose = Stream.interval(100)
      .take(2)
      .switchMap((x: number) =>
        Stream.interval(40).map((i: number) => `${x}:${i}`)
      )
      .subscribe({ next: v => values.push(v) });

    vi.advanceTimersByTime(140); // t100 outer→0, t140 innerA→'0:0'
    expect(values).toEqual(['0:0']);
    vi.advanceTimersByTime(40); // t180 innerA→'0:1'
    expect(values).toEqual(['0:0', '0:1']);
    vi.advanceTimersByTime(20); // t200 outer→1: 직전 innerA 취소, innerB 무장
    vi.advanceTimersByTime(40); // t240 innerB→'1:0' (취소된 innerA의 '0:2'는 없음)
    expect(values).toEqual(['0:0', '0:1', '1:0']);

    dispose();
    expect(vi.getTimerCount()).toBe(0); // 모든 inner/outer 타이머 정리(누수 0)
  });

  // ④ concurrency 상한 준수(동시 inner 수 제한).
  it('concurrency 상한을 지킨다(동시 inner 수 제한)', () => {
    const values: number[] = [];
    Stream.of(1, 2, 3, 4)
      .flatMap((x: number) => Stream.sleep(100).map(() => x), {
        concurrency: 2,
      })
      .subscribe({ next: v => values.push(v) });
    expect(vi.getTimerCount()).toBe(2); // 동시 inner 2개만 무장
    vi.advanceTimersByTime(100);
    expect(values).toEqual([1, 2]);
    expect(vi.getTimerCount()).toBe(2); // 다음 2개로 교체
    vi.advanceTimersByTime(100);
    expect(values).toEqual([1, 2, 3, 4]);
    expect(vi.getTimerCount()).toBe(0);
  });
});

/** addFinalizer만 등록하고 스스로는 끝나지 않는 inner — 살아있는 채로 outer 진행을 기다린다. */
const liveInnerWithFinalizer = (onRelease: (exit: unknown) => void) =>
  Stream.make<number, never, never>((env, sink) => {
    env.scope.addFinalizer(e => onRelease(e));
    let closed = false;
    // Pull은 무시한다 — 즉시 emit도 complete도 하지 않는다.
    const talkback: Talkback = signal => {
      if (closed) return;
      if (signal === TalkbackKind.Cancel) {
        closed = true;
      }
    };
    sink(start(talkback));
  });

describe('flatMap 계열 — inner scope 경계(addFinalizer)', () => {
  // 13a. inner finalizer가 inner 종료 시 해제된다.
  it('13a inner finalizer는 inner가 끝날 때 Success로 해제된다', () => {
    const released: Array<{ x: number; exit: unknown }> = [];
    const order: string[] = [];
    // finalizer를 받은 env.scope에 바로 단다 — Stream.gen은 본문 scope를 스스로 닫아 flatMap의 해제를 가린다.
    const { values, exit } = collect(
      Stream.of(1, 2).flatMap((x: number) => {
        order.push(`open ${x}`);
        return scriptedMember([x], {
          exhaust: 'complete',
          onRelease: e => {
            released.push({ x, exit: e });
            order.push(`release ${x}`);
          },
        });
      })
    );
    expect(values).toEqual([1, 2]);
    expect(Exit.isSuccess(exit)).toBe(true);
    // 전체가 끝날 때 몰아서 풀면 둘째 inner가 첫째의 해제보다 먼저 선다.
    expect(order).toEqual(['open 1', 'release 1', 'open 2', 'release 2']);
    expect(released.map(r => r.x)).toEqual([1, 2]);
    expect(
      released.every(r => Exit.isSuccess(r.exit as Exit<unknown, unknown>))
    ).toBe(true);
  });

  // 13b. 재귀-materialize cascade — 3 concurrent inners on cancel.
  it('13b mergeMap 동시 inner 3개: 취소 시 각 finalizer가 Interrupt로 정확히 1회', () => {
    vi.useFakeTimers();
    try {
      const released: Array<{ x: number; exit: unknown }> = [];
      // inner: finalizer 등록 + 타이머로 늦게 emit(취소 전엔 안 끝남) → 모두 동시 활성.
      const slowInner = (x: number) =>
        Stream.make<number, never, never>((env, sink) => {
          env.scope.addFinalizer(e => released.push({ x, exit: e }));
          let timer: ReturnType<typeof setTimeout> | undefined;
          let closed = false;
          const talkback: Talkback = signal => {
            if (closed) return;
            if (signal === TalkbackKind.Cancel) {
              closed = true;
              if (timer !== undefined) {
                clearTimeout(timer);
              }
              return;
            }
            if (timer === undefined) {
              timer = setTimeout(() => {
                if (!closed) {
                  sink(push(x));
                }
              }, 1000);
            }
          };
          sink(start(talkback));
        });

      const dispose = Stream.of(1, 2, 3)
        .flatMap((x: number) => slowInner(x))
        .subscribe({ next: () => {} });
      // 3개 inner 모두 동시 활성(타이머 3개). finalizer 등록으로 각 inner scope 실체화됨.
      expect(vi.getTimerCount()).toBe(3);
      expect(released).toEqual([]); // 아직 아무도 안 끝남

      dispose(); // 하류 취소 → 모든 inner scope close(Interrupt) cascade
      expect(released.map(r => r.x).sort()).toEqual([1, 2, 3]);
      expect(
        released.every(r => Exit.isInterrupt(r.exit as Exit<unknown, unknown>))
      ).toBe(true);
      expect(vi.getTimerCount()).toBe(0); // 타이머 누수 0
    } finally {
      vi.useRealTimers();
    }
  });

  // 13c. switchMap: 갈아치워진 inner의 finalizer가 switch 시 해제된다.
  it('13c switchMap: 직전 inner의 finalizer가 새 outer 값에 Interrupt로 해제된다', () => {
    vi.useFakeTimers();
    try {
      const released: Array<{ x: number; exit: unknown }> = [];

      // outer가 100ms 간격으로 0,1을 낸다 → switchMap이 직전 inner를 취소.
      Stream.interval(100)
        .take(2)
        .switchMap((x: number) =>
          liveInnerWithFinalizer(e => released.push({ x, exit: e }))
        )
        .subscribe({ next: () => {} });
      vi.advanceTimersByTime(100); // outer→0, innerA 무장(finalizer 등록)
      expect(released).toEqual([]);
      vi.advanceTimersByTime(100); // outer→1: 직전 innerA 취소 → finalizer(Interrupt)
      expect(released.map(r => r.x)).toEqual([0]);
      expect(Exit.isInterrupt(released[0].exit as Exit<unknown, unknown>)).toBe(
        true
      );
    } finally {
      vi.useRealTimers();
    }
  });

  // 13d. Stream.concatMap(concurrency=1): 활성 스테이지의 finalizer가 하류 취소 시 Interrupt로 해제된다.
  it('13d concatMap: 활성 스테이지의 finalizer가 하류 dispose 시 Interrupt로 해제된다', () => {
    const released: Array<{ x: number; exit: unknown }> = [];

    // concurrency=1: 첫 스테이지(1)만 활성·실체화, 둘째(2)는 outer 무버퍼라 미구독.
    const dispose = Stream.of(1, 2)
      .concatMap((x: number) =>
        liveInnerWithFinalizer(e => released.push({ x, exit: e }))
      )
      .subscribe({ next: () => {} });
    expect(released).toEqual([]); // 아직 아무도 안 끝남
    dispose(); // 하류 취소 → 활성 스테이지 scope close(Interrupt) cascade
    expect(released.map(r => r.x)).toEqual([1]); // 활성 스테이지만 해제(2는 미실체화)
    expect(Exit.isInterrupt(released[0].exit as Exit<unknown, unknown>)).toBe(
      true
    );
  });
});

describe('flatMap 계열 — 취소 정리 경계(Cancel throw)', () => {
  /**
   * raw sink로 직접 구동한다 — root scope를 아무도 안 닫으므로 inner 해제의 출처가 flatMap뿐이다
   * (터미널을 끼우면 root cascade가 누수를 가린다).
   */
  const pullOnceAndCancel = (stream: Stream<number, never, never>) => {
    let talkback: Talkback = noopTalkback;
    const sink: Sink<number, never> = signal => {
      if (signal.tag !== SinkSignalKind.Start) return;
      talkback = signal.talkback;
      talkback(TalkbackKind.Pull);
    };
    stream.run(makeRootEnv(), sink);
    return () => talkback(TalkbackKind.Cancel);
  };

  it('13e 첫 inner의 Cancel이 던져도 형제 전원이 취소되고 전원 해제된다', async () => {
    const captured = captureUnhandled();
    try {
      const seen = { cancelled: [] as number[], released: [] as number[] };
      const cancel = pullOnceAndCancel(
        Stream.of(1, 2, 3).flatMap((x: number) =>
          cancelThrowingMember(x, seen, 1)
        )
      );

      // 하류 Cancel 분기는 뒤에 보낼 신호가 없다 — 정리 throw는 훅으로 보고된다.
      expect(() => cancel()).not.toThrow();
      expect(seen.cancelled).toEqual([1, 2, 3]); // 던진 형제 뒤도 전원 취소
      expect(seen.released).toEqual([1, 2, 3]); // 무가드 루프면 [1]에서 끊긴다
      await captured.flush();
      expect(captured.errors).toEqual([new Error('cancel boom')]);
    } finally {
      captured.restore();
    }
  });

  it('13f 마지막 inner가 던져도 자기 자신까지 전원 해제된다', async () => {
    const captured = captureUnhandled();
    try {
      const seen = { cancelled: [] as number[], released: [] as number[] };
      const cancel = pullOnceAndCancel(
        Stream.of(1, 2, 3).flatMap((x: number) =>
          cancelThrowingMember(x, seen, 3)
        )
      );

      expect(() => cancel()).not.toThrow();
      expect(seen.cancelled).toEqual([1, 2, 3]);
      expect(seen.released).toEqual([1, 2, 3]); // 던진 자신은 finally가 해제한다
      await captured.flush();
      expect(captured.errors).toEqual([new Error('cancel boom')]);
    } finally {
      captured.restore();
    }
  });

  it('둘 이상의 inner가 Cancel에서 던지면 각 throw가 한 번씩 보고된다', async () => {
    const captured = captureUnhandled();
    try {
      const seen = { cancelled: [] as number[], released: [] as number[] };
      const twoThrowers = (x: number) =>
        Stream.make<number, never, never>((env, sink) => {
          env.scope.addFinalizer(() => seen.released.push(x));
          sink(
            start((signal: TalkbackKind) => {
              if (signal !== TalkbackKind.Cancel) return;
              seen.cancelled.push(x);
              if (x !== 2) throw new Error(`cancel boom ${x}`);
            })
          );
        });
      const cancel = pullOnceAndCancel(Stream.of(1, 2, 3).flatMap(twoThrowers));

      expect(() => cancel()).not.toThrow();
      expect(seen.released).toEqual([1, 2, 3]);
      await captured.flush();
      // 둘째 throw는 루프 안에서, 첫 throw는 하류 Cancel 분기에서 보고되므로 큐 순서는 3 다음 1이다.
      expect(captured.errors).toEqual([
        new Error('cancel boom 3'),
        new Error('cancel boom 1'),
      ]);
    } finally {
      captured.restore();
    }
  });

  it('13g inner 실패 종료에서도 형제 Cancel throw가 종료 배달을 못 막는다', async () => {
    const captured = captureUnhandled();
    try {
      const seen = { cancelled: [] as number[], released: [] as number[] };
      const exits: Array<Exit<unknown, unknown>> = [];
      const failingInner = Stream.make<number, string, never>((_env, sink) => {
        sink(start(() => {}));
        sink(terminate(Exit.fail('fail-3')));
      });
      const innerOf = (x: number): Stream<number, string, never> =>
        x === 3 ? failingInner : cancelThrowingMember(x, seen, 1);

      const dispose = Stream.of(1, 2, 3)
        .flatMap(innerOf)
        .subscribe({ terminate: exit => exits.push(exit) });

      // terminate 경로는 R1 — 정리가 던져도 하류 종료 배달은 이어 간다.
      expect(exits).toHaveLength(1);
      expect(Exit.isFailure(exits[0]) && exits[0].error).toBe('fail-3');
      expect(seen.released).toEqual([1, 2]);
      dispose();
      await captured.flush();
      // 되던진 정리 throw는 이미 정산한 터미널의 run 프레임에 닿는다 — 전할 곳이 없어 보고된다.
      expect(captured.errors).toEqual([new Error('cancel boom')]);
    } finally {
      captured.restore();
    }
  });

  it('inner 실패 종료 중 outer Cancel과 종료 배달이 함께 던지면 배달 쪽은 되던지고 Cancel 쪽은 보고된다', async () => {
    const captured = captureUnhandled();
    try {
      let downstream: Talkback = noopTalkback;
      const exits: Array<Exit<void, unknown>> = [];
      const sink: Sink<number, string> = signal => {
        if (signal.tag === SinkSignalKind.Start) {
          downstream = signal.talkback;
          return;
        }
        if (signal.tag === SinkSignalKind.Terminate) {
          exits.push(signal.exit);
          throw new Error('delivery boom');
        }
      };
      const outer = Stream.make<number, never, never>((_env, outerSink) => {
        let sent = false;
        outerSink(
          start((signal: TalkbackKind) => {
            if (signal === TalkbackKind.Cancel) {
              throw new Error('outer cancel boom');
            }
            if (!sent) {
              sent = true;
              outerSink(push(1));
            }
          })
        );
      });
      outer
        .flatMap(() =>
          Stream.make<number, string, never>((_env, innerSink) => {
            innerSink(start(() => {}));
            innerSink(terminate(Exit.fail('inner-E')));
          })
        )
        .run(makeRootEnv(), sink);

      // finally였다면 배달 throw가 outer Cancel throw를 덮어 흔적이 남지 않는다.
      expect(() => downstream(TalkbackKind.Pull)).toThrow('delivery boom');
      expect(exits).toHaveLength(1);
      expect(Exit.isFailure(exits[0]) && exits[0].error).toBe('inner-E');
      await captured.flush();
      expect(captured.errors).toEqual([new Error('outer cancel boom')]);
    } finally {
      captured.restore();
    }
  });

  it('13h outer talkback의 Cancel이 던져도 inner 전원이 취소되고 전원 해제된다', async () => {
    const seen = { cancelled: [] as number[], released: [] as number[] };
    // outer만 갈아 끼운다 — 값 셋을 낸 뒤 잠자코 살고 Cancel에서 던진다.
    const throwingOuter = Stream.make<number, never, never>((_env, sink) => {
      let next = 1;
      sink(
        start((signal: TalkbackKind) => {
          if (signal === TalkbackKind.Cancel) {
            throw new Error('outer cancel boom');
          }
          if (next <= 3) {
            sink(push(next++));
          }
        })
      );
    });
    const captured = captureUnhandled();
    try {
      const cancel = pullOnceAndCancel(
        throwingOuter.flatMap((x: number) => cancelThrowingMember(x, seen, 0)) // inner는 안 던진다
      );

      // 하류 Cancel 분기는 뒤에 보낼 신호가 없다 — 정리 throw는 훅으로 보고된다.
      expect(() => cancel()).not.toThrow();
      expect(seen.cancelled).toEqual([1, 2, 3]);
      expect(seen.released).toEqual([1, 2, 3]); // 나열이면 outer throw에 inner 정리가 통째로 스킵된다
      await captured.flush();
      expect(captured.errors).toEqual([new Error('outer cancel boom')]);
    } finally {
      captured.restore();
    }
  });

  it('13h outer와 inner가 Cancel에서 둘 다 던지면 두 throw가 각 한 번씩 보고된다', async () => {
    const seen = { cancelled: [] as number[], released: [] as number[] };
    const throwingOuter = Stream.make<number, never, never>((_env, sink) => {
      let next = 1;
      sink(
        start((signal: TalkbackKind) => {
          if (signal === TalkbackKind.Cancel) {
            throw new Error('outer cancel boom');
          }
          if (next <= 3) {
            sink(push(next++));
          }
        })
      );
    });
    const captured = captureUnhandled();
    try {
      const cancel = pullOnceAndCancel(
        throwingOuter.flatMap((x: number) => cancelThrowingMember(x, seen, 2))
      );

      expect(() => cancel()).not.toThrow();
      expect(seen.cancelled).toEqual([1, 2, 3]);
      expect(seen.released).toEqual([1, 2, 3]);
      await captured.flush();
      // inner 쪽 둘째 throw는 정리 자리에서, 먼저 난 outer 쪽은 하류 Cancel 분기에서 보고된다.
      expect(captured.errors).toEqual([
        new Error('cancel boom'),
        new Error('outer cancel boom'),
      ]);
    } finally {
      captured.restore();
    }
  });
});

describe('flatMap 계열 — withSpan ⊂ inner seam', () => {
  /** span-end만 관측하는 tracer — 종료 이름·Exit를 훅으로 흘린다. */
  const makeSpanEndTracer = (
    onEnd: (name: string, exit: Exit<unknown, unknown> | undefined) => void
  ): Tracer => {
    let n = 0;
    return {
      startSpan(name) {
        return {
          ...fakeSpan(name, undefined, ++n),
          end(exit) {
            onEnd(name, exit);
          },
        };
      },
    };
  };

  it('withSpan(inner) 정상 완료: 자식 finalizer가 span-end보다 먼저, span은 Success로 1회', () => {
    const order: string[] = [];
    const recordingTracer = makeSpanEndTracer((name, exit) =>
      order.push(`span-end-${name}:${exit?._tag}`)
    );
    const program = Stream.of(1).flatMap((x: number) =>
      Stream.gen(function* () {
        yield* Effect.addFinalizer(() => order.push(`child-fin-${x}`));
        yield* Stream.emit(x);
      }).withSpan('inner')
    );
    program.pipe(TracerRef.provide(recordingTracer)).subscribe({
      next: () => {},
    });
    expect(order).toEqual(['child-fin-1', 'span-end-inner:Success']);
  });

  // 13c-seam (Interrupt): take로 inner 취소 시 span-end가 Interrupt로 정확히 1회.
  it('withSpan(inner): 취소(take) 시 child finalizer(Interrupt) → span-end(Interrupt)', () => {
    const order: string[] = [];
    const seen: { childExit?: unknown; spanExit?: unknown } = {};
    const recordingTracer = makeSpanEndTracer((name, exit) => {
      order.push(`span-end-${name}`);
      seen.spanExit = exit;
    });
    // outer가 무한 emit하는 inner를 만들고 Stream.take(0)로 즉시 끊는 대신, inner가 살아있게 두고
    // 하류 Stream.take(1)로 첫 값 후 전체를 끊어 inner를 Interrupt 시킨다.
    const program = Stream.of(1)
      .flatMap(() =>
        Stream.gen(function* () {
          yield* Effect.addFinalizer(e => {
            order.push('child-fin');
            seen.childExit = e;
          });
          let i = 0;
          while (true) yield* Stream.emit(i++);
        }).withSpan('inner')
      )
      .take(1);
    program.pipe(TracerRef.provide(recordingTracer)).subscribe({
      next: () => {},
    });
    expect(order).toEqual(['child-fin', 'span-end-inner']);
    expect(Exit.isInterrupt(seen.childExit as Exit<unknown, unknown>)).toBe(
      true
    );
    expect(Exit.isInterrupt(seen.spanExit as Exit<unknown, unknown>)).toBe(
      true
    );
  });
});

describe('flatMap 계열 — outer Pull 관통 throw(in-flight 마커)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** 값 하나를 즉시 내고 완료만 타이머로 미루는 inner — 완료 시점에 outer 재-pull이 걸린다. */
  const timedInner = (value: number, ms: number) =>
    Stream.make<number, never, never>((_env, sink) => {
      let pushed = false;
      sink(
        start((signal: TalkbackKind) => {
          if (signal === TalkbackKind.Cancel) return;
          if (!pushed) {
            pushed = true;
            sink(push(value));
            return;
          }
          setTimeout(() => sink(terminate(Exit.success)), ms);
        })
      );
    });

  /** 지정 회차 Pull에서 값을 안 내고 던지는 outer(관통 throw 모사) — 그 회차의 수요는 유실된다. */
  const poisonedOuter = (values: number[], poisonAt: number) =>
    Stream.make<number, never, never>((_env, sink) => {
      let pulls = 0;
      let index = 0;
      sink(
        start((signal: TalkbackKind) => {
          if (signal === TalkbackKind.Cancel) return;
          pulls += 1;
          if (pulls === poisonAt) throw new Error('관통');
          if (index < values.length) {
            sink(push(values[index++]));
            return;
          }
          sink(terminate(Exit.success));
        })
      );
    });

  it('outer Pull이 관통 throw로 유실돼도 다음 재-pull이 outer를 다시 당긴다', () => {
    const d = drive<number, never>();
    poisonedOuter([1, 2, 3, 4], 3)
      .flatMap((x: number) => timedInner(x * 10, x * 10), { concurrency: 2 })
      .run(makeRootEnv(), d.sink);

    d.pull(); // Pull#1·#2 → inner 둘이 자리를 채운다(concurrency 2)
    expect(d.values).toEqual([10, 20]);

    // 첫 inner 완료가 부른 재-pull(#3)이 관통 throw — 정책대로 되던진다.
    expect(() => vi.advanceTimersByTime(10)).toThrow('관통');

    // 마커가 굳으면 여기서 outer가 영영 안 당겨진다(실패도 종료도 없는 정지).
    vi.runAllTimers();
    expect(d.values).toEqual([10, 20, 30, 40]);
    expect(d.exits.map(Exit.isSuccess)).toEqual([true]);
  });
});

describe('flatMap 계열 — 실패 당사자의 scope exit', () => {
  it('inner 실패는 당사자 scope를 Failure로, 형제 scope를 Interrupt로 닫는다', () => {
    const seenAlive: Array<Exit<unknown, unknown>> = [];
    const seenFailing: Array<Exit<unknown, unknown>> = [];
    // finalizer를 자기 scope에 걸고 곧장 Failure로 끝나는 inner.
    const failingInner = Stream.make<number, string, never>((env, sink) => {
      env.scope.addFinalizer(e => seenFailing.push(e));
      sink(start(() => {}));
      sink(terminate(Exit.fail('boom')));
    });
    const innerOf = (x: number): Stream<number, string, never> =>
      x === 2
        ? failingInner
        : liveInnerWithFinalizer(e =>
            seenAlive.push(e as Exit<unknown, unknown>)
          );

    const { exit } = collect(Stream.of(1, 2).flatMap(innerOf));

    expect(Exit.isFailure(exit) && exit.error).toBe('boom');
    // 실패 당사자는 자기 Failure를 본다 — Interrupt면 withSpan이 실패를 OK로 기록한다.
    expect(seenFailing).toHaveLength(1);
    expect(Exit.isFailure(seenFailing[0]) && seenFailing[0].error).toBe('boom');
    // 형제만 Interrupt다.
    expect(seenAlive).toHaveLength(1);
    expect(Exit.isInterrupt(seenAlive[0])).toBe(true);
  });
});

describe('flatMap 계열 — 투영 f의 throw', () => {
  it('비동기 outer에서 f가 던져도 호스트로 새지 않고 Failure(UnknownError)로 끝난다', () => {
    const subj = Subject.make<number, never>();
    const values: number[] = [];
    const exits: Array<Exit<void, unknown>> = [];
    const dispose = subj
      .asStream()
      .flatMap((x: number) => {
        if (x === 1) throw new Error('f boom');
        return Stream.of(x);
      })
      .subscribe({
        next: v => values.push(v),
        terminate: e => exits.push(e),
      });

    subj.push(0);
    expect(values).toEqual([0]);

    // Subject fan-out은 sink의 throw를 되던진다 — 접지 않으면 여기서 호스트로 샌다.
    expect(() => subj.push(1)).not.toThrow();
    expect(exits).toHaveLength(1);
    expect(
      Exit.isFailure(exits[0]) && Exit.isUnknownError(exits[0].error)
    ).toBe(true);

    // 상류를 Cancel로 끊었으므로 이후 값은 배달되지 않는다.
    subj.push(2);
    expect(values).toEqual([0]);
    dispose();
  });
});

describe('flatMap 계열 — 관통 throw 뒤 자가구동 재개', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const modes: Array<
    [string, (s: Stream<number, never, never>) => Stream<number, never, never>]
  > = [
    ['flatMap', s => s.flatMap((x: number) => Stream.of(x))],
    ['concatMap', s => s.concatMap((x: number) => Stream.of(x))],
    ['switchMap', s => s.switchMap((x: number) => Stream.of(x))],
  ];

  it.each(modes)(
    '%s: outer의 Pull이 던져도 다음 하류 Pull이 outer를 다시 당긴다',
    (_name, wrap) => {
      const outer = pullCounter(3, { failFirstPull: true });
      const d = throwingDrive<number, never>(0);
      wrap(outer.stream).run(makeRootEnv(), d.sink);

      d.pull();
      expect(d.thrown).toEqual(['pull boom']);
      d.pull();
      expect(d.values).toEqual([0, 1, 2]);
      expect(d.exits.map(e => e._tag)).toEqual(['Success']);
      expect(outer.pulls()).toBe(5);
      expect(d.thrown).toEqual(['pull boom']);
    }
  );

  it.each(modes)(
    '%s: 동기 배달이 던져도 다음 하류 Pull이 남은 값을 잇는다',
    (_name, wrap) => {
      const outer = pullCounter(3);
      const d = throwingDrive<number, never>(2);
      wrap(outer.stream).run(makeRootEnv(), d.sink);

      d.pull();
      expect(d.thrown).toEqual(['sink boom']);
      expect(d.values).toEqual([0, 1]);
      d.pull();
      expect(d.values).toEqual([0, 1, 2]);
      expect(d.exits.map(e => e._tag)).toEqual(['Success']);
      expect(outer.pulls()).toBe(4);
      expect(d.thrown).toEqual(['sink boom']);
    }
  );

  it('inner의 첫 Pull이 던져도 다음 하류 Pull이 그 inner를 다시 당긴다', () => {
    const inner = pullCounter(2, { failFirstPull: true });
    const d = throwingDrive<number, never>(0);
    Stream.of(1)
      .flatMap(() => inner.stream)
      .run(makeRootEnv(), d.sink);

    d.pull();
    expect(d.thrown).toEqual(['pull boom']);
    d.pull();
    expect(d.values).toEqual([0, 1]);
    expect(d.exits.map(e => e._tag)).toEqual(['Success']);
    expect(inner.pulls()).toBe(4);
    expect(d.thrown).toEqual(['pull boom']);
  });

  it('재개는 표식이 선 inner만 당긴다 — 응답을 기다리는 형제 inner는 다시 당기지 않는다', () => {
    const waiting = pullCounter(1, { delay: 10 });
    const flaky = pullCounter(1, { failFirstPull: true });
    const d = throwingDrive<number, never>(0);
    Stream.of(1, 2)
      .flatMap((x: number) => (x === 1 ? waiting.stream : flaky.stream))
      .run(makeRootEnv(), d.sink);

    d.pull();
    expect(d.thrown).toEqual(['pull boom']);
    d.pull();
    d.pull();
    expect(waiting.pulls()).toBe(1);
    vi.runAllTimers();
    expect(d.values).toEqual([0, 0]);
    expect(d.exits.map(e => e._tag)).toEqual(['Success']);
    expect(d.thrown).toEqual(['pull boom']);
  });

  it('재개 표식이 없으면 하류 Pull은 outer를 앞당겨 당기지 않는다 — 동기 outer의 순서가 그대로다', () => {
    // 트램펄린 없는 동기 outer — 하류 Pull마다 outer를 당기면 둘째 outer 값이 첫 inner 사이에 끼어든다.
    const outer = pullCounter(2);
    const { values } = collect(
      outer.stream.flatMap((x: number) => Stream.of(x * 10, x * 10 + 1))
    );
    expect(values).toEqual([0, 1, 10, 11]);
  });

  it('비동기 inner의 배달이 던져도 다음 하류 Pull이 그 inner를 다시 당긴다', () => {
    const inner = pullCounter(2, { delay: 10 });
    const d = throwingDrive<number, never>(1);
    Stream.of(1)
      .flatMap(() => inner.stream)
      .run(makeRootEnv(), d.sink);

    d.pull();
    // 손수 짠 타이머라 이음매가 없다 — throw는 타이머를 빠져나가고 구독은 살아 있다.
    expect(() => vi.advanceTimersByTime(10)).toThrow('sink boom');
    expect(vi.getTimerCount()).toBe(0);
    d.pull();
    vi.runAllTimers();
    expect(d.values).toEqual([0, 1]);
    expect(d.exits.map(e => e._tag)).toEqual(['Success']);
    expect(d.thrown).toEqual([]);
  });

  // flatMap·switchMap은 끝나지 않는 inner로 outer 재-Pull을 inner 완료에 기대지 못하게 한다.
  const asyncOuterModes: Array<
    [string, (s: Stream<number, never, never>) => Stream<number, never, never>]
  > = [
    [
      'flatMap',
      s =>
        s.flatMap((x: number) => scriptedMember([x * 10], { exhaust: 'hang' })),
    ],
    ['concatMap', s => s.concatMap((x: number) => Stream.of(x * 10))],
    [
      'switchMap',
      s =>
        s.switchMap((x: number) =>
          scriptedMember([x * 10], { exhaust: 'hang' })
        ),
    ],
  ];

  it.each(asyncOuterModes)(
    '%s: 비동기 outer의 배달 프레임에서 관통 throw가 나도 다음 하류 Pull이 outer를 다시 당긴다',
    (_name, wrap) => {
      const baseline = pullCounter(3, { delay: 10 });
      const calm = throwingDrive<number, never>(0);
      wrap(baseline.stream).run(makeRootEnv(), calm.sink);
      calm.pull();
      vi.runAllTimers();
      expect(calm.values).toEqual([0, 10, 20]);
      expect(baseline.pulls()).toBe(4);

      const outer = pullCounter(3, { delay: 10 });
      const d = throwingDrive<number, never>(1);
      wrap(outer.stream).run(makeRootEnv(), d.sink);
      d.pull();
      // outer Push가 타이머에서 왔다 — 건너뛴 outer 재-Pull을 되올릴 pullOuter 프레임이 스택에 없다.
      expect(() => vi.advanceTimersByTime(10)).toThrow('sink boom');
      expect(d.values).toEqual([0]);
      d.pull();
      vi.runAllTimers();
      expect(d.values).toEqual(calm.values);
      expect(outer.pulls()).toBe(baseline.pulls());
      expect(calm.thrown).toEqual([]);
      expect(d.thrown).toEqual([]);
    }
  );

  it('재개로 다시 당긴 inner는 이후 하류 Pull에 또 당겨지지 않는다', () => {
    const inner = pullCounter(2, { failFirstPull: true, delay: 10 });
    const d = throwingDrive<number, never>(0);
    Stream.of(1)
      .flatMap(() => inner.stream)
      .run(makeRootEnv(), d.sink);

    d.pull();
    expect(d.thrown).toEqual(['pull boom']);
    d.pull(); // 표식이 선 inner를 다시 당긴다 — 응답은 타이머가 준다
    d.pull();
    d.pull();
    // 표식을 지우지 않으면 응답을 기다리는 inner에 하류 Pull마다 Pull이 겹친다.
    expect(inner.pulls()).toBe(2);
    expect(vi.getTimerCount()).toBe(1);
    vi.runAllTimers();
    expect(d.values).toEqual([0, 1]);
    expect(d.exits.map(e => e._tag)).toEqual(['Success']);
    expect(d.thrown).toEqual(['pull boom']);
  });

  it('배달로 다시 당겨진 inner는 표식이 지워져 다음 하류 Pull에 또 당겨지지 않는다', () => {
    let pulls = 0;
    // Pull마다 응답을 타이머에 건 뒤 첫 Pull에서만 던진다 — 표식이 선 inner를 배달 프레임의 재-Pull이 먼저 당긴다.
    const inner = Stream.make<number, never, never>((_env, sink) => {
      let next = 0;
      let closed = false;
      const answer = () => {
        if (closed) return;
        if (next < 3) {
          sink(push(next++));
          return;
        }
        closed = true;
        sink(terminate(Exit.success));
      };
      sink(
        start((signal: TalkbackKind) => {
          if (closed) return;
          if (signal === TalkbackKind.Cancel) {
            closed = true;
            return;
          }
          pulls += 1;
          setTimeout(answer, 10);
          if (pulls === 1) throw new Error('pull boom');
        })
      );
    });
    const d = throwingDrive<number, never>(0);
    Stream.of(1)
      .flatMap(() => inner)
      .run(makeRootEnv(), d.sink);

    d.pull();
    expect(d.thrown).toEqual(['pull boom']);
    vi.advanceTimersByTime(10);
    d.pull();
    expect(pulls).toBe(2);
    expect(vi.getTimerCount()).toBe(1);
    vi.runAllTimers();
    expect(d.values).toEqual([0, 1, 2]);
    expect(d.exits.map(e => e._tag)).toEqual(['Success']);
    expect(d.thrown).toEqual(['pull boom']);
  });

  it('응답을 기다리는 outer Pull이 있으면 요청을 되올리지 않는다 — 다음 inner 배달 중에 outer를 앞당겨 당기지 않는다', () => {
    const outer = pullCounter(3, { delay: 10 });
    const seen: Array<[number, number]> = [];
    let talkback: Talkback = noopTalkback;
    const sink: Sink<number, never> = signal => {
      if (signal.tag === SinkSignalKind.Start) {
        talkback = signal.talkback;
        return;
      }
      if (signal.tag === SinkSignalKind.Push) {
        seen.push([signal.value, outer.pulls()]);
        talkback(TalkbackKind.Pull); // subscribe처럼 값마다 다시 당긴다
      }
    };
    const cancelThrower = Stream.make<number, never, never>((_env, s) => {
      s(
        start((signal: TalkbackKind) => {
          if (signal === TalkbackKind.Cancel) {
            throw new Error('cancel boom');
          }
        })
      );
    });
    outer.stream
      .switchMap((x: number) =>
        x === 0 ? cancelThrower : Stream.of(x * 10, x * 10 + 1)
      )
      .run(makeRootEnv(), sink);

    talkback(TalkbackKind.Pull);
    vi.advanceTimersByTime(10);
    // 갈아치움의 Cancel이 던질 때 outer의 다음 Pull은 이미 응답을 기다린다 — 끊긴 사슬이 없다.
    expect(() => vi.advanceTimersByTime(10)).toThrow('cancel boom');
    vi.runAllTimers();
    expect(seen).toEqual([
      [10, 2],
      [11, 2],
      [20, 3],
      [21, 3],
    ]);
  });

  it('재개 전에 취소된 inner는 재개가 다시 당기지 않는다', () => {
    const log: string[] = [];
    let emit: (value: number) => void = () => {};
    const outer = Stream.make<number, never, never>((_env, sink) => {
      sink(start(() => {}));
      emit = value => sink(push(value));
    });
    const first = Stream.make<number, never, never>((_env, sink) => {
      let pulls = 0;
      let cancelled = false;
      sink(
        start((signal: TalkbackKind) => {
          if (signal === TalkbackKind.Cancel) {
            cancelled = true;
            log.push('cancel0');
            return;
          }
          pulls += 1;
          if (cancelled) {
            log.push('pull-after-cancel0');
          }
          if (pulls === 1) throw new Error('inner pull boom');
        })
      );
    });
    const d = throwingDrive<number, never>(0);
    outer
      .switchMap((x: number) =>
        x === 0 ? first : scriptedMember([x], { exhaust: 'hang' })
      )
      .run(makeRootEnv(), d.sink);

    d.pull();
    expect(() => emit(0)).toThrow('inner pull boom');
    emit(1); // 표식이 선 첫 inner를 갈아치운다
    d.pull();
    expect(log).toEqual(['cancel0']);
    expect(d.values).toEqual([1]);
    expect(d.thrown).toEqual([]);
  });
});

describe('flatMap 계열 — 배달 중에 끝난 inner는 다시 당기지 않는다', () => {
  /** 첫 Pull에 값 하나를 동기로 내고, Cancel 뒤에 Pull이 오면 log에 남기는 inner. */
  const recording = (tag: string, value: number, log: string[]) =>
    Stream.make<number, never, never>((_env, sink) => {
      let pulls = 0;
      let cancelled = false;
      sink(
        start((signal: TalkbackKind) => {
          if (signal === TalkbackKind.Cancel) {
            cancelled = true;
            log.push(`cancel:${tag}`);
            return;
          }
          if (cancelled) {
            log.push(`pull-after-cancel:${tag}`);
            return;
          }
          pulls += 1;
          if (pulls === 1) {
            sink(push(value));
          }
        })
      );
    });

  it('하류가 inner 배달 중에 취소하면 그 inner에 Cancel 뒤 Pull을 보내지 않는다', () => {
    const log: string[] = [];
    let talkback: Talkback = noopTalkback;
    const sink: Sink<number, never> = signal => {
      if (signal.tag === SinkSignalKind.Start) {
        talkback = signal.talkback;
        return;
      }
      if (signal.tag === SinkSignalKind.Push) {
        talkback(TalkbackKind.Cancel);
      }
    };
    Stream.of(1)
      .flatMap(() => recording('a', 0, log))
      .run(makeRootEnv(), sink);

    talkback(TalkbackKind.Pull);
    expect(log).toEqual(['cancel:a']);
  });

  it('switchMap: inner 배달 중에 새 outer 값이 그 inner를 갈아치우면 갈아치운 inner에 Cancel 뒤 Pull을 보내지 않는다', () => {
    const log: string[] = [];
    let emit: (value: number) => void = () => {};
    const outer = Stream.make<number, never, never>((_env, sink) => {
      sink(start(() => {}));
      emit = value => sink(push(value));
    });
    const values: number[] = [];
    let talkback: Talkback = noopTalkback;
    const sink: Sink<number, never> = signal => {
      if (signal.tag === SinkSignalKind.Start) {
        talkback = signal.talkback;
        return;
      }
      if (signal.tag === SinkSignalKind.Push) {
        values.push(signal.value);
        // 하류는 끊지 않는다 — 구독은 열린 채 갈아치움만 그 inner를 끝낸다.
        if (signal.value === 0) {
          emit(1);
        }
      }
    };
    outer
      .switchMap((x: number) => recording(`inner${x}`, x, log))
      .run(makeRootEnv(), sink);

    talkback(TalkbackKind.Pull);
    emit(0);
    expect(values).toEqual([0, 1]);
    expect(log).toEqual(['cancel:inner0']);
  });
});

describe('flatMap 계열 — switchMap 갈아치움의 정리 throw', () => {
  /** finalizer를 걸고 스스로는 끝나지 않는 inner. x가 1이면 Cancel에서 던진다. */
  const live = (x: number, log: string[]) =>
    Stream.make<number, never, never>((env, sink) => {
      log.push(`run${x}`);
      env.scope.addFinalizer(exit => log.push(`fin${x}:${exit._tag}`));
      sink(
        start((signal: TalkbackKind) => {
          if (signal === TalkbackKind.Cancel && x === 1) {
            throw new Error('cancel boom 1');
          }
        })
      );
    });

  it('직전 inner의 Cancel이 던져도 대체 inner를 구독하고 outer를 다시 당긴다', () => {
    const d = throwingDrive<number, never>(0);
    const log: string[] = [];
    Stream.of(1, 2, 3)
      .switchMap((x: number) => (x === 1 ? live(x, log) : Stream.of(x * 10)))
      .run(makeRootEnv(), d.sink);

    d.pull();
    // 정리 throw는 그 프레임의 주인(여기서는 Pull 호출자)에게 간다 — 남은 일은 finally가 졌다.
    expect(d.thrown).toEqual(['cancel boom 1']);
    expect(d.values).toEqual([20]);
    d.pull();
    expect(d.values).toEqual([20, 30]);
    expect(d.exits.map(e => e._tag)).toEqual(['Success']);
    expect(log).toEqual(['run1', 'fin1:Interrupt']);
    expect(d.thrown).toEqual(['cancel boom 1']);
  });

  it('직전 inner의 Cancel과 대체 inner의 배달이 함께 던지면 배달 쪽은 되던지고 Cancel 쪽은 보고된다', async () => {
    const captured = captureUnhandled();
    try {
      const d = throwingDrive<number, never>(1);
      const log: string[] = [];
      Stream.of(1, 2, 3)
        .switchMap((x: number) => (x === 1 ? live(x, log) : Stream.of(x * 10)))
        .run(makeRootEnv(), d.sink);

      d.pull();
      // finally였다면 대체 inner의 배달 throw가 Cancel throw를 덮어 흔적이 남지 않는다.
      expect(d.thrown).toEqual(['sink boom']);
      expect(d.values).toEqual([20]);
      d.pull();
      expect(d.values).toEqual([20, 30]);
      expect(d.exits.map(e => e._tag)).toEqual(['Success']);
      expect(d.thrown).toEqual(['sink boom']);
      await captured.flush();
      expect(captured.errors).toEqual([new Error('cancel boom 1')]);
    } finally {
      captured.restore();
    }
  });

  it('직전 inner의 정리가 하류를 끊으면 새 값의 f는 부르지 않는다', () => {
    const subj = Subject.make<number, never>();
    const projected: number[] = [];
    const exits: string[] = [];
    let dispose: () => void = () => {};
    dispose = subj
      .asStream()
      .switchMap((x: number) => {
        projected.push(x);
        return Stream.make<number, never, never>((env, sink) => {
          env.scope.addFinalizer(() => dispose());
          sink(start(() => {}));
        });
      })
      .subscribe({ terminate: exit => exits.push(exit._tag) });

    subj.push(1);
    subj.push(2); // 직전 inner의 finalizer가 구독을 끊는다
    expect(projected).toEqual([1]);
    expect(exits).toEqual([]);
  });

  it('Subject outer에서 직전 inner의 Cancel이 던지면 그 값의 f는 불리고 구독은 Failure로 1회 끝난다', async () => {
    const captured = captureUnhandled();
    try {
      const subj = Subject.make<number, never>();
      const log: string[] = [];
      const projected: number[] = [];
      const exits: Array<Exit<void, unknown>> = [];
      subj
        .asStream()
        .switchMap((x: number) => {
          projected.push(x);
          return live(x, log);
        })
        .subscribe({ terminate: exit => exits.push(exit) });

      subj.push(1);
      expect(() => subj.push(2)).not.toThrow();
      subj.push(3);

      expect(projected).toEqual([1, 2]);
      expect(log).toEqual(['run1', 'fin1:Interrupt', 'run2', 'fin2:Interrupt']);
      expect(exits).toHaveLength(1);
      const exit = exits[0];
      expect(
        Exit.isFailure(exit) &&
          Exit.isUnknownError(exit.error) &&
          exit.error.defect
      ).toEqual(new Error('cancel boom 1'));
      await captured.flush();
      expect(captured.errors).toEqual([]);
    } finally {
      captured.restore();
    }
  });

  it('interval outer에서 직전 inner의 Cancel이 던지면 Failure로 1회 끝나고 타이머가 남지 않는다', () => {
    vi.useFakeTimers();
    try {
      const log: string[] = [];
      const exits: Array<Exit<void, unknown>> = [];
      Stream.interval(10)
        .map((n: number) => n + 1)
        .switchMap((x: number) => live(x, log))
        .subscribe({ terminate: exit => exits.push(exit) });

      vi.advanceTimersByTime(80);
      expect(exits).toHaveLength(1);
      const exit = exits[0];
      expect(
        Exit.isFailure(exit) &&
          Exit.isUnknownError(exit.error) &&
          exit.error.defect
      ).toEqual(new Error('cancel boom 1'));
      expect(log).toEqual(['run1', 'fin1:Interrupt', 'run2', 'fin2:Interrupt']);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('flatMap 계열 — 끝난 outer에는 Cancel을 보내지 않는다', () => {
  it('outer가 Failure로 끝나면 살아 있는 inner만 취소하고 outer에는 Cancel이 없다', () => {
    const order: string[] = [];
    let fail: () => void = () => {};
    const outer = Stream.make<number, string, never>((_env, sink) => {
      let next = 0;
      sink(
        start((signal: TalkbackKind) => {
          if (signal === TalkbackKind.Cancel) {
            order.push('outer-cancel');
            return;
          }
          if (next < 2) {
            sink(push(++next));
          }
        })
      );
      fail = () => sink(terminate(Exit.fail('outer-E')));
    });
    const live = (x: number) =>
      Stream.make<number, never, never>((env, sink) => {
        env.scope.addFinalizer(exit => order.push(`fin${x}:${exit._tag}`));
        sink(
          start((signal: TalkbackKind) => {
            if (signal === TalkbackKind.Cancel) {
              order.push(`cancel${x}`);
            }
          })
        );
      });

    outer.flatMap(live).subscribe({
      terminate: exit => order.push(`terminate:${exit._tag}`),
    });
    fail();

    expect(order).toEqual([
      'cancel1',
      'fin1:Interrupt',
      'cancel2',
      'fin2:Interrupt',
      'terminate:Failure',
    ]);
  });
});

describe('flatMap 계열 — f의 반환값 검사', () => {
  it('f가 Stream이 아닌 값을 돌려주면 원인을 짚는 TypeError로 접혀 하류 catchAll이 잡는다', () => {
    const caught: unknown[] = [];
    const bad = ((x: number) => Promise.resolve(Stream.of(x))) as unknown as (
      x: number
    ) => Stream<number, never, never>;
    const { values, exit } = collect(
      Stream.of(1)
        .flatMap(bad)
        .catchAll(error => {
          caught.push(error);
          return Stream.of(-1);
        })
    );

    expect(values).toEqual([-1]);
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(caught).toHaveLength(1);
    const error = caught[0];
    const defect = Exit.isUnknownError(error) ? error.defect : undefined;
    expect(defect).toBeInstanceOf(TypeError);
    // 검사가 없어도 run 호출의 TypeError가 Start 전 throw로 같은 채널에 접힌다 — 검사가 더하는 것은 원인이다.
    expect((defect as TypeError).message).toBe(
      'flatMap·concatMap·switchMap: f must return a Stream'
    );
  });

  it('비동기 outer에서도 같은 Failure(UnknownError(TypeError))로 끝난다', () => {
    vi.useFakeTimers();
    try {
      const exits: Array<Exit<void, unknown>> = [];
      const bad = (() => undefined) as unknown as () => Stream<
        number,
        never,
        never
      >;
      Stream.sleep(1)
        .switchMap(bad)
        .subscribe({ terminate: exit => exits.push(exit) });

      vi.advanceTimersByTime(1);
      expect(exits).toHaveLength(1);
      const exit = exits[0];
      const defect =
        Exit.isFailure(exit) && Exit.isUnknownError(exit.error)
          ? exit.error.defect
          : undefined;
      expect(defect).toBeInstanceOf(TypeError);
      expect((defect as TypeError).message).toBe(
        'flatMap·concatMap·switchMap: f must return a Stream'
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('f가 하류를 끊은 뒤 던지면 종료 없이 그 throw를 보고한다', async () => {
    const captured = captureUnhandled();
    try {
      const subj = Subject.make<number, never>();
      const exits: string[] = [];
      let dispose: () => void = () => {};
      dispose = subj
        .asStream()
        .flatMap((): Stream<number, never, never> => {
          dispose();
          throw new Error('f-after-close');
        })
        .subscribe({ terminate: exit => exits.push(exit._tag) });

      expect(() => subj.push(1)).not.toThrow();
      expect(exits).toEqual([]);
      await captured.flush();
      expect(captured.errors).toEqual([new Error('f-after-close')]);
    } finally {
      captured.restore();
    }
  });
});

describe('flatMap 계열 — inner 구독 실패와 늦은 Start', () => {
  it('inner의 run이 Start 전에 던지면 Pull 호출자에게 되던지지 않고 그 구독을 Failure(UnknownError)로 1회 끝낸다', () => {
    const d = throwingDrive<number, never>(0);
    const released: string[] = [];
    const outerLog: string[] = [];
    const outer = Stream.make<number, never, never>((_env, sink) => {
      let next = 1;
      sink(
        start((signal: TalkbackKind) => {
          if (signal === TalkbackKind.Cancel) {
            outerLog.push('cancel');
            return;
          }
          outerLog.push('pull');
          if (next <= 2) {
            sink(push(next++));
          }
        })
      );
    });
    outer
      .concatMap((x: number) =>
        x === 1
          ? Stream.make<number, never, never>(env => {
              env.scope.addFinalizer(exit => released.push(exit._tag));
              throw new Error('inner run boom');
            })
          : Stream.of(x * 10)
      )
      .run(makeRootEnv(), d.sink);

    d.pull();
    expect(d.thrown).toEqual([]);
    // 실패 당사자의 scope는 자기 Failure로 닫히고, 남은 일이 없으니 outer는 한 번 취소된다.
    expect(released).toEqual(['Failure']);
    expect(d.values).toEqual([]);
    expect(d.exits).toHaveLength(1);
    const exit: Exit<void, unknown> = d.exits[0];
    expect(
      Exit.isFailure(exit) &&
        Exit.isUnknownError(exit.error) &&
        exit.error.defect
    ).toEqual(new Error('inner run boom'));
    d.pull();
    expect(d.values).toEqual([]);
    expect(d.exits).toHaveLength(1);
    expect(outerLog).toEqual(['pull', 'cancel']);
    expect(d.thrown).toEqual([]);
  });

  it('inner의 run이 Start 전에 던진 실패는 하류 catchAll이 잡는다', () => {
    const caught: unknown[] = [];
    const { values, exit } = collect(
      Stream.of(1, 2)
        .concatMap((x: number) =>
          x === 1
            ? Stream.make<number, never, never>(() => {
                throw new Error('inner run boom');
              })
            : Stream.of(x * 10)
        )
        .catchAll(error => {
          caught.push(error);
          return Stream.of(-1);
        })
    );

    expect(values).toEqual([-1]);
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(caught).toHaveLength(1);
    const error = caught[0];
    expect(Exit.isUnknownError(error) && error.defect).toEqual(
      new Error('inner run boom')
    );
  });

  it('inner의 run이 Start 뒤에 던지면 접지 않고 Pull 호출자에게 되던진다', () => {
    const d = throwingDrive<number, never>(0);
    const inner = Stream.make<number, never, never>((_env, sink) => {
      sink(start(() => {}));
      throw new Error('after start boom');
    });
    Stream.of(1)
      .flatMap(() => inner)
      .run(makeRootEnv(), d.sink);

    d.pull();
    // Start를 받은 뒤의 throw는 하류發일 수 있어 출처를 못 가른다 — 연산자의 Failure로 둔갑시키지 않는다.
    expect(d.thrown).toEqual(['after start boom']);
    expect(d.exits).toEqual([]);
  });

  it('inner의 run이 하류 Cancel 뒤에 Start 전에 던지면 접을 구독이 없으니 삼키지 않고 보고한다', async () => {
    const captured = captureUnhandled();
    try {
      let downstream: Talkback = noopTalkback;
      const signals: SinkSignalKind[] = [];
      const sink: Sink<number, never> = signal => {
        if (signal.tag === SinkSignalKind.Start) {
          downstream = signal.talkback;
          return;
        }
        signals.push(signal.tag);
      };
      Stream.of(1)
        .flatMap(() =>
          Stream.make<number, never, never>(() => {
            downstream(TalkbackKind.Cancel);
            throw new Error('run boom after cancel');
          })
        )
        .run(makeRootEnv(), sink);

      // 저자가 돌려준 Stream의 시동 실패다 — Pull 호출자는 하류라 받을 자격이 없고 종료는 이미 끝났다.
      expect(() => downstream(TalkbackKind.Pull)).not.toThrow();
      expect(signals).toEqual([]);
      await captured.flush();
      expect(captured.errors).toEqual([new Error('run boom after cancel')]);
    } finally {
      captured.restore();
    }
  });

  it('비동기 outer 아래 inner의 run이 던지면 Failure(UnknownError)로 1회 끝나고 root scope가 닫힌다', () => {
    vi.useFakeTimers();
    try {
      const exits: Array<Exit<void, unknown>> = [];
      const rootReleased: string[] = [];
      Stream.make<void, never, never>((env, sink) => {
        env.scope.addFinalizer(exit => rootReleased.push(exit._tag));
        Stream.sleep(5).run(env, sink);
      })
        .flatMap(() =>
          Stream.make<number, never, never>(() => {
            throw new Error('inner run boom');
          })
        )
        .subscribe({ terminate: exit => exits.push(exit) });

      vi.advanceTimersByTime(5);
      expect(exits).toHaveLength(1);
      const exit = exits[0];
      expect(
        Exit.isFailure(exit) &&
          Exit.isUnknownError(exit.error) &&
          exit.error.defect
      ).toEqual(new Error('inner run boom'));
      expect(rootReleased).toEqual(['Failure']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('비동기 outer 아래 inner operator의 setup이 던져도 하류 catchAll이 잡는다', () => {
    vi.useFakeTimers();
    try {
      const setupThrow = Stream.operator<number, number>(() => {
        throw new Error('setup boom');
      });
      const values: number[] = [];
      const exits: Array<Exit<void, unknown>> = [];
      Stream.sleep(2)
        .flatMap(() => Stream.of(1).pipe(setupThrow))
        .catchAll(() => Stream.of(-1))
        .subscribe({
          next: v => values.push(v),
          terminate: exit => exits.push(exit),
        });

      vi.advanceTimersByTime(2);
      expect(values).toEqual([-1]);
      expect(exits.map(e => e._tag)).toEqual(['Success']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('f가 하류를 동기로 취소하면 그 inner는 구독하지 않는다', () => {
    const log: string[] = [];
    const errors = Subject.make<string, never>();
    const exits: string[] = [];
    Stream.of(1)
      .flatMap(() => {
        errors.push('stop');
        return Stream.make<number, never, never>((_env, sink) => {
          log.push('inner-run');
          sink(start(() => log.push('inner-signal')));
        });
      })
      .takeUntil(errors.asStream())
      .subscribe({ terminate: exit => exits.push(exit._tag) });

    expect(log).toEqual([]);
    expect(exits).toEqual(['Success']);
  });

  it('하류가 떠난 뒤 늦게 도착한 inner의 Start에는 Cancel을 보낸다', () => {
    const log: string[] = [];
    let greet: () => void = () => {};
    const dispose = Stream.of(1)
      .flatMap(() =>
        Stream.make<number, never, never>((_env, sink) => {
          greet = () =>
            sink(
              start((signal: TalkbackKind) =>
                log.push(signal === TalkbackKind.Cancel ? 'cancel' : 'pull')
              )
            );
        })
      )
      .subscribe({});

    dispose();
    greet();
    expect(log).toEqual(['cancel']);
  });

  it('늦게 도착한 inner의 Start에 보낸 Cancel이 던지면 Start 배달 프레임으로 새지 않고 보고된다', async () => {
    const captured = captureUnhandled();
    try {
      let greet: () => void = () => {};
      const dispose = Stream.of(1)
        .flatMap(() =>
          Stream.make<number, never, never>((_env, sink) => {
            greet = () =>
              sink(
                start((signal: TalkbackKind) => {
                  if (signal === TalkbackKind.Cancel) {
                    throw new Error('late cancel boom');
                  }
                })
              );
          })
        )
        .subscribe({});

      dispose();
      expect(() => greet()).not.toThrow();
      await captured.flush();
      expect(captured.errors).toEqual([new Error('late cancel boom')]);
    } finally {
      captured.restore();
    }
  });
});
