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
import { Stream } from '@/stream';
import { SinkSignalKind, TalkbackKind } from '@/stream/types';
import {
  captureUnhandled,
  collect,
  describeExit,
  drive,
  messagesOf,
  recordSignals,
} from '@/test-utils';

/** push와 해제 횟수를 밖에서 쥐는 콜백 API. */
const callbackApi = (
  options: { onRegister?: () => void; onRelease?: () => void } = {}
) => {
  const counts = { registers: 0, releases: 0 };
  let current: (value: number) => void = () => {};
  const stream = Stream.fromCallback<number>(push => {
    counts.registers += 1;
    current = push;
    options.onRegister?.();
    return () => {
      counts.releases += 1;
      options.onRelease?.();
    };
  });
  return { stream, counts, push: (value: number) => current(value) };
};

/** 값의 타입은 명시하고 오류 채널은 비어 있다 — 결함은 E 밖의 UnknownError로만 온다. */
function _typeWitnesses() {
  const s: Stream<number, never, never> = Stream.fromCallback<number>(() => {});
  // @ts-expect-error — 해제 자리에 함수가 아닌 값을 돌려주지 못한다
  Stream.fromCallback<number>(() => 1);
  void s;
}
void _typeWitnesses;

describe('fromCallback', () => {
  let captured: ReturnType<typeof captureUnhandled>;
  beforeEach(() => {
    captured = captureUnhandled();
  });
  afterEach(() => captured.restore());

  it('구독마다 등록하고, 그 구독의 해지가 그 등록만 한 번 푼다', () => {
    const listeners = new Set<(value: number) => void>();
    const stream = Stream.fromCallback<number>(push => {
      const listener = (value: number) => push(value);
      listeners.add(listener);
      return () => void listeners.delete(listener);
    });
    expect(listeners.size).toBe(0); // cold — 구독 전에는 등록하지 않는다

    const a: number[] = [];
    const b: number[] = [];
    const leaveA = stream.subscribe(v => a.push(v));
    const leaveB = stream.subscribe(v => b.push(v));
    expect(listeners.size).toBe(2);
    listeners.forEach(listener => listener(1));
    leaveA();
    listeners.forEach(listener => listener(2));
    leaveB();
    expect(listeners.size).toBe(0);
    expect(a).toEqual([1]);
    expect(b).toEqual([1, 2]);
  });

  it('Pull은 무시하고 값을 부르는 즉시 보내며 스스로 끝나지 않는다', () => {
    const api = callbackApi();
    const d = drive<number, never>();
    api.stream.run(makeRootEnv(), d.sink);
    d.pull();
    expect(d.values).toEqual([]);
    api.push(1);
    api.push(2);
    expect(d.values).toEqual([1, 2]);
    expect(d.exits).toEqual([]);
  });

  it('등록 중에 민 값은 Start 뒤에 순서대로 온다', () => {
    const r = recordSignals<number, never>();
    Stream.fromCallback<number>(push => {
      push(1);
      push(2);
    }).run(makeRootEnv(), r.sink);
    expect(r.log).toEqual(['Start', 'Push:1', 'Push:2']);
  });

  it('해제 함수를 돌려주지 않아도 된다', async () => {
    let late: (value: number) => void = () => {};
    const seen: number[] = [];
    const leave = Stream.fromCallback<number>(push => {
      late = push;
    }).subscribe(v => seen.push(v));
    late(1);
    leave();
    late(2);
    expect(seen).toEqual([1]);
    await captured.flush();
    expect(captured.errors).toEqual([]);
  });

  it('Cancel 뒤 scope가 닫혀도, scope만 닫혀도 해제는 한 번이다', () => {
    const cancelled = callbackApi();
    const env = makeRootEnv();
    const d = drive<number, never>();
    cancelled.stream.run(env, d.sink);
    d.cancel();
    env.scope.close(Exit.interrupt);
    expect(cancelled.counts.releases).toBe(1);

    const closed = callbackApi();
    const env2 = makeRootEnv();
    const d2 = drive<number, never>();
    closed.stream.run(env2, d2.sink);
    env2.scope.close(Exit.interrupt);
    closed.push(1);
    d2.cancel();
    expect(closed.counts.releases).toBe(1);
    expect(d2.values).toEqual([]);
  });

  it('Start 중 Cancel하거나 이미 닫힌 scope면 등록하지 않는다', () => {
    const cancelled = callbackApi();
    const env = makeRootEnv();
    const adds = vi.spyOn(env.scope, 'addFinalizer');
    cancelled.stream.run(env, signal => {
      if (signal.tag === SinkSignalKind.Start) {
        signal.talkback(TalkbackKind.Cancel);
      }
    });
    expect(cancelled.counts.registers).toBe(0);
    expect(adds).not.toHaveBeenCalled();

    const closed = callbackApi();
    const closedEnv = makeRootEnv();
    closedEnv.scope.close(Exit.success);
    const r = recordSignals<number, never>();
    closed.stream.run(closedEnv, r.sink);
    expect(closed.counts.registers).toBe(0);
    expect(r.log).toEqual(['Start']);
  });

  it('등록 중에 하류가 떠나면 그 뒤의 값을 버리고 등록이 끝난 뒤 해제를 한 번 부른다', () => {
    const log: string[] = [];
    const { values, exit } = collect(
      Stream.fromCallback<number>(push => {
        push(1);
        push(2);
        push(3);
        log.push('registered');
        return () => void log.push('released');
      }).take(2)
    );
    expect(values).toEqual([1, 2]);
    expect(exit).toBe(Exit.success);
    expect(log).toEqual(['registered', 'released']);
  });

  it('등록 중에 떠난 뒤 받은 해제가 던지면 보고하고 구독의 결과를 바꾸지 않는다', async () => {
    const r = recordSignals<number, never>(undefined, undefined, {
      onPush: (_value, talkback) => talkback(TalkbackKind.Cancel),
    });
    const stream = Stream.fromCallback<number>(push => {
      push(1);
      return () => {
        throw new Error('release boom');
      };
    });
    expect(() => stream.run(makeRootEnv(), r.sink)).not.toThrow();
    expect(r.log).toEqual(['Start', 'Push:1']);
    await captured.flush();
    expect(messagesOf(captured.errors)).toEqual(['release boom']);
  });

  it('등록이 던지면 앞서 민 값 뒤에 Failure(UnknownError)로 끝나고 늦은 push는 버린다', async () => {
    let late: (value: number) => void = () => {};
    const stream = Stream.fromCallback<number>(push => {
      late = push;
      push(1);
      throw new Error('register boom');
    });
    const r = recordSignals<number, never>();
    expect(() => stream.run(makeRootEnv(), r.sink)).not.toThrow();
    late(2);
    expect(r.log).toEqual([
      'Start',
      'Push:1',
      'Terminate:Failure:UE(register boom)',
    ]);
    expect(collect(stream.catchAll(() => Stream.of(-1))).values).toEqual([
      1, -1,
    ]);
    await captured.flush();
    expect(captured.errors).toEqual([]);
  });

  it('하류가 떠난 뒤 등록이 던지면 종료를 보내지 않고 보고한다', async () => {
    const { values, exit } = collect(
      Stream.fromCallback<number>(push => {
        push(1);
        throw new Error('register boom');
      }).take(1)
    );
    expect(values).toEqual([1]);
    expect(exit).toBe(Exit.success);
    await captured.flush();
    expect(messagesOf(captured.errors)).toEqual(['register boom']);
  });

  it('해지에서 해제가 던지면 해지한 호출자에게 간다 — 다시 부르지 않고 보고하지 않는다', async () => {
    const api = callbackApi({
      onRelease: () => {
        throw new Error('release boom');
      },
    });
    const leave = api.stream.subscribe();
    expect(leave).toThrow('release boom');
    expect(leave).not.toThrow();
    expect(api.counts.releases).toBe(1);
    await captured.flush();
    expect(captured.errors).toEqual([]);
  });

  it('구독자의 next가 던져도 등록은 살아 있다', async () => {
    const api = callbackApi();
    const seen: number[] = [];
    const leave = api.stream.subscribe(v => {
      seen.push(v);
      throw new Error(`next boom ${v}`);
    });
    expect(() => api.push(1)).not.toThrow();
    expect(() => api.push(2)).not.toThrow();
    expect(seen).toEqual([1, 2]);
    expect(api.counts.releases).toBe(0);
    leave();
    expect(api.counts.releases).toBe(1);
    await captured.flush();
    expect(messagesOf(captured.errors)).toEqual(['next boom 1', 'next boom 2']);
  });

  it('하류의 결함은 콜백을 부른 쪽으로 새지 않는다 — 그 구독이 Failure로 끝나고 해제된다', () => {
    const api = callbackApi();
    const exits: string[] = [];
    api.stream
      .flatMap(() =>
        Stream.make<number, never, never>(() => {
          throw new Error('inner boom');
        })
      )
      .subscribe({ terminate: exit => exits.push(describeExit(exit)) });
    expect(() => api.push(1)).not.toThrow();
    api.push(2);
    expect(exits).toEqual(['Failure:UE(inner boom)']);
    expect(api.counts.releases).toBe(1);
  });

  it('push 안에서 다시 부른 push는 그 자리에서 배달된다', () => {
    const api = callbackApi();
    const log: string[] = [];
    api.stream.subscribe(v => {
      log.push(`in ${v}`);
      if (v === 1) api.push(2);
      log.push(`out ${v}`);
    });
    api.push(1);
    expect(log).toEqual(['in 1', 'in 2', 'out 2', 'out 1']);
  });
});
