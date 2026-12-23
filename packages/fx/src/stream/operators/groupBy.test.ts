import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vite-plus/test';

import { createContext } from '@/core/context';
import { makeRootEnv } from '@/core/env';
import { Exit } from '@/core/exit';
import { Stream } from '@/stream';
import type { Group } from '@/stream/operators';
import { start } from '@/stream/sink-signal';
import { Subject } from '@/stream/subject';
import { type Sink, SinkSignalKind, TalkbackKind } from '@/stream/types';
import {
  captureUnhandled,
  collect,
  defectOf,
  drive,
  manualSource,
  naturals,
  recordSignals,
  watchRelease,
} from '@/test-utils';

const parity = (v: number) => v % 2;
type Parity = Group<number, number, never>;

describe('groupBy — 수요', () => {
  it('첫 Pull 전에는 상류를 당기지 않고, 그 뒤는 하류 Pull과 무관하게 끝까지 구동한다', () => {
    const keys: number[] = [];
    const d = drive<Parity, never>();
    Stream.of(1, 2, 3)
      .groupBy(v => {
        keys.push(v);
        return parity(v);
      })
      .run(makeRootEnv(), d.sink);
    expect(keys).toEqual([]);
    d.pull();
    expect(keys).toEqual([1, 2, 3]);
    expect(d.values.map(g => g.key)).toEqual([1, 0]);
    expect(d.exits).toEqual([Exit.success]);
  });

  it('동기 값 10만 개도 스택을 쌓지 않는다', () => {
    const { values } = collect(
      naturals()
        .take(100_000)
        .groupBy(parity)
        .flatMap(({ stream }) => stream.scan(n => n + 1, 0))
    );
    expect(values).toHaveLength(100_000);
    expect(values[values.length - 1]).toBe(50_000);
  });

  it('배달을 관통한 throw로 멈춘 구동은 다음 하류 Pull이 잇는다', () => {
    const r = recordSignals<Parity>('Push');
    const keys: number[] = [];
    naturals()
      .take(3)
      .groupBy(v => {
        keys.push(v);
        return v;
      })
      .run(makeRootEnv(), r.sink);
    expect(() => r.pull()).toThrow('raw-boom');
    expect(keys).toEqual([0]);
    expect(() => r.pull()).toThrow('raw-boom');
    expect(keys).toEqual([0, 1]);
  });
});

