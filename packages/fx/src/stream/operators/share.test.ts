import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vite-plus/test';

import { createContext, createReference } from '@/core/context';
import { makeRootEnv } from '@/core/env';
import { Exit } from '@/core/exit';
import { noOpSpan, type Tracer, TracerRef } from '@/core/tracer';
import { Effect } from '@/effect';
import { Layer } from '@/layer';
import { Stream } from '@/stream';
import { makeSeam } from '@/stream/_deliver';
import { Signal } from '@/stream/signal';
import { noopTalkback, push, start, terminate } from '@/stream/sink-signal';
import type { Callbag } from '@/stream/source/callbag';
import { Subject } from '@/stream/subject';
import {
  type Sink,
  SinkSignalKind,
  type Talkback,
  TalkbackKind,
} from '@/stream/types';
import {
  captureUnhandled,
  collect,
  describeExit,
  drive,
  recordSignals,
} from '@/test-utils';

/** 첫 Pull만 타이머로 늦게 응답하고 이후 Pull에는 동기로 응답하는 트램펄린 없는 상류. */
const makeAsyncThenSync = (
  limit: number,
  end: Exit<void, string> = Exit.success
) => {
  let pulls = 0;
  const stream = Stream.make<number, string, never>((_env, sink) => {
    let i = 0;
    let first = true;
    sink(
      start(signal => {
        if (signal === TalkbackKind.Cancel) return;
        pulls += 1;
        const emit = () => (i < limit ? sink(push(++i)) : sink(terminate(end)));
        if (first) {
          first = false;
          setTimeout(emit, 5);
        } else {
          emit();
        }
      })
    );
  });
  return { stream, pulls: () => pulls };
};

interface SpanRecord {
  readonly tracer: string;
  readonly name: string;
  readonly parent: string | undefined;
  readonly ends: string[];
}

/** tracer가 연 span의 이름·부모·종료 Exit을 기록한다 — 상류 span이 누구의 trace에 붙는지 본다. */
const makeSpanLog = (tracerName: string) => {
  const spans: SpanRecord[] = [];
  const tracer: Tracer = {
    startSpan(name, parent) {
      const record: SpanRecord = {
        tracer: tracerName,
        name,
        parent: parent?.name,
        ends: [],
      };
      spans.push(record);
      return {
        ...noOpSpan,
        name,
        parent,
        end(exit) {
          record.ends.push(exit === undefined ? 'none' : describeExit(exit));
        },
      };
    },
  };
  return { tracer, spans };
};

/** 0부터 끝없이 세는 동기 iterator. */
function* naturals(): Generator<number> {
  let i = 0;
  while (true) yield i++;
}

/** 구독 횟수를 세고 pull마다 1,2,3을 동기로 emit하는 소스. */
const makeCounting = () => {
  let subscribeCount = 0;
  const stream = Stream.make<number, never, never>((_env, sink) => {
    subscribeCount += 1;
    let i = 0;
    let closed = false;
    const talkback: Talkback = signal => {
      if (closed) return;
      if (signal === TalkbackKind.Cancel) {
        closed = true;
        return;
      }
      if (i < 3) {
        sink(push(++i));
      } else {
        closed = true;
        sink(terminate(Exit.success));
      }
    };
    sink(start(talkback));
  });
  return { stream, count: () => subscribeCount };
};

describe('share (hot opt-in) — sync', () => {
  it('단일 구독자가 share를 통해 전체 값을 받는다(상류 1회 구독)', () => {
    const c = makeCounting();
    const { exit, values } = collect(c.stream.share());
    expect(values).toEqual([1, 2, 3]);
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(c.count()).toBe(1);
  });

  it('완료 후 재구독하면 상류를 다시 구독한다(refCount 0 → cold 복귀)', () => {
    const c = makeCounting();
    const shared = c.stream.share();
    expect(collect(shared).values).toEqual([1, 2, 3]);
    expect(collect(shared).values).toEqual([1, 2, 3]);
    expect(c.count()).toBe(2);
  });

  it('demand 기반 lockstep — 하류가 pull한 만큼만 상류가 전진한다(self-drive 아님)', () => {
    // pull마다 1씩 증가한 값을 동기 emit하는 무한 소스. pulls로 상류 전진 횟수를 센다.
    let pulls = 0;
    const stream = Stream.make<number, never, never>((_env, sink) => {
      let i = 0;
      const talkback: Talkback = signal => {
        if (signal === TalkbackKind.Cancel) return;
        pulls += 1;
        sink(push(++i));
      };
      sink(start(talkback));
    });

    // 수동 sink는 greet 시 자동 pull하지 않는다 — share의 lazy/demand 동작을 격리 검증.
    const probe = drive<number, never>();
    stream.share().run(makeRootEnv(), probe.sink);

    // 아직 아무도 pull하지 않음 → 상류는 전진하지 않는다(self-drive였다면 pulls>0).
    expect(pulls).toBe(0);
    expect(probe.values).toEqual([]);

    probe.pull();
    expect(probe.values).toEqual([1]);
    probe.pull();
    expect(probe.values).toEqual([1, 2]);
    // 더 당기지 않으면 상류도 멈춘다 — pull 수 == 수신 수.
    expect(pulls).toBe(2);

    probe.cancel(); // 정리
  });
});

