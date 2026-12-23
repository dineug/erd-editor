import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vite-plus/test';

import { makeRootEnv } from '@/core/env';
import { Exit, type UnknownError } from '@/core/exit';
import { Stream } from '@/stream';
import { noopTalkback } from '@/stream/sink-signal';
import type { Sink, SinkSignal, Talkback } from '@/stream/types';
import { SinkSignalKind, TalkbackKind } from '@/stream/types';
import {
  captureUnhandled,
  defectiveInners,
  defectOf,
  drive,
  throwingIterable,
  watchRelease,
} from '@/test-utils';

type ProbeMode = 'push' | 'all' | 'cancel-then-throw' | 'pull-then-throw';

/** Start 뒤 배달을 기록하고 mode가 정한 신호에서 던지는 sink — 타이머 콜백 프레임의 하류 이음매를 시험한다. */
const throwingProbe = <A>(mode: ProbeMode) => {
  const pushBoom = new Error('consumer boom');
  const terminateBoom = new Error('terminate boom');
  const signals: Array<SinkSignal<A, never>> = [];
  let talkback: Talkback = noopTalkback;
  const sink: Sink<A, never> = signal => {
    if (signal.tag === SinkSignalKind.Start) {
      talkback = signal.talkback;
      return;
    }
    signals.push(signal);
    if (mode === 'cancel-then-throw') {
      talkback(TalkbackKind.Cancel);
      throw pushBoom;
    }
    if (mode === 'pull-then-throw' && signal.tag === SinkSignalKind.Push) {
      talkback(TalkbackKind.Pull);
    }
    if (signal.tag === SinkSignalKind.Push) throw pushBoom;
    if (mode === 'all') throw terminateBoom;
  };
  return {
    sink,
    signals,
    pushBoom,
    terminateBoom,
    pull: () => talkback(TalkbackKind.Pull),
  };
};

/** 신호를 읽기 쉬운 꼬리표로 — Push는 값, Terminate는 Exit 태그. */
const signalLabel = <A, E>(signal: SinkSignal<A, E>): string =>
  signal.tag === SinkSignalKind.Start
    ? 'start'
    : signal.tag === SinkSignalKind.Push
      ? `push:${String(signal.value)}`
      : `terminate:${signal.exit._tag}`;

/** Terminate 신호의 Exit. 다른 신호면 undefined다. */
const exitOf = <A, E>(
  signal: SinkSignal<A, E> | undefined
): Exit<void, E | UnknownError> | undefined =>
  signal?.tag === SinkSignalKind.Terminate ? signal.exit : undefined;

/** 같은 이음매 계약을 지는 타이머 소스 — 행마다 호출 때 새 Stream을 짓는다. */
const timerSources = [
  ['interval', (): Stream<unknown, never, never> => Stream.interval(100)],
  ['sleep', (): Stream<unknown, never, never> => Stream.sleep(100)],
] as const;