describe('groupBy — 상류의 수명', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('상류는 자기 scope에 서서, 하류 scope가 닫혀도 듣는 그룹이 있으면 살아 있다', () => {
    const released: string[] = [];
    const seen: number[] = [];
    let leaveGroup = () => {};
    const dispose = watchRelease(Stream.interval(10), released)
      .groupBy(() => 'k')
      .subscribe(({ stream }) => {
        leaveGroup = stream.subscribe(v => seen.push(v));
      });
    vi.advanceTimersByTime(10);
    dispose();
    vi.advanceTimersByTime(20);
    expect(seen).toEqual([0, 1, 2]);
    expect(released).toEqual([]);

    leaveGroup();
    expect(released).toEqual(['Interrupt']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('Cancel 없이 하류 scope만 닫혀도 듣는 그룹이 없으면 상류를 끊는다', () => {
    const released: string[] = [];
    const env = makeRootEnv();
    const d = drive<Group<string, number, never>, never>();
    watchRelease(Stream.interval(10), released)
      .groupBy(() => 'k')
      .run(env, d.sink);
    d.pull();
    vi.advanceTimersByTime(10);
    env.scope.close(Exit.success);
    expect(released).toEqual(['Interrupt']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('닫힌 scope로 구독하면 Start만 보내고 상류를 열지 않는다', () => {
    const env = makeRootEnv();
    env.scope.close(Exit.interrupt);
    let runs = 0;
    const r = recordSignals<Parity>();
    Stream.defer(() => {
      runs += 1;
      return Stream.of(1);
    })
      .groupBy(parity)
      .run(env, r.sink);
    r.pull();
    expect(r.log).toEqual(['Start']);
    expect(runs).toBe(0);
  });

  it('상류가 끝나면 그 Exit으로 상류 scope를 닫는다', () => {
    const released: string[] = [];
    collect(watchRelease(Stream.of(1), released).groupBy(parity));
    collect(
      watchRelease(
        Stream.fail('E') as Stream<number, string, never>,
        released
      ).groupBy(parity)
    );
    expect(released).toEqual(['Success', 'Failure']);
  });

  it('하류가 떠난 뒤 도착한 상류 Start에는 Cancel을 보낸다', () => {
    const signals: TalkbackKind[] = [];
    let sink: Sink<number, never> = () => {};
    const d = drive<Parity, never>();
    Stream.make<number, never, never>((_env, s) => {
      sink = s;
    })
      .groupBy(parity)
      .run(makeRootEnv(), d.sink);
    d.pull();
    d.cancel();
    sink(start(signal => signals.push(signal)));
    expect(signals).toEqual([TalkbackKind.Cancel]);
  });

  it('늦게 온 상류 Start는 앞서 온 하류 Pull을 잇는다', () => {
    const signals: TalkbackKind[] = [];
    let sink: Sink<number, never> = () => {};
    const d = drive<Parity, never>();
    Stream.make<number, never, never>((_env, s) => {
      sink = s;
    })
      .groupBy(parity)
      .run(makeRootEnv(), d.sink);
    d.pull();
    sink(start(signal => signals.push(signal)));
    expect(signals).toEqual([TalkbackKind.Pull]);
  });

  it('상류 Cancel이 던지면 보고하고, dispose는 던지지 않는다', async () => {
    const captured = captureUnhandled();
    try {
      const boom = new Error('cancel boom');
      const dispose = Stream.make<number, never, never>((_env, sink) => {
        sink(
          start(signal => {
            if (signal === TalkbackKind.Cancel) throw boom;
          })
        );
      })
        .groupBy(parity)
        .subscribe({});
      expect(dispose).not.toThrow();
      await captured.flush();
      expect(captured.errors).toEqual([boom]);
    } finally {
      captured.restore();
    }
  });

  it('하류가 떠난 뒤 마지막 그룹 구독자가 던져 빠지면 상류를 끊는다', () => {
    const source = manualSource<number>();
    const env = makeRootEnv();
    const throwing: Sink<number, never> = signal => {
      if (signal.tag === SinkSignalKind.Push && signal.value === 3) {
        throw new Error('group sink boom');
      }
    };
    const dispose = source.stream
      .groupBy(parity)
      .subscribe(({ stream }) => stream.run(env, throwing));
    source.push(1);
    dispose();
    expect(source.closed).toBe(false);
    source.push(3);
    expect(source.closed).toBe(true);
  });
});

describe('groupBy — key 콜백', () => {
  it('throw는 Failure(UnknownError)로 듣는 그룹과 하류에 같은 원인을 싣고 상류를 끊는다', () => {
    const boom = new Error('key boom');
    const source = manualSource<number>();
    const exits: Array<Exit<void, unknown>> = [];
    source.stream
      .groupBy(v => {
        if (v < 0) throw boom;
        return parity(v);
      })
      .subscribe({
        next: ({ stream }) =>
          void stream.subscribe({ terminate: exit => exits.push(exit) }),
        terminate: exit => exits.push(exit),
      });
    source.push(1);
    source.push(-1);
    expect(exits.map(defectOf)).toEqual([boom, boom]);
    expect(source.closed).toBe(true);
  });

  it('key가 구독을 끊으면 새 그룹을 내지 않는다', () => {
    const subject = Subject.make<number>();
    const keys: number[] = [];
    const dispose: () => void = subject
      .groupBy(v => {
        if (v === 2) dispose();
        return v;
      })
      .subscribe(({ key }) => keys.push(key));
    [1, 2, 3].forEach(v => subject.push(v));
    expect(keys).toEqual([1]);
    expect(subject.observed).toBe(false);
  });

  it('key가 구독을 끊은 뒤 던진 오류는 보고한다', async () => {
    const captured = captureUnhandled();
    try {
      const subject = Subject.make<number>();
      const boom = new Error('late key boom');
      const dispose: () => void = subject
        .groupBy(() => {
          dispose();
          throw boom;
        })
        .subscribe({});
      subject.push(1);
      await captured.flush();
      expect(captured.errors).toEqual([boom]);
    } finally {
      captured.restore();
    }
  });

  it('key가 상류를 끝내면 완료만 나가고 그 값의 그룹은 나가지 않는다', () => {
    const subject = Subject.make<number>();
    const r = recordSignals<Parity>();
    subject
      .groupBy(v => {
        subject.terminate(Exit.success);
        return v;
      })
      .run(makeRootEnv(), r.sink);
    r.pull();
    subject.push(1);
    expect(r.log).toEqual(['Start', 'Terminate:Success']);
  });
});

describe('groupBy — 그룹', () => {
  it('한 그룹을 여럿이 들어도 마지막이 떠날 때까지 상류를 붙든다', () => {
    const subject = Subject.make<number>();
    const groups: Parity[] = [];
    const dispose = subject.groupBy(parity).subscribe(g => groups.push(g));
    subject.push(1);
    const seen: Array<[string, number]> = [];
    const [first] = groups;
    const leaveA = first.stream.subscribe(v => seen.push(['a', v]));
    const leaveB = first.stream.subscribe(v => seen.push(['b', v]));
    dispose();
    leaveA();
    subject.push(3);
    expect(seen).toEqual([['b', 3]]);
    leaveB();
    expect(subject.observed).toBe(false);
  });

  it('떠난 하류에는 남은 그룹이 살아 있어도 새 그룹도 종료도 보내지 않는다', () => {
    const subject = Subject.make<number>();
    const seen: number[] = [];
    const r = recordSignals<Parity>(undefined, undefined, {
      onPush: ({ stream }) => void stream.subscribe(v => seen.push(v)),
    });
    subject.groupBy(parity).run(makeRootEnv(), r.sink);
    r.pull();
    subject.push(1);
    r.cancel();
    [2, 3].forEach(v => subject.push(v));
    subject.terminate(Exit.success);
    expect(seen).toEqual([1, 3]);
    expect(r.log).toEqual(['Start', 'Push:[object Object]']);
  });

  it('떠난 하류에는 남은 그룹이 살아 있어도 새 그룹도 종료도 보내지 않는다', () => {
    const subject = Subject.make<number>();
    const seen: number[] = [];
    const r = recordSignals<Parity>(undefined, undefined, {
      onPush: ({ stream }) => void stream.subscribe(v => seen.push(v)),
    });
    subject.groupBy(parity).run(makeRootEnv(), r.sink);
    r.pull();
    subject.push(1);
    r.cancel();
    [2, 3].forEach(v => subject.push(v));
    subject.terminate(Exit.success);
    expect(seen).toEqual([1, 3]);
    expect(r.log).toEqual(['Start', 'Push:[object Object]']);
  });

  it('하류가 살아 있으면 그룹 구독자가 모두 떠나도 상류를 끊지 않고, 같은 키의 그룹을 다시 내지 않는다', () => {
    const subject = Subject.make<number>();
    const keys: number[] = [];
    subject.groupBy(parity).subscribe(({ key, stream }) => {
      keys.push(key);
      stream.subscribe({})();
    });
    [1, 3, 2].forEach(v => subject.push(v));
    expect(keys).toEqual([1, 0]);
    expect(subject.observed).toBe(true);
  });

  it('상류의 요구 서비스를 바깥에서 준다', () => {
    const Base = createContext('Base')<number>();
    const stream = Stream.context(Base)
      .flatMap(base => Stream.of(base, base + 1))
      .groupBy(parity)
      .map(({ key }) => key);
    expect(collect(stream.pipe(Base.provide(4))).values).toEqual([0, 1]);
  });
});