describe('share (hot opt-in) — refCount 수명', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('첫 구독자만 해제해도 남은 구독자는 계속 받는다', () => {
    const shared = Stream.interval(10).share();
    const a: number[] = [];
    const b: number[] = [];
    const disposeA = shared.subscribe({ next: v => a.push(v) });
    const disposeB = shared.subscribe({ next: v => b.push(v) });

    vi.advanceTimersByTime(30);
    expect(a).toEqual([0, 1, 2]);
    expect(b).toEqual([0, 1, 2]);

    disposeA();
    vi.advanceTimersByTime(30);

    expect(a).toEqual([0, 1, 2]); // 이탈자는 더 받지 않는다
    expect(b).toEqual([0, 1, 2, 3, 4, 5]); // 상류는 살아있다

    disposeB();
  });

  it('마지막 구독자가 떠날 때만 상류를 해제한다', () => {
    const shared = Stream.interval(10).share();
    const disposeA = shared.subscribe({ next: () => {} });
    const disposeB = shared.subscribe({ next: () => {} });

    vi.advanceTimersByTime(10);
    expect(vi.getTimerCount()).toBe(1);

    disposeA();
    expect(vi.getTimerCount()).toBe(1); // 아직 B가 있다

    disposeB();
    expect(vi.getTimerCount()).toBe(0); // 마지막 이탈 → cold 복귀
  });

  it('하류가 Cancel 없이 자연 완료해도 상류를 해제한다(scope 백스톱)', () => {
    // take(n)은 종료 시 상류에 Cancel을 보내지 않는다 — 구독자 scope 종료가 유일한 해제 신호다.
    const seen: number[] = [];
    let ended = false;
    Stream.interval(10)
      .share()
      .take(2)
      .subscribe({
        next: v => seen.push(v),
        terminate: () => {
          ended = true;
        },
      });

    vi.advanceTimersByTime(20);
    expect(seen).toEqual([0, 1]);
    expect(ended).toBe(true);
    expect(vi.getTimerCount()).toBe(0); // 누수 없음
  });

  it('상류 전용 scope는 구독자 scope와 독립이다(늦은 구독자도 동일 상류)', () => {
    const shared = Stream.interval(10).share();
    const a: number[] = [];
    const b: number[] = [];
    const disposeA = shared.subscribe({ next: v => a.push(v) });

    vi.advanceTimersByTime(20);
    const disposeB = shared.subscribe({ next: v => b.push(v) });
    vi.advanceTimersByTime(20);

    expect(a).toEqual([0, 1, 2, 3]);
    expect(b).toEqual([2, 3]); // 늦게 붙어 이전 값은 못 받는다(핫)

    disposeA();
    vi.advanceTimersByTime(20);
    expect(b).toEqual([2, 3, 4, 5]); // A가 상류를 데려가지 않는다

    disposeB();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('share (hot opt-in) — 한 소비자의 throw 격리', () => {
  it('구독자 하나가 data에서 던져도 남은 구독자는 계속 받는다', async () => {
    // toCallbag은 소비자 throw를 상류 취소 뒤 되던진다. 배달 중 스스로 떠난 구독자의 throw라 fan-out은
    // 되던지지 않고 보고한다 — 공유 상류(gen 드라이버)의 Pull 사슬도, A의 Pull 호출부도 그것을 보지 않는다.
    const captured = captureUnhandled();
    try {
      const shared = Stream.gen(function* () {
        let i = 0;
        while (true) yield* Stream.emit(i++);
      }).share();

      const seenA: number[] = [];
      const endA: unknown[] = [];
      let pullA: () => void = () => {};
      shared.toCallbag()(0, ((type: number, data?: unknown) => {
        if (type === 0) {
          const tb = data as (t: number) => void;
          pullA = () => tb(1);
        } else if (type === 1) {
          seenA.push(data as number);
        } else {
          endA.push(data);
        }
      }) as unknown as Callbag<number, unknown>);

      shared.toCallbag()(0, ((type: number) => {
        if (type === 1) throw new Error('consumer boom');
      }) as unknown as Callbag<number, unknown>);

      for (let i = 0; i < 3; i += 1) {
        expect(() => pullA()).not.toThrow();
      }

      // 상류가 latch되면 A는 첫 값 하나만 받고 값도 종료도 없이 영구 무응답이 된다.
      expect(seenA).toEqual([0, 1, 2]);
      expect(endA).toEqual([]);
      await captured.flush();
      // B는 첫 라운드에서 떠났다 — 다음 라운드에는 없으므로 보고는 정확히 1건이다.
      expect(captured.errors).toEqual([new Error('consumer boom')]);
    } finally {
      captured.restore();
    }
  });
});

describe('share (hot opt-in) — 상류 Pull 관통 throw', () => {
  it('(A) 관통 throw 뒤에도 다음 Pull이 상류에 도달한다(in-flight 마커 latch 없음)', () => {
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
    stream.share().run(makeRootEnv(), probe.sink);

    expect(() => probe.pull()).toThrow('pull boom');
    probe.pull();
    probe.pull();
    probe.pull();

    // 마커가 latch되면 이후 Pull이 상류에 닿지 않아 값도 종료도 오지 않는다.
    expect(upstreamPulls).toBe(4);
    expect(probe.values).toEqual([0, 1, 2]);
    expect(probe.exits).toHaveLength(0);
  });

  it('(B) 공개 API — fromCallbag 상류가 Pull에서 던져도 이후 값이 배달된다', () => {
    // 상류는 fromCallbag이어야 한다 — fromIterable은 자기 봉인(closed)이 마커 latch를 가려
    // 증인이 되지 못한다. fromCallbag의 Pull은 사용자 callbag에 직결되고 봉인하지 않는다.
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
    const thrown: string[] = [];
    let pull: () => void = () => {};
    Stream.fromCallbag(cb).share().toCallbag()(0, ((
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
      } catch (error) {
        thrown.push((error as Error).message);
      }
    }

    expect(seen).toEqual([0, 1, 2]);
    expect(thrown).toEqual(['pull boom']);
    expect(upstreamPulls).toBe(4);
    // 지어낸 종료가 섞이면 소비자는 이것을 정상 완료로 받는다.
    expect(ends).toEqual([]);
  });

  it('(C) 수요 병합 — 구독자 셋의 Pull이 상류 Pull 1회로 합쳐진다', async () => {
    // 이 테스트는 수리 전에도 초록이다. 증인 자격은 catch를 finally로 줄이는 변이에 있다 —
    // 마커가 정상 경로에서도 지워져 상류 Pull이 1에서 3으로 늘어난다. 지우지 마라.
    let upstreamPulls = 0;
    const stream = Stream.make<number, never, never>((_env, sink) => {
      let i = 0;
      const talkback: Talkback = signal => {
        if (signal === TalkbackKind.Cancel) return;
        upstreamPulls += 1;
        queueMicrotask(() => sink(push(i++)));
      };
      sink(start(talkback));
    });

    const shared = stream.share();
    const a = drive<number, never>();
    const b = drive<number, never>();
    const c = drive<number, never>();
    shared.run(makeRootEnv(), a.sink);
    shared.run(makeRootEnv(), b.sink);
    shared.run(makeRootEnv(), c.sink);

    a.pull();
    b.pull();
    c.pull();
    await Promise.resolve();
    await Promise.resolve();

    expect(upstreamPulls).toBe(1);
    expect(a.values).toEqual([0]);
    expect(b.values).toEqual([0]);
    expect(c.values).toEqual([0]);
  });
});

describe('share (hot opt-in) — broadcast 격리', () => {
  it('(D) 던지는 구독자가 먼저 서도 뒤 구독자는 그 라운드를 받는다', async () => {
    // 위 「한 소비자의 throw 격리」와 형제 순서가 반대다. 그쪽은 무고한 쪽이 먼저 서서
    // 무가드로도 통과했다 — 던지는 쪽을 앞에 세워야 배달 격리가 주어가 된다.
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
    const a = drive<number, never>();
    let armed = true;
    const aThrow: Sink<number, never> = signal => {
      a.sink(signal);
      if (signal.tag === SinkSignalKind.Push && armed) {
        armed = false;
        throw new Error('sink boom');
      }
    };
    const b = drive<number, never>();
    shared.run(makeRootEnv(), aThrow);
    shared.run(makeRootEnv(), b.sink);

    const captured = captureUnhandled();
    try {
      // 생산자 프레임은 그 구독자의 오류를 받을 자격이 없다 — 던진 구독자만 Failure로 끝나고 빠진다.
      expect(() => a.pull()).not.toThrow();
      b.pull();
      b.pull();

      expect(upstreamPulls).toBe(3);
      expect(a.values).toEqual([0]);
      expect(a.exits.map(describeExit)).toEqual(['Failure:UE(sink boom)']);
      expect(b.values).toEqual([0, 1, 2]); // 무가드면 첫 라운드가 빠져 [1,2]가 된다
      expect(b.exits).toHaveLength(0);
      await captured.flush();
      expect(captured.errors).toEqual([]); // Failure로 전달한 오류는 보고하지 않는다
    } finally {
      captured.restore();
    }
  });

  it('(E) 종료에서 던져도 뒤 구독자가 종료를 받고 상류 scope가 닫힌다', async () => {
    let finalized = 0;
    const stream = Stream.make<number, never, never>((env, sink) => {
      env.scope.addFinalizer(() => {
        finalized += 1;
      });
      const talkback: Talkback = signal => {
        if (signal === TalkbackKind.Cancel) return;
        sink(terminate(Exit.success));
      };
      sink(start(talkback));
    });

    const shared = stream.share();
    const a = drive<number, never>();
    const aThrow: Sink<number, never> = signal => {
      a.sink(signal);
      if (signal.tag === SinkSignalKind.Terminate) throw new Error('term boom');
    };
    const b = drive<number, never>();
    shared.run(makeRootEnv(), aThrow);
    shared.run(makeRootEnv(), b.sink);

    const captured = captureUnhandled();
    try {
      // 종료 라운드의 throw는 더 전할 신호가 없어 보고로 끝난다 — Pull 호출부로 되던지지 않는다.
      expect(() => a.pull()).not.toThrow();

      expect(a.exits).toHaveLength(1);
      expect(b.exits).toHaveLength(1); // 무가드면 0 — 종료를 영영 못 받는다
      expect(finalized).toBe(1); // 무가드면 0 — scope가 안 닫혀 finalizer가 샌다
      await captured.flush();
      expect(captured.errors).toEqual([new Error('term boom')]);
    } finally {
      captured.restore();
    }
  });

  it('(F) 마지막 구독자 이탈 시 상류 Cancel이 던져도 scope는 닫힌다', () => {
    let finalized = 0;
    const stream = Stream.make<number, never, never>((env, sink) => {
      env.scope.addFinalizer(() => {
        finalized += 1;
      });
      sink(
        start(signal => {
          if (signal === TalkbackKind.Cancel) throw new Error('cancel boom');
        })
      );
    });

    const probe = drive<number, never>();
    stream.share().run(makeRootEnv(), probe.sink);

    expect(() => probe.cancel()).toThrow('cancel boom');
    expect(finalized).toBe(1); // finally가 없으면 0
  });

  it('던진 마지막 구독자를 떼며 상류 Cancel이 던지면 그 throw는 보고되고 던진 구독자는 Failure를 받는다', async () => {
    const fins: string[] = [];
    let i = 0;
    const stream = Stream.make<number, never, never>((env, sink) => {
      env.scope.addFinalizer(exit => fins.push(describeExit(exit)));
      sink(
        start(signal => {
          if (signal === TalkbackKind.Cancel) throw new Error('cancel boom');
          sink(push(i++));
        })
      );
    });
    const a = drive<number, never>();
    const aThrow: Sink<number, never> = signal => {
      a.sink(signal);
      if (signal.tag === SinkSignalKind.Push) throw new Error('sink boom');
    };
    stream.share().run(makeRootEnv(), aThrow);

    const captured = captureUnhandled();
    try {
      // 떼는 자리에는 Cancel throw를 받을 호출부가 없다 — 라운드도 Pull 호출부도 그것을 보지 않는다.
      expect(() => a.pull()).not.toThrow();
      expect(a.exits.map(describeExit)).toEqual(['Failure:UE(sink boom)']);
      expect(fins).toEqual(['Interrupt']);
      await captured.flush();
      expect(captured.errors).toEqual([new Error('cancel boom')]);
    } finally {
      captured.restore();
    }
  });

  it('(G) 구독자 둘이 같은 라운드에서 던지면 각자 Failure로 끝나고 셋째는 받는다', async () => {
    const stream = Stream.make<number, never, never>((_env, sink) => {
      let i = 0;
      sink(
        start(signal => {
          if (signal === TalkbackKind.Cancel) return;
          sink(push(i++));
        })
      );
    });

    const shared = stream.share();
    const seen: string[] = [];
    const exits: Record<string, string[]> = { first: [], second: [] };
    const boom = (name: string): Sink<number, never> => {
      return signal => {
        if (signal.tag === SinkSignalKind.Terminate) {
          exits[name].push(describeExit(signal.exit));
          return;
        }
        if (signal.tag !== SinkSignalKind.Push) return;
        seen.push(name);
        throw new Error(`${name} boom`);
      };
    };
    const tail = drive<number, never>();
    shared.run(makeRootEnv(), boom('first'));
    shared.run(makeRootEnv(), boom('second'));
    shared.run(makeRootEnv(), tail.sink);

    const captured = captureUnhandled();
    try {
      expect(() => tail.pull()).not.toThrow(); // 병합 보고도 되던짐도 없다 — 각자 자기 Failure를 본다
      expect(seen).toEqual(['first', 'second']); // 배달은 전원 완주한다
      expect(exits).toEqual({
        first: ['Failure:UE(first boom)'],
        second: ['Failure:UE(second boom)'],
      });
      expect(tail.values).toEqual([0]);
      await captured.flush();
      expect(captured.errors).toEqual([]);
    } finally {
      captured.restore();
    }
  });
});

describe('share (hot opt-in) — 비동기 handshake', () => {
  const makeLateGreet = () => {
    let upstreamPulls = 0;
    const stream = Stream.make<number, never, never>((_env, sink) => {
      let i = 0;
      const talkback: Talkback = signal => {
        if (signal === TalkbackKind.Cancel) return;
        upstreamPulls += 1;
        sink(push(i++));
      };
      queueMicrotask(() => sink(start(talkback)));
    });
    return { stream, pulls: () => upstreamPulls };
  };

  it('(H) 상류 Start 전에 온 하류 Pull이 greet 시점에 상류로 전달된다', async () => {
    const { stream, pulls } = makeLateGreet();
    const probe = drive<number, never>();
    stream.share().run(makeRootEnv(), probe.sink);

    probe.pull();
    await Promise.resolve();

    expect(pulls()).toBe(1); // 마커만 세우고 끝나면 0 — 영구 정지
    expect(probe.values).toEqual([0]);
  });

  it('(I) 대기 수요는 병합된다 — Pull 셋이 greet에서 상류 Pull 1회가 된다', async () => {
    const { stream, pulls } = makeLateGreet();
    const probe = drive<number, never>();
    stream.share().run(makeRootEnv(), probe.sink);

    probe.pull();
    probe.pull();
    probe.pull();
    await Promise.resolve();

    expect(pulls()).toBe(1); // 횟수 보존 큐를 이식했다면 3이 된다 — share의 계약은 병합이다
    expect(probe.values).toEqual([0]);

    probe.pull(); // 마커가 풀렸으므로 다음 수요는 정상으로 흐른다
    expect(pulls()).toBe(2);
    expect(probe.values).toEqual([0, 1]);
  });
});

describe('share (hot opt-in) — 구독 handshake 순서', () => {
  /** 도착 순서만 태그로 기록하는 sink — Start가 먼저인지 보려면 값·Exit를 한 줄에 세워야 한다. */
  const makeOrderSink = <A, E>() => {
    const order: string[] = [];
    const sink: Sink<A, E> = signal => {
      if (signal.tag === SinkSignalKind.Start) {
        order.push('start');
      } else if (signal.tag === SinkSignalKind.Push) {
        order.push(`push:${String(signal.value)}`);
      } else {
        order.push('terminate');
      }
    };
    return { sink, order };
  };

  it('(J) 현재값을 replay하는 상류를 share해도 Start가 Push보다 먼저 온다', () => {
    const probe = makeOrderSink<number, never>();
    Signal.make<number>(7).share().run(makeRootEnv(), probe.sink);

    expect(probe.order).toEqual(['start', 'push:7']); // 상류 선구독이면 push가 앞선다
  });

  it('(K) 구독 즉시 실패하는 상류를 share해도 Start가 Terminate보다 먼저 온다', () => {
    const probe = makeOrderSink<never, string>();
    Stream.fail('x').share().run(makeRootEnv(), probe.sink);

    expect(probe.order).toEqual(['start', 'terminate']);
  });

  it('(L) 동기 실패 상류를 share해도 catchAll이 복구한다', () => {
    const { exit, values } = collect(
      Stream.fail('x')
        .share()
        .catchAll(() => Stream.of('rec'))
    );

    // Terminate가 Start를 앞지르면 catchAll이 죽은 상류 talkback을 잡아 영영 멈춘다.
    expect(values).toEqual(['rec']);
    expect(Exit.isSuccess(exit)).toBe(true);
  });

  it('(M) Start 배달 중 동기 Cancel이면 상류를 구독하지 않는다', () => {
    const c = makeCounting();
    const cancelOnStart: Sink<number, never> = signal => {
      if (signal.tag === SinkSignalKind.Start) {
        signal.talkback(TalkbackKind.Cancel);
      }
    };
    c.stream.share().run(makeRootEnv(), cancelOnStart);

    expect(c.count()).toBe(0); // 구독 후 즉시 해체하면 1
  });

  it('(N) Start 중 Pull 뒤 Cancel한 첫 구독자의 수요가 다음 구독자에게 새지 않는다', () => {
    let subscribed = 0;
    const src = Stream.make<number, never, never>((env, sink) => {
      subscribed += 1;
      Stream.of(1, 2, 3).run(env, sink);
    });
    const shared = src.share();
    const pullThenCancel: Sink<number, never> = signal => {
      if (signal.tag === SinkSignalKind.Start) {
        signal.talkback(TalkbackKind.Pull);
        signal.talkback(TalkbackKind.Cancel);
      }
    };
    shared.run(makeRootEnv(), pullThenCancel);

    expect(subscribed).toBe(0);

    const probe = makeOrderSink<number, never>();
    shared.run(makeRootEnv(), probe.sink); // Pull 없이 구독한다

    expect(subscribed).toBe(1);
    expect(probe.order).toEqual(['start']); // 잔류 마커가 새면 push가 따라온다
  });
});

describe('share — 상류 Env는 어느 구독자의 것도 아니다', () => {
  it('share 앞에서 provide한 연결 서비스는 먼저 떠난 구독자와 함께 해제되지 않는다', () => {
    interface Db {
      readonly id: string;
      closed: boolean;
    }
    const Db = createContext('Db')<Db>();
    let built = 0;
    const closedIds: string[] = [];
    const DbL = Layer.effect(
      Db,
      Effect.make<Db, never, never>(env => {
        const db: Db = { id: `db${++built}`, closed: false };
        env.scope.addFinalizer(() => {
          db.closed = true;
          closedIds.push(db.id);
        });
        return { _tag: 'Value', value: db };
      })
    );
    const trig = Subject.make<number>();
    const shared = trig
      .flatMap(() =>
        Stream.fromEffect(Effect.context(Db)).map(db =>
          db.closed ? 'closed' : db.id
        )
      )
      .pipe(Layer.provideTo(DbL))
      .share();

    const a: string[] = [];
    const b: string[] = [];
    const bExits: string[] = [];
    const dA = shared.subscribe({ next: v => a.push(v) });
    const dB = shared.subscribe({
      next: v => b.push(v),
      terminate: exit => bExits.push(describeExit(exit)),
    });
    trig.push(1);
    dA();
    trig.push(2);

    // 연결 scope에 build됐다 — A가 떠나도 서비스는 연결과 함께 산다.
    expect(a).toEqual(['db1']);
    expect(b).toEqual(['db1', 'db1']);
    expect(closedIds).toEqual([]);

    dB();
    expect(closedIds).toEqual(['db1']);
    expect(bExits).toEqual([]);
  });

  it('상류 span은 구독자 span의 자식이 아닌 root이고 연결을 연 구독자의 tracer에 기록된다', () => {
    const t1 = makeSpanLog('t1');
    const t2 = makeSpanLog('t2');
    const trig = Subject.make<number>();
    const shared = trig.withSpan('src').share();

    const b: number[] = [];
    const dA = shared
      .withSpan('outerA')
      .pipe(TracerRef.provide(t1.tracer))
      .subscribe({});
    const dB = shared
      .withSpan('outerB')
      .pipe(TracerRef.provide(t2.tracer))
      .subscribe({ next: v => b.push(v) });
    trig.push(1);
    dA();
    trig.push(2);

    expect(t1.spans.map(s => [s.name, s.parent])).toEqual([
      ['outerA', undefined],
      ['src', undefined],
    ]);
    const src = t1.spans[1];
    expect(src.ends).toEqual([]); // 연결을 연 A가 떠나도 상류 span은 연결과 함께 산다

    dB();
    expect(src.ends).toEqual(['Interrupt']);
    expect(t2.spans.map(s => s.name)).toEqual(['outerB']);
    expect(b).toEqual([1, 2]);
  });

  it('상류는 연결을 연 구독자의 ambient Reference를 본다', () => {
    const Verbose = createReference(false, 'Verbose');
    const trig = Subject.make<number>();
    const shared = trig
      .flatMap(() =>
        Stream.make<boolean, never, never>((env, sink) =>
          Stream.of(env.context.getReference(Verbose)).run(env, sink)
        )
      )
      .share();

    const a: boolean[] = [];
    const b: boolean[] = [];
    const c: boolean[] = [];
    const dA = shared
      .pipe(Verbose.provide(true))
      .subscribe({ next: v => a.push(v) });
    const dB = shared.subscribe({ next: v => b.push(v) });
    trig.push(1);
    dA();
    // 연결을 연 A가 떠나도 연결이 사는 동안 상류는 A의 Reference를 본다.
    trig.push(3);
    dB();
    // refCount 0 뒤 새 연결은 그때 연결을 연 구독자의 context를 본다.
    const dC = shared.subscribe({ next: v => c.push(v) });
    trig.push(2);
    dC();

    expect(a).toEqual([true]);
    expect(b).toEqual([true, true]);
    expect(c).toEqual([false]);
  });
});

describe('share — 연결 세대', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  interface ConnLog {
    pulls: number;
    cancels: number;
    scope: string | undefined;
  }

  /** 연결마다 기록을 남기는 상류 — greet는 delays[연결 순번]ms 뒤, Pull마다 1ms 뒤 값, 셋째 Pull에 종료. */
  const makeLateGreeting = (delays: number[]) => {
    const conns: ConnLog[] = [];
    const stream = Stream.make<string, never, never>((env, sink) => {
      const id = conns.length + 1;
      const conn: ConnLog = { pulls: 0, cancels: 0, scope: undefined };
      conns.push(conn);
      env.scope.addFinalizer(exit => {
        conn.scope = describeExit(exit);
      });
      let i = 0;
      let cancelled = false;
      const talkback: Talkback = signal => {
        if (signal === TalkbackKind.Cancel) {
          conn.cancels += 1;
          cancelled = true;
          return;
        }
        if (cancelled) return;
        conn.pulls += 1;
        i += 1;
        setTimeout(() => {
          if (cancelled) return;
          if (i <= 2) {
            sink(push(`c${id}:${i}`));
          } else {
            sink(terminate(Exit.success));
          }
        }, 1);
      };
      setTimeout(() => sink(start(talkback)), delays[id - 1]);
    });
    return { stream, conns };
  };

  it('Start 전에 해제된 연결의 늦은 Start에는 Cancel이 정확히 1회 간다', () => {
    const { stream, conns } = makeLateGreeting([5]);
    stream.share().subscribe({})();
    vi.advanceTimersByTime(10);

    expect(conns).toEqual([{ pulls: 0, cancels: 1, scope: 'Interrupt' }]);
  });

  it('늦은 Start에 보낸 Cancel이 던지면 받을 구독자가 없어 보고한다', async () => {
    const shared = Stream.make<number, never, never>((_env, sink) => {
      setTimeout(
        () =>
          sink(
            start(signal => {
              if (signal === TalkbackKind.Cancel) {
                throw new Error('late cancel boom');
              }
            })
          ),
        5
      );
    }).share();
    shared.subscribe({})();

    const captured = captureUnhandled();
    try {
      expect(() => vi.advanceTimersByTime(10)).not.toThrow();
      await captured.flush();
      expect(captured.errors).toEqual([new Error('late cancel boom')]);
    } finally {
      captured.restore();
    }
  });

  it('해제된 연결의 늦은 신호는 다음 연결 구독자에게 닿지 않고 그 scope를 닫지 않는다', () => {
    const { stream, conns } = makeLateGreeting([5, 30, 5]);
    const shared = stream.share();
    const record = (into: string[]) => ({
      next: (v: string) => into.push(v),
      terminate: (exit: Exit<void, unknown>) => into.push(describeExit(exit)),
    });

    shared.subscribe({})();
    const b: string[] = [];
    shared.subscribe(record(b));
    vi.advanceTimersByTime(50);
    const c: string[] = [];
    const dC = shared.subscribe(record(c));
    vi.advanceTimersByTime(3);
    dC();
    vi.advanceTimersByTime(50);

    expect(b).toEqual(['c2:1', 'c2:2', 'Success']);
    expect(c).toEqual([]);
    expect(conns).toEqual([
      { pulls: 0, cancels: 1, scope: 'Interrupt' },
      { pulls: 3, cancels: 0, scope: 'Success' },
      { pulls: 0, cancels: 1, scope: 'Interrupt' },
    ]);
  });

  it('Start 뒤 해제된 연결이 Cancel을 무시하고 늦게 끝내도 다음 연결 구독자는 그 종료를 받지 않는다', () => {
    const conns: Array<{ cancels: number; end: () => void }> = [];
    const shared = Stream.make<number, never, never>((_env, sink) => {
      const conn = { cancels: 0, end: () => sink(terminate(Exit.success)) };
      conns.push(conn);
      // Cancel을 세기만 하고 따르지 않는다 — 해제된 세대가 Start 뒤에도 신호를 보낼 수 있다.
      sink(
        start(signal => {
          if (signal === TalkbackKind.Cancel) {
            conn.cancels += 1;
          }
        })
      );
    }).share();

    const envA = makeRootEnv();
    shared.run(envA, () => {});
    envA.scope.close(Exit.success);
    const b = recordSignals<number, never>();
    shared.run(makeRootEnv(), b.sink);
    conns[0]!.end();

    expect(b.log).toEqual(['Start']);
    expect(conns.map(conn => conn.cancels)).toEqual([1, 0]);
    // 늦은 종료는 현재 연결의 구독자를 걷어 가지 않는다 — 마지막 이탈이 그 연결을 닫는다.
    b.cancel();
    expect(conns.map(conn => conn.cancels)).toEqual([1, 1]);
  });
});

describe('share — broadcast 라운드', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const record = (into: Array<number | string>) => ({
    next: (v: number) => into.push(v),
    terminate: (exit: Exit<void, unknown>) => into.push(describeExit(exit)),
  });

  it('라운드 중 Pull은 라운드 뒤 상류 Pull 1회로 나가 형제가 원천 순서로 모든 값을 받는다', () => {
    const { stream, pulls } = makeAsyncThenSync(3);
    const shared = stream.share();
    const a: Array<number | string> = [];
    const b: Array<number | string> = [];
    shared.subscribe(record(a));
    shared.subscribe(record(b));
    vi.advanceTimersByTime(10);

    expect(a).toEqual([1, 2, 3, 'Success']);
    expect(b).toEqual([1, 2, 3, 'Success']);
    expect(pulls()).toBe(4);
  });

  it('raw 형제의 신호 순서도 원천 순서다 — 종료가 값을 앞지르지 않는다', () => {
    const { stream } = makeAsyncThenSync(3);
    const shared = stream.share();
    shared.subscribe({});
    const b = recordSignals<number, string>();
    shared.run(makeRootEnv(), b.sink);
    vi.advanceTimersByTime(10);

    expect(b.log).toEqual([
      'Start',
      'Push:1',
      'Push:2',
      'Push:3',
      'Terminate:Success',
    ]);
  });

  it('실패 종료도 구독자 셋 모두 값 뒤에 받는다', () => {
    const { stream } = makeAsyncThenSync(3, Exit.fail('E'));
    const shared = stream.share();
    const seen: Array<Array<number | string>> = [[], [], []];
    for (const into of seen) shared.subscribe(record(into));
    vi.advanceTimersByTime(10);

    expect(seen).toEqual([
      [1, 2, 3, 'Failure:E'],
      [1, 2, 3, 'Failure:E'],
      [1, 2, 3, 'Failure:E'],
    ]);
  });

  it('공개 fromCallbag 상류도 같다', () => {
    const cb = ((type: number, payload?: unknown) => {
      if (type !== 0) return;
      const consumer = payload as (t: number, data?: unknown) => void;
      let i = 0;
      let first = true;
      let done = false;
      consumer(0, (t: number) => {
        if (t !== 1 || done) return;
        const emit = () => {
          if (i < 3) {
            consumer(1, ++i);
            return;
          }
          done = true;
          consumer(2);
        };
        if (first) {
          first = false;
          setTimeout(emit, 5);
        } else {
          emit();
        }
      });
    }) as unknown as Callbag<unknown, number>;

    const shared = Stream.fromCallbag(cb).share();
    const a: Array<number | string> = [];
    const b: Array<number | string> = [];
    shared.subscribe(record(a));
    shared.subscribe(record(b));
    vi.advanceTimersByTime(10);

    expect(a).toEqual([1, 2, 3, 'Success']);
    expect(b).toEqual([1, 2, 3, 'Success']);
  });

  it('동기로 응답하는 상류의 값 10만 개도 스택을 쌓지 않는다', () => {
    const limit = 100_000;
    const { stream, pulls } = makeAsyncThenSync(limit);
    const shared = stream.share();
    const counts = [0, 0];
    const ends: string[] = [];
    for (const index of [0, 1]) {
      shared.subscribe({
        next: () => {
          counts[index] += 1;
        },
        terminate: exit => ends.push(describeExit(exit)),
      });
    }

    expect(() => vi.advanceTimersByTime(10)).not.toThrow();
    expect(counts).toEqual([limit, limit]);
    expect(ends).toEqual(['Success', 'Success']);
    expect(pulls()).toBe(limit + 1);
  });
});

describe('share — 연결 scope의 Exit', () => {
  it('구독자 scope가 Failure로 닫혀도 공유 상류 scope는 Interrupt로 닫힌다', () => {
    const fins: string[] = [];
    const src = Stream.make<never, never, never>((env, sink) => {
      env.scope.addFinalizer(exit => fins.push(describeExit(exit)));
      sink(start(noopTalkback));
    });
    const env = makeRootEnv();
    src.share().run(env, () => {});
    env.scope.close(Exit.fail('boom'));

    expect(fins).toEqual(['Interrupt']);
  });

  const spanned = () => {
    const log = makeSpanLog('t');
    const shared = Stream.fromIterable(naturals()).withSpan('src').share();
    const srcEnds = () =>
      log.spans.filter(s => s.name === 'src').map(s => s.ends);
    return { log, shared, srcEnds };
  };

  it('take(1)로 떠나면 상류 span은 Interrupt로 끝난다', () => {
    // take(n)은 상류에 Cancel을 보내고 떠난다 — 이 경로는 Interrupt를 고정할 뿐이고,
    // 이탈자 Exit 전달은 위 구독자 scope Failure 증인이 문다.
    const first = spanned();
    first.shared
      .take(1)
      .pipe(TracerRef.provide(first.log.tracer))
      .subscribe({});
    expect(first.srcEnds()).toEqual([['Interrupt']]);
  });

  it('단독 raw sink가 throw하면 상류 span은 Interrupt로 끝나고 그 sink는 Failure(UnknownError)를 받는다', () => {
    const second = spanned();
    const solo = recordSignals<number, never>('Push', 'solo-boom');
    second.shared
      .pipe(TracerRef.provide(second.log.tracer))
      .run(makeRootEnv(), solo.sink);
    solo.pull();
    expect(second.srcEnds()).toEqual([['Interrupt']]);
    expect(solo.log).toEqual([
      'Start',
      'Push:0',
      'Terminate:Failure:UE(solo-boom)',
    ]);
  });

  it('단독 구독자의 next가 throw해도 연결은 끊기지 않고 상류의 종료까지 받는다', async () => {
    const captured = captureUnhandled();
    try {
      const log = makeSpanLog('t');
      const seen: Array<number | string> = [];
      Stream.of(1, 2)
        .withSpan('src')
        .share()
        .pipe(TracerRef.provide(log.tracer))
        .subscribe({
          next: v => {
            seen.push(v);
            throw new Error(`solo-boom ${v}`);
          },
          terminate: exit => seen.push(describeExit(exit)),
        });
      expect(seen).toEqual([1, 2, 'Success']);
      expect(log.spans.map(s => s.ends)).toEqual([['Success']]);
      await captured.flush();
      expect(captured.errors).toEqual([
        new Error('solo-boom 1'),
        new Error('solo-boom 2'),
      ]);
    } finally {
      captured.restore();
    }
  });

  it('형제 소비자가 throw해도 다른 형제는 이어 받고 상류 span은 Interrupt로 끝난다', async () => {
    const third = spanned();
    const captured = captureUnhandled();
    try {
      third.shared.pipe(TracerRef.provide(third.log.tracer)).toCallbag()(0, ((
        type: number
      ) => {
        if (type === 1) throw new Error('A-consumer-boom');
      }) as unknown as Callbag<number, unknown>);
      const b: Array<number | string> = [];
      third.shared.take(3).subscribe({
        next: v => b.push(v),
        terminate: exit => b.push(describeExit(exit)),
      });

      expect(b).toEqual([0, 1, 2, 'Success']);
      expect(third.srcEnds()).toEqual([['Interrupt']]);
      await captured.flush();
      // A는 Cancel 뒤 던졌다 — 닫힌 구독자의 throw라 Failure가 아니라 보고다.
      expect(captured.errors).toEqual([new Error('A-consumer-boom')]);
    } finally {
      captured.restore();
    }
  });

  it('상류가 스스로 끝나면 그 Exit으로 연결 scope를 닫는다', () => {
    const fins: string[] = [];
    const src = Stream.make<never, string, never>((env, sink) => {
      env.scope.addFinalizer(exit => fins.push(describeExit(exit)));
      Stream.fail('E').run(env, sink);
    });
    const { exit } = collect(src.share());

    expect(describeExit(exit)).toBe('Failure:E');
    expect(fins).toEqual(['Failure:E']);
  });
});

describe('share — 연결 중 동기 throw', () => {
  it('연결이 동기로 던지면 연결을 되돌리고 그 구독만 실패한다 — 뒤 구독자는 새 연결을 얻는다', async () => {
    let runs = 0;
    const fins: string[] = [];
    const src = Stream.make<string, never, never>((env, sink) => {
      runs += 1;
      if (runs === 1) {
        env.scope.addFinalizer(exit => fins.push(describeExit(exit)));
        throw new Error('connect boom');
      }
      Stream.of('ok').run(env, sink);
    });
    const shared = src.share();
    const connector = recordSignals<string, never>();

    const captured = captureUnhandled();
    try {
      // raw run의 scope는 닫지 않는다 — 롤백이 구독자 scope 종료에 기대지 않는다는 것이 주어다.
      expect(() => shared.run(makeRootEnv(), connector.sink)).toThrow(
        'connect boom'
      );
      // 연결자는 되던짐으로 실패를 안다 — 종료 라운드에서도 받으면 같은 오류를 두 번 본다.
      expect(connector.log).toEqual(['Start']);
      const { exit, values } = collect(shared);

      expect(values).toEqual(['ok']);
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(runs).toBe(2);
      expect(fins).toEqual(['Failure:UE(connect boom)']);
      await captured.flush();
      expect(captured.errors).toEqual([]);
    } finally {
      captured.restore();
    }
  });

  describe('비동기 프레임', () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    /**
     * 첫 run만 동기로 던지는 상류. 이후 연결은 ok 하나를 내고 끝난다. setup throw를 Failure로 접는
     * 소스를 쓰면 연결이 던지지 않아 share의 연결 throw 경로를 지나지 않는다.
     */
    const makeFlaky = () => {
      let attempts = 0;
      const flaky = Stream.make<string, never, never>((env, sink) => {
        attempts += 1;
        if (attempts === 1) throw new Error('async-connect-boom');
        Stream.of('ok').run(env, sink);
      });
      return { shared: flaky.share(), attempts: () => attempts };
    };

    /** 하류 배달이 이음매를 지나는 타이머 프레임. 프레임을 빠져나온 throw는 그 구독의 Failure가 된다. */
    const seamTimer = (ms: number) =>
      Stream.make<void, never, never>((_env, sink) => {
        const seam = makeSeam<void, never>(sink);
        let armed = false;
        sink(
          start(signal => {
            if (signal === TalkbackKind.Cancel) {
              seam.close();
              return;
            }
            if (armed) return;
            armed = true;
            setTimeout(() => {
              seam.push(undefined);
              seam.terminate(Exit.success);
            }, ms);
          })
        );
      });

    const record = (into: string[]) => ({
      next: (v: string) => into.push(v),
      terminate: (exit: Exit<void, unknown>) => into.push(describeExit(exit)),
    });

    // 결과 고정이다 — 롤백과 구독 실패 release가 서로를 이중으로 막아 한쪽만 빼서는 붉지 않는다.
    // 롤백의 증인은 raw run의 scope를 닫지 않는 동기 증인이다.
    it('비동기 프레임에서 연결이 던져도 무관한 뒤 구독자는 값을 받는다', () => {
      const { shared, attempts } = makeFlaky();
      // A의 종료는 이 증인의 주어가 아니다 — 처리자를 달아 그 실패가 보고로 새지 않게만 한다.
      Stream.sleep(5)
        .flatMap(() => shared)
        .subscribe(record([]));
      vi.advanceTimersByTime(5);
      const c: string[] = [];
      shared.subscribe(record(c));

      expect(c).toEqual(['ok', 'Success']);
      expect(attempts()).toBe(2);
    });

    it('비동기 프레임에서 연결이 던지면 그 구독은 Failure(UnknownError)로 끝난다', () => {
      const { shared } = makeFlaky();
      const a: string[] = [];
      // share는 연결 throw를 삼키지 않고 프레임으로 돌려준다 — 그 정산은 프레임의 이음매가 진다.
      seamTimer(5)
        .flatMap(() => shared)
        .subscribe(record(a));
      vi.advanceTimersByTime(5);

      expect(a).toEqual(['Failure:UE(async-connect-boom)']);
    });
  });

  it('연결 중 합류한 구독자는 연결 실패를 Failure(UnknownError)로 받는다', () => {
    let runs = 0;
    const shared = Stream.make<number, never, never>((_env, sink) => {
      runs += 1;
      sink(
        start(signal => {
          if (signal === TalkbackKind.Pull) {
            sink(push(1));
          }
        })
      );
      if (runs === 1) throw new Error('late boom');
    }).share();
    const joiner = recordSignals<number, never>();
    const connectorLog: string[] = [];
    const connector: Sink<number, never> = signal => {
      if (signal.tag === SinkSignalKind.Start) {
        connectorLog.push('Start');
        signal.talkback(TalkbackKind.Pull);
        return;
      }
      if (signal.tag === SinkSignalKind.Push) {
        connectorLog.push(`Push:${signal.value}`);
        shared.run(makeRootEnv(), joiner.sink);
        return;
      }
      connectorLog.push(`Terminate:${describeExit(signal.exit)}`);
    };

    expect(() => shared.run(makeRootEnv(), connector)).toThrow('late boom');
    expect(joiner.log).toEqual(['Start', 'Terminate:Failure:UE(late boom)']);
    // 종료 라운드는 합류자만 끝낸다 — 연결자의 실패는 되던짐 하나로 간다.
    expect(connectorLog).toEqual(['Start', 'Push:1']);

    const next = recordSignals<number, never>(undefined, undefined, {
      onStart: talkback => talkback(TalkbackKind.Pull),
    });
    shared.run(makeRootEnv(), next.sink);
    expect(next.log).toEqual(['Start', 'Push:1']); // 되돌린 뒤의 구독자는 새 연결을 얻는다
    expect(runs).toBe(2);
  });

  it('연결 throw를 되돌릴 때 상류 Cancel도 던지면 원래 오류를 되던지고 Cancel 오류는 보고한다', async () => {
    const shared = Stream.make<number, never, never>((_env, sink) => {
      sink(
        start(signal => {
          if (signal === TalkbackKind.Cancel) throw new Error('cancel boom');
        })
      );
      throw new Error('connect boom');
    }).share();

    const captured = captureUnhandled();
    try {
      expect(() => shared.run(makeRootEnv(), () => {})).toThrow('connect boom');
      await captured.flush();
      expect(captured.errors).toEqual([new Error('cancel boom')]);
    } finally {
      captured.restore();
    }
  });
});

describe('share — 구독자 수명', () => {
  it('닫힌 scope로 구독한 sink의 Pull은 다음 구독자에게 값을 만들지 않는다', () => {
    let runs = 0;
    const shared = Stream.make<string, never, never>((env, sink) => {
      runs += 1;
      Stream.of('v1', 'v2').run(env, sink);
    }).share();
    const closedEnv = makeRootEnv();
    closedEnv.scope.close(Exit.success);

    const z = recordSignals<string, never>(undefined, undefined, {
      onStart: talkback => talkback(TalkbackKind.Pull),
    });
    shared.run(closedEnv, z.sink);
    expect(z.log).toEqual(['Start']); // 닫힌 scope라도 Start는 보낸다 — 획득도 신호도 없다
    expect(runs).toBe(0);

    const b = drive<string, never>();
    shared.run(makeRootEnv(), b.sink);
    expect(runs).toBe(1);
    expect(b.values).toEqual([]);
  });

  it('scope로 해제된 구독자의 늦은 Pull은 inert다', () => {
    let pulls = 0;
    const shared = Stream.make<number, never, never>((_env, sink) => {
      let i = 0;
      sink(
        start(signal => {
          if (signal === TalkbackKind.Cancel) return;
          pulls += 1;
          sink(push(i++));
        })
      );
    }).share();
    const envA = makeRootEnv();
    const a = drive<number, never>();
    const b = drive<number, never>();
    shared.run(envA, a.sink);
    shared.run(makeRootEnv(), b.sink);
    envA.scope.close(Exit.success);
    a.pull();

    expect(b.values).toEqual([]);
    expect(pulls).toBe(0);
  });

  it('상류 종료를 받은 구독자의 늦은 Pull은 다음 연결을 당기지 않는다', () => {
    const pulls: number[] = [];
    const shared = Stream.make<number, never, never>((_env, sink) => {
      const index = pulls.push(0) - 1;
      let i = 0;
      sink(
        start(signal => {
          if (signal === TalkbackKind.Cancel) return;
          pulls[index] += 1;
          if (i < 2) {
            sink(push(++i));
          } else {
            sink(terminate(Exit.success));
          }
        })
      );
    }).share();
    const a = drive<number, never>();
    shared.run(makeRootEnv(), a.sink);
    a.pull();
    a.pull();
    a.pull();
    expect(a.values).toEqual([1, 2]);
    expect(a.exits).toHaveLength(1);

    const b = drive<number, never>();
    shared.run(makeRootEnv(), b.sink);
    a.pull();

    expect(b.values).toEqual([]);
    expect(pulls).toEqual([3, 0]);
  });

  it('구독 배달(Start)이 던지면 유령 구독자가 남지 않는다', () => {
    let connects = 0;
    const fins: string[] = [];
    const shared = Stream.make<number, never, never>((env, sink) => {
      connects += 1;
      env.scope.addFinalizer(exit => fins.push(describeExit(exit)));
      let i = 0;
      sink(
        start(signal => {
          if (signal === TalkbackKind.Pull) {
            sink(push(i++));
          }
        })
      );
    }).share();

    const ghostSeen: number[] = [];
    const ghost: Sink<number, never> = signal => {
      if (signal.tag === SinkSignalKind.Start) throw new Error('start-throw');
      if (signal.tag === SinkSignalKind.Push) {
        ghostSeen.push(signal.value);
      }
    };
    expect(() => shared.run(makeRootEnv(), ghost)).toThrow('start-throw');

    const b = drive<number, never>();
    shared.run(makeRootEnv(), b.sink);
    b.pull();
    b.pull();
    b.cancel();
    expect(ghostSeen).toEqual([]);
    expect(b.values).toEqual([0, 1]);
    expect(fins).toEqual(['Interrupt']); // 유령이 refCount를 붙잡으면 B가 떠나도 상류가 남는다

    const c = recordSignals<number, never>(undefined, undefined, {
      onStart: talkback => talkback(TalkbackKind.Pull),
    });
    shared.run(makeRootEnv(), c.sink);
    expect(c.log).toEqual(['Start', 'Push:0']);
    expect(connects).toBe(2);
  });

  it('구독 배달이 던져 등록을 걷다 상류 Cancel도 던지면 원래 오류를 되던지고 Cancel 오류는 보고한다', async () => {
    const fins: string[] = [];
    const shared = Stream.make<number, never, never>((env, sink) => {
      env.scope.addFinalizer(exit => fins.push(describeExit(exit)));
      sink(
        start(signal => {
          if (signal === TalkbackKind.Cancel) throw new Error('cancel boom');
        })
      );
    }).share();
    const a = drive<number, never>();
    shared.run(makeRootEnv(), a.sink);
    // B의 Start 안에서 A가 떠나 B가 마지막 구독자가 된다 — B의 등록을 걷는 일이 연결을 닫는다.
    const b: Sink<number, never> = signal => {
      if (signal.tag === SinkSignalKind.Start) {
        a.cancel();
        throw new Error('start-throw');
      }
    };

    const captured = captureUnhandled();
    try {
      expect(() => shared.run(makeRootEnv(), b)).toThrow('start-throw');
      expect(fins).toEqual(['Interrupt']);
      await captured.flush();
      expect(captured.errors).toEqual([new Error('cancel boom')]);
    } finally {
      captured.restore();
    }
  });
});

describe('share — fan-out 재검사', () => {
  it('앞 구독자의 Push 처리 중 상류가 끝나면 뒤 raw 구독자는 종료 뒤 값을 받지 않는다', () => {
    const subj = Subject.make<number>();
    const shared = subj.share();
    shared.run(makeRootEnv(), signal => {
      if (signal.tag === SinkSignalKind.Start) {
        signal.talkback(TalkbackKind.Pull);
      }
      if (signal.tag === SinkSignalKind.Push) {
        subj.terminate(Exit.success);
      }
    });
    const b = recordSignals<number, never>();
    shared.run(makeRootEnv(), b.sink);
    subj.push(1);

    expect(b.log).toEqual(['Start', 'Terminate:Success']);
  });

  it('종료 통지 안에서 같은 sink로 재구독한 구독자는 끝난 연결의 남은 라운드 값을 받지 않는다', () => {
    // 등록 키는 sink 함수라 재구독이 목록에 다시 오른다 — 남은 라운드를 막는 것은 연결의 종료 래치다.
    let connects = 0;
    let emit: (value: number) => void = () => {};
    let end: () => void = () => {};
    const hot = Stream.make<number, never, never>((_env, sink) => {
      connects += 1;
      sink(start(noopTalkback));
      emit = value => sink(push(value));
      end = () => sink(terminate(Exit.success));
    }).share();

    hot.run(makeRootEnv(), signal => {
      if (signal.tag === SinkSignalKind.Push) {
        end();
      }
    });
    const log: string[] = [];
    let resubscribed = false;
    const x: Sink<number, never> = signal => {
      if (signal.tag === SinkSignalKind.Start) {
        log.push('Start');
      } else if (signal.tag === SinkSignalKind.Push) {
        log.push(`Push:${signal.value}`);
      } else {
        log.push(`Terminate:${describeExit(signal.exit)}`);
        if (resubscribed) return;
        resubscribed = true;
        hot.run(makeRootEnv(), x);
      }
    };
    hot.run(makeRootEnv(), x);
    emit(1);

    expect(log).toEqual(['Start', 'Terminate:Success', 'Start']);
    expect(connects).toBe(2);
  });

  it('앞 구독자가 뒤 형제를 Cancel하면 뒤 형제는 그 라운드의 값을 받지 않는다', () => {
    const subj = Subject.make<number>();
    const shared = subj.share();
    const b = recordSignals<number, never>();
    shared.run(makeRootEnv(), signal => {
      if (signal.tag === SinkSignalKind.Push) {
        b.cancel();
      }
    });
    shared.run(makeRootEnv(), b.sink);
    subj.push(1);

    expect(b.log).toEqual(['Start']);
  });

  it('종료 라운드 중 Cancel한 형제는 종료를 받지 않는다', () => {
    const shared = Stream.make<never, string, never>((_env, sink) => {
      sink(
        start(signal => {
          if (signal === TalkbackKind.Pull) {
            sink(terminate(Exit.fail('E')));
          }
        })
      );
    }).share();
    const b = recordSignals<never, string>();
    let pullA: () => void = () => {};
    shared.run(makeRootEnv(), signal => {
      if (signal.tag === SinkSignalKind.Start) {
        const talkback = signal.talkback;
        pullA = () => talkback(TalkbackKind.Pull);
      }
      if (signal.tag === SinkSignalKind.Terminate) {
        b.cancel();
      }
    });
    shared.run(makeRootEnv(), b.sink);
    pullA();

    expect(b.log).toEqual(['Start']);
  });
});

describe('share — 상류 종료 뒤 cold 복귀', () => {
  it('실패로 끝난 뒤 늦은 구독자는 실패 replay가 아니라 새 연결을 얻는다', () => {
    let connects = 0;
    const shared = Stream.make<number, string, never>((env, sink) => {
      connects += 1;
      if (connects === 1) {
        Stream.fail('E1').run(env, sink);
      } else {
        Stream.of(1).run(env, sink);
      }
    }).share();

    const first = collect(shared);
    expect(describeExit(first.exit)).toBe('Failure:E1');
    const late = collect(shared);
    expect(late.values).toEqual([1]);
    expect(describeExit(late.exit)).toBe('Success');
    expect(connects).toBe(2);
  });

  it('종료 통지 안에서 재구독하면 새 연결을 얻고 옛 연결 scope는 그 통지가 끝난 뒤 닫힌다', () => {
    const log: string[] = [];
    let attempt = 0;
    const shared = Stream.make<string, string, never>((env, sink) => {
      const n = ++attempt;
      log.push(`subscribe#${n}`);
      env.scope.addFinalizer(exit => log.push(`finalize#${n}:${exit._tag}`));
      let i = 0;
      let closed = false;
      sink(
        start(signal => {
          if (closed) return;
          if (signal === TalkbackKind.Cancel) {
            closed = true;
            return;
          }
          if (n === 1 && i === 1) {
            closed = true;
            sink(terminate(Exit.fail('E1')));
            return;
          }
          if (i === 2) {
            closed = true;
            sink(terminate(Exit.success));
            return;
          }
          sink(push(`${n}:${i++}`));
        })
      );
    }).share();

    let retried = false;
    const subscribeA = (): void => {
      shared.subscribe({
        next: v => log.push(`A next ${v}`),
        terminate: exit => {
          log.push(`A term ${describeExit(exit)}`);
          if (retried) return;
          retried = true;
          log.push('A retry');
          subscribeA();
        },
      });
    };
    subscribeA();
    shared.subscribe({
      next: v => log.push(`L next ${v}`),
      terminate: exit => log.push(`L term ${describeExit(exit)}`),
    });

    expect(log).toEqual([
      'subscribe#1',
      'A next 1:0',
      'A term Failure:E1',
      'A retry',
      'subscribe#2',
      'A next 2:0',
      'A next 2:1',
      'A term Success',
      'finalize#2:Success',
      'finalize#1:Failure',
      'subscribe#3',
      'L next 3:0',
      'L next 3:1',
      'L term Success',
      'finalize#3:Success',
    ]);
  });

  describe('종료 통지 안의 raw 재구독', () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    // raw sink는 종료 뒤 신호를 스스로 거르지 않아 종료 라운드의 목록 처리가 그대로 드러난다.
    const responders: Array<[string, (emit: () => void) => void]> = [
      ['동기', emit => emit()],
      ['비동기', emit => setTimeout(emit, 1)],
    ];

    it.each(responders)(
      '%s 상류 — 새 연결의 값은 새 구독자만 받고 옛 구독자는 종료 뒤 아무것도 받지 않는다',
      (_name, respond) => {
        let connects = 0;
        const shared = Stream.make<number, never, never>((_env, sink) => {
          const n = ++connects;
          sink(
            start(signal => {
              if (signal !== TalkbackKind.Pull) return;
              if (n === 1) {
                sink(terminate(Exit.success));
                return;
              }
              respond(() => sink(push(2)));
            })
          );
        }).share();

        const next = recordSignals<number, never>(undefined, undefined, {
          onStart: talkback => talkback(TalkbackKind.Pull),
        });
        const oldLog: string[] = [];
        const old: Sink<number, never> = signal => {
          if (signal.tag === SinkSignalKind.Start) {
            oldLog.push('Start');
            signal.talkback(TalkbackKind.Pull);
            return;
          }
          if (signal.tag === SinkSignalKind.Push) {
            oldLog.push(`Push:${signal.value}`);
            return;
          }
          oldLog.push(`Terminate:${describeExit(signal.exit)}`);
          shared.run(makeRootEnv(), next.sink);
        };
        shared.run(makeRootEnv(), old);
        vi.advanceTimersByTime(5);

        expect(oldLog).toEqual(['Start', 'Terminate:Success']);
        expect(next.log).toEqual(['Start', 'Push:2']);
        expect(connects).toBe(2);
      }
    );
  });
});