describe('타이머 소스', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('sleep은 ms 후 한 번 emit하고 Success로 완료', () => {
    const d = drive<void, never>();
    Stream.sleep(100).run(makeRootEnv(), d.sink);

    d.pull(); // 무장
    expect(d.values).toEqual([]);
    expect(d.exits).toEqual([]);

    vi.advanceTimersByTime(100);
    expect(d.values).toEqual([undefined]);
    expect(d.exits).toHaveLength(1);
    expect(Exit.isSuccess(d.exits[0])).toBe(true);
  });

  it('sleep은 pull 전엔 타이머를 무장하지 않는다', () => {
    const d = drive<void, never>();
    Stream.sleep(100).run(makeRootEnv(), d.sink);

    expect(vi.getTimerCount()).toBe(0);
    d.pull();
    expect(vi.getTimerCount()).toBe(1);
  });

  it('sleep cancel-before-fire → clearTimeout, emit 없음', () => {
    const d = drive<void, never>();
    Stream.sleep(100).run(makeRootEnv(), d.sink);

    d.pull();
    expect(vi.getTimerCount()).toBe(1);
    d.cancel();
    expect(vi.getTimerCount()).toBe(0);

    vi.advanceTimersByTime(1000);
    expect(d.values).toEqual([]);
    expect(d.exits).toEqual([]);
  });

  it('interval lockstep: 재-pull 없이 시간만 흘려도 tick은 최대 1회(overrun 없음)', () => {
    const d = drive<number, never>();
    Stream.interval(100).run(makeRootEnv(), d.sink);

    d.pull(); // tick 0 무장
    vi.advanceTimersByTime(500); // 5배 흘려도 1회만
    expect(d.values).toEqual([0]);
  });

  it('interval gapless: pull→advance 사이클로 0,1,2 누락 없이', () => {
    const d = drive<number, never>();
    Stream.interval(100).run(makeRootEnv(), d.sink);

    d.pull();
    vi.advanceTimersByTime(100);
    expect(d.values).toEqual([0]);

    d.pull();
    vi.advanceTimersByTime(100);
    expect(d.values).toEqual([0, 1]);

    d.pull();
    vi.advanceTimersByTime(100);
    expect(d.values).toEqual([0, 1, 2]);

    // 스스로 완료하지 않음
    expect(d.exits).toEqual([]);
  });

  it('interval never-pulled → 무장된 타이머 0', () => {
    const d = drive<number, never>();
    Stream.interval(100).run(makeRootEnv(), d.sink);

    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(1000);
    expect(d.values).toEqual([]);
  });

  it('interval scope.close가 대기 중 타이머를 정리', () => {
    const env = makeRootEnv();
    const d = drive<number, never>();
    Stream.interval(100).run(env, d.sink);

    d.pull();
    expect(vi.getTimerCount()).toBe(1);

    env.scope.close({ _tag: 'Interrupt' });
    expect(vi.getTimerCount()).toBe(0);

    vi.advanceTimersByTime(1000);
    expect(d.values).toEqual([]);
  });

  it('interval cancel(talkback(2))가 무장된 타이머를 정리하고 멱등', () => {
    const d = drive<number, never>();
    Stream.interval(100).run(makeRootEnv(), d.sink);

    d.pull(); // tick 0 무장
    expect(vi.getTimerCount()).toBe(1);

    d.cancel(); // talkback(2) — load-bearing: clearTimeout 누락 시 1로 남음
    expect(vi.getTimerCount()).toBe(0);

    d.cancel(); // 멱등 — 추가 cancel 무시
    expect(vi.getTimerCount()).toBe(0);

    vi.advanceTimersByTime(1000);
    expect(d.values).toEqual([]);
    expect(d.exits).toEqual([]); // 떠난 consumer에게 sink(2) 역전송 없음
  });

  it('interval: 틱 발화 후 scope.close되면 stale pull이 새 타이머를 무장하지 못한다', () => {
    const env = makeRootEnv();
    const d = drive<number, never>();
    Stream.interval(100).run(env, d.sink);

    d.pull(); // tick 0 무장
    vi.advanceTimersByTime(100); // 발화 → value 0, armed=false, id=undefined
    expect(d.values).toEqual([0]);
    expect(vi.getTimerCount()).toBe(0);

    // 느린 consumer가 re-pull하기 전 터미널이 scope를 닫는다.
    env.scope.close({ _tag: 'Interrupt' });

    // 닫힌 뒤 도착한 stale pull은 inert여야 한다(새 타이머 무장 금지, 늦은 sink(1) 없음).
    d.pull();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(1000);
    expect(d.values).toEqual([0]);
    expect(d.exits).toEqual([]);
  });

  it('interval 틱의 하류 throw는 살아 있는 구독을 Failure(UnknownError)로 한 번 끝내고 다시 무장하지 않는다', () => {
    const probe = throwingProbe<number>('push');
    Stream.interval(100).run(makeRootEnv(), probe.sink);

    probe.pull();
    expect(() => vi.advanceTimersByTime(100)).not.toThrow();
    expect(probe.signals.map(signalLabel)).toEqual([
      'push:0',
      'terminate:Failure',
    ]);
    expect(defectOf(exitOf(probe.signals[1]))).toBe(probe.pushBoom);

    probe.pull(); // 이음매가 정산하며 닫았다 — 다음 pull은 무장하지 않는다
    expect(vi.getTimerCount()).toBe(0);
  });

  it('sleep 발화의 하류 throw는 Failure(UnknownError)로 끝나고 Success를 지어내지 않는다', () => {
    const probe = throwingProbe<void>('push');
    Stream.sleep(100).run(makeRootEnv(), probe.sink);

    probe.pull();
    expect(() => vi.advanceTimersByTime(100)).not.toThrow();
    expect(probe.signals.map(signalLabel)).toEqual([
      'push:undefined',
      'terminate:Failure',
    ]);
    expect(defectOf(exitOf(probe.signals[1]))).toBe(probe.pushBoom);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(timerSources)(
    '%s: 배달 중 하류가 Cancel한 뒤 던지면 종료를 지어내지 않고 그 throw를 보고한다',
    async (_name, make) => {
      const captured = captureUnhandled();
      try {
        const probe = throwingProbe<unknown>('cancel-then-throw');
        make().run(makeRootEnv(), probe.sink);

        probe.pull();
        expect(() => vi.advanceTimersByTime(100)).not.toThrow();
        expect(probe.signals.map(signalLabel)).toHaveLength(1);
        expect(probe.signals[0].tag).toBe(SinkSignalKind.Push);
        expect(vi.getTimerCount()).toBe(0);

        await captured.flush();
        expect(captured.errors).toEqual([probe.pushBoom]);
      } finally {
        captured.restore();
      }
    }
  );

  it.each(timerSources)(
    '%s: Failure 정산 배달마저 던지면 그 throw를 보고한다',
    async (_name, make) => {
      const captured = captureUnhandled();
      try {
        const probe = throwingProbe<unknown>('all');
        make().run(makeRootEnv(), probe.sink);

        probe.pull();
        expect(() => vi.advanceTimersByTime(100)).not.toThrow();
        expect(probe.signals.map(signal => signal.tag)).toEqual([
          SinkSignalKind.Push,
          SinkSignalKind.Terminate,
        ]);
        expect(defectOf(exitOf(probe.signals[1]))).toBe(probe.pushBoom);
        expect(vi.getTimerCount()).toBe(0);

        await captured.flush();
        expect(captured.errors).toEqual([probe.terminateBoom]);
      } finally {
        captured.restore();
      }
    }
  );

  it.each(timerSources)(
    '%s: 배달 중 하류가 Pull한 뒤 던지면 Failure로 끝나고 scope를 닫지 않아도 타이머가 남지 않는다',
    (_name, make) => {
      const probe = throwingProbe<unknown>('pull-then-throw');
      make().run(makeRootEnv(), probe.sink); // 이 sink는 scope를 닫지 않는다 — 백스톱이 돌지 않는다

      probe.pull();
      expect(() => vi.advanceTimersByTime(100)).not.toThrow();
      expect(probe.signals.map(signal => signal.tag)).toEqual([
        SinkSignalKind.Push,
        SinkSignalKind.Terminate,
      ]);
      expect(defectOf(exitOf(probe.signals[1]))).toBe(probe.pushBoom);
      expect(vi.getTimerCount()).toBe(0);

      vi.advanceTimersByTime(1000);
      expect(probe.signals).toHaveLength(2);
    }
  );

  it.each(defectiveInners)(
    'interval 틱이 연 파이프라인 결함(%s)은 구독을 Failure(UnknownError)로 끝내고 root scope를 닫는다',
    (_name, inner) => {
      const boom = new Error('inner boom');
      const released: string[] = [];
      const exits: Array<Exit<void, unknown>> = [];
      watchRelease(
        Stream.interval(100).flatMap(() => inner(boom)),
        released
      ).subscribe({ terminate: exit => exits.push(exit) });

      expect(() => vi.advanceTimersByTime(100)).not.toThrow();
      expect(exits).toHaveLength(1);
      expect(defectOf(exits[0])).toBe(boom);
      expect(released).toEqual(['Failure']);
      expect(vi.getTimerCount()).toBe(0);
    }
  );

  it.each([
    [
      'setup',
      (boom: Error) =>
        Stream.of(1).pipe(
          Stream.operator<number, number>(() => {
            throw boom;
          })
        ),
    ],
    ['Pull', (boom: Error) => Stream.fromIterable(throwingIterable(boom))],
  ] as const)(
    'sleep 발화가 연 inner의 %s 결함도 같은 Failure로 끝난다',
    (_name, inner) => {
      const boom = new Error('inner boom');
      const released: string[] = [];
      const exits: Array<Exit<void, unknown>> = [];
      watchRelease(
        Stream.sleep(100).flatMap(() => inner(boom)),
        released
      ).subscribe({ terminate: exit => exits.push(exit) });

      expect(() => vi.advanceTimersByTime(100)).not.toThrow();
      expect(exits).toHaveLength(1);
      expect(defectOf(exits[0])).toBe(boom);
      expect(released).toEqual(['Failure']);
    }
  );

  it('sleep scope.close가 대기 중 타이머를 정리', () => {
    const env = makeRootEnv();
    const d = drive<void, never>();
    Stream.sleep(100).run(env, d.sink);

    d.pull();
    expect(vi.getTimerCount()).toBe(1);

    env.scope.close({ _tag: 'Interrupt' });
    expect(vi.getTimerCount()).toBe(0);

    vi.advanceTimersByTime(1000);
    expect(d.values).toEqual([]);
    expect(d.exits).toEqual([]);
  });

  it('sleep: scope.close 뒤 도착한 stale pull은 타이머를 무장하지 않고 신호를 내지 않는다', () => {
    const env = makeRootEnv();
    const d = drive<void, never>();
    Stream.sleep(100).run(env, d.sink);

    env.scope.close(Exit.interrupt);
    d.pull(); // 느린 consumer의 늦은 pull
    expect(vi.getTimerCount()).toBe(0);

    vi.advanceTimersByTime(1000);
    expect(d.values).toEqual([]);
    expect(d.exits).toEqual([]);
  });

  it.each(timerSources)(
    '이미 닫힌 scope로 run한 %s는 Start만 보내고 타이머를 무장하지 않는다',
    (_name, make) => {
      const env = makeRootEnv();
      env.scope.close(Exit.success);
      const d = drive<unknown, never>();
      const signals: string[] = [];
      make().run(env, signal => {
        signals.push(signalLabel(signal));
        d.sink(signal);
      });

      d.pull();
      expect(vi.getTimerCount()).toBe(0);
      vi.advanceTimersByTime(1000);
      expect(signals).toEqual(['start']);
      expect(d.values).toEqual([]);
      expect(d.exits).toEqual([]);
    }
  );
});