describe('share — 자가구동 드라이버 위 형제 throw', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const drivers: Array<[string, () => Stream<number, never, never>]> = [
    ['flatMap', () => Stream.interval(10).flatMap(v => Stream.of(v))],
    ['concatMap', () => Stream.interval(10).concatMap(v => Stream.of(v))],
    ['switchMap', () => Stream.interval(10).switchMap(v => Stream.of(v))],
    ['merge', () => Stream.merge(Stream.interval(10))],
    ['concat', () => Stream.concat(Stream.interval(10))],
    [
      'zip',
      () =>
        Stream.zip(Stream.interval(10), Stream.interval(10)).map(([v]) => v),
    ],
    // 두 멤버 combine은 갱신마다 내므로 틱당 두 값이 된다 — 한 멤버로 드라이버만 세운다.
    ['combine', () => Stream.combine(Stream.interval(10)).map(([v]) => v)],
    ['concurrent(2)', () => Stream.interval(10).concurrent(2)],
  ];

  it.each(drivers)(
    '%s — 형제 toCallbag 소비자가 던져도 subscribe 형제는 열 값을 끝까지 받는다',
    async (_name, make) => {
      const shared = make().share();
      const b: number[] = [];
      const bExits: string[] = [];
      const captured = captureUnhandled();
      try {
        const disposeB = shared.subscribe({
          next: v => b.push(v),
          terminate: exit => bExits.push(describeExit(exit)),
        });
        let received = 0;
        shared.toCallbag()(0, ((type: number) => {
          if (type !== 1) return;
          received += 1;
          if (received === 2) throw new Error('A-consumer-boom');
        }) as unknown as Callbag<number, unknown>);
        vi.advanceTimersByTime(100);

        expect(b).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
        expect(bExits).toEqual([]);
        await captured.flush();
        // A는 guardDelivery로 먼저 떠났다 — 닫힌 구독자의 throw는 드라이버가 아니라 훅이 받는다.
        expect(captured.errors).toEqual([new Error('A-consumer-boom')]);
        disposeB();
      } finally {
        captured.restore();
      }
    }
  );
});

/**
 * 타입 음성 단언 — share는 R=never만 받는다. @ts-expect-error 유효성은 tsconfig include(= src
 * 전체, 테스트 포함)를 도는 tsc --noEmit이 검사한다 — 게이트가 풀리면 미사용 디렉티브로 붉는다.
 * 여기 호출은 실행하지 않는다.
 */
function _typeOnlyNegativeAssertions() {
  const Cfg = createContext('Cfg')<string>();
  const needsCfg = Stream.fromEffect(Effect.context(Cfg));
  // @ts-expect-error share는 R=never만 받는다 — DI는 share 앞에서 해소한다
  needsCfg.share();
  // @ts-expect-error share는 R=never만 받는다 — DI는 share 앞에서 해소한다
  needsCfg.pipe(Stream.share());
}
void _typeOnlyNegativeAssertions;
