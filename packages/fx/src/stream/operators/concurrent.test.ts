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
import { noopTalkback, push, start, terminate } from '@/stream/sink-signal';
import {
  type Sink,
  SinkSignalKind,
  type Talkback,
  TalkbackKind,
} from '@/stream/types';
import { collect, pullCounter, throwingDrive } from '@/test-utils';

const tick = () => new Promise<void>(resolve => setTimeout(resolve, 0));

/**
 * next() 호출마다 in-flight(active)를 추적하는 커스텀 동시 async iterator. release(idx)로 값을 풀고,
 * done은 인덱스 초과 시 즉시 resolve한다.
 */
function controlled<A>(items: A[]) {
  const gates: Array<() => void> = [];
  const pending: Promise<void>[] = [];
  let i = 0;
  let active = 0;
  let maxActive = 0;
  let returned = 0;

  const gate = (idx: number): Promise<void> => {
    if (!pending[idx]) {
      pending[idx] = new Promise<void>(resolve => {
        gates[idx] = resolve;
      });
    }
    return pending[idx];
  };

  const iterator: AsyncIterator<A> = {
    next() {
      const idx = i;
      i += 1;
      if (idx >= items.length) {
        return Promise.resolve({ done: true, value: undefined });
      }
      active += 1;
      maxActive = Math.max(maxActive, active);
      return gate(idx).then(() => {
        active -= 1;
        return { done: false, value: items[idx] };
      });
    },
    return() {
      returned += 1;
      return Promise.resolve({ done: true, value: undefined });
    },
  };

  return {
    asyncIterable: { [Symbol.asyncIterator]: () => iterator },
    release: (idx: number) => gates[idx]?.(),
    get maxActive() {
      return maxActive;
    },
    get active() {
      return active;
    },
    get returned() {
      return returned;
    },
    get nextCalls() {
      return i;
    },
  };
}

describe('concurrent operator', () => {
  it('동기 소스(fromIterable) 위에서도 그대로 동작한다(순서 유지, 동시성 이득 없음)', () => {
    const { exit, values } = collect(
      Stream.fromIterable([1, 2, 3, 4, 5]).concurrent(2)
    );
    expect(values).toEqual([1, 2, 3, 4, 5]);
    expect(Exit.isSuccess(exit)).toBe(true);
  });

  it('worker-pool: 부트스트랩에 n개의 next()를 동시에 띄운다', () => {
    const ctrl = controlled([10, 20, 30, 40, 50]);
    const got: number[] = [];
    Stream.fromAsyncIterable(ctrl.asyncIterable)
      .concurrent(3)
      .subscribe({
        next: value => got.push(value),
      });
    // 부트스트랩 Pull은 동기 — next()도 동기로 3번 호출된다.
    expect(ctrl.active).toBe(3);
    expect(ctrl.maxActive).toBe(3);
  });

  it('값 도착마다 슬롯을 리필해 윈도우를 n으로 유지한다', async () => {
    const ctrl = controlled([1, 2, 3, 4, 5, 6]);
    const got: number[] = [];
    Stream.fromAsyncIterable(ctrl.asyncIterable)
      .concurrent(2)
      .subscribe({
        next: value => got.push(value),
      });
    expect(ctrl.active).toBe(2); // 2개 in-flight

    ctrl.release(0);
    await tick();
    expect(got).toEqual([1]);
    expect(ctrl.active).toBe(2); // 리필됨

    ctrl.release(1);
    await tick();
    expect(got).toEqual([1, 2]);
    expect(ctrl.active).toBe(2);

    // 윈도우는 절대 2를 넘지 않는다.
    expect(ctrl.maxActive).toBe(2);
  });

  it('순서 비보존 — 도착 순서대로 push한다', async () => {
    const ctrl = controlled([10, 20, 30]);
    const got: number[] = [];
    let exit: Exit<void, UnknownError> | undefined;
    Stream.fromAsyncIterable(ctrl.asyncIterable)
      .concurrent(3)
      .subscribe({
        next: value => got.push(value),
        terminate: e => {
          exit = e;
        },
      });

    ctrl.release(2);
    await tick();
    ctrl.release(0);
    await tick();
    ctrl.release(1);
    await tick();

    expect(got).toEqual([30, 10, 20]); // 입력 순서가 아니라 도착 순서
    expect(exit).toBeDefined();
    expect(Exit.isSuccess(exit!)).toBe(true);
  });

  it('모든 값이 끝나면(in-flight 0) Success로 종료한다', async () => {
    const ctrl = controlled([1, 2, 3]);
    const got: number[] = [];
    let exit: Exit<void, UnknownError> | undefined;
    Stream.fromAsyncIterable(ctrl.asyncIterable)
      .concurrent(2)
      .subscribe({
        next: value => got.push(value),
        terminate: e => {
          exit = e;
        },
      });

    ctrl.release(0);
    await tick();
    ctrl.release(1);
    await tick();
    expect(exit).toBeUndefined(); // 아직 3이 남음
    ctrl.release(2);
    await tick();

    expect(got.slice().sort((a, b) => a - b)).toEqual([1, 2, 3]);
    expect(Exit.isSuccess(exit!)).toBe(true);
  });

  it('하류 취소가 상류로 전파된다', async () => {
    const ctrl = controlled([1, 2, 3, 4]);
    const got: number[] = [];
    const dispose = Stream.fromAsyncIterable(ctrl.asyncIterable)
      .concurrent(2)
      .subscribe({ next: value => got.push(value) });
    expect(ctrl.active).toBe(2);

    dispose();
    expect(ctrl.returned).toBe(1);
    ctrl.release(0); // 늦은 resolve
    ctrl.release(1);
    await tick();
    expect(ctrl.nextCalls).toBe(2);

    expect(got).toEqual([]); // 취소 후 push 없음
  });

  it('take와 합성된다 — n개만 받고 종료', async () => {
    const ctrl = controlled([1, 2, 3, 4, 5]);
    const got: number[] = [];
    let exit: Exit<void, UnknownError> | undefined;
    Stream.fromAsyncIterable(ctrl.asyncIterable)
      .concurrent(3)
      .take(2)
      .subscribe({
        next: value => got.push(value),
        terminate: e => {
          exit = e;
        },
      });

    ctrl.release(0);
    await tick();
    ctrl.release(1);
    await tick();

    expect(got).toEqual([1, 2]);
    expect(Exit.isSuccess(exit!)).toBe(true);
  });

  it('map → concurrent 파이프라인', async () => {
    const ctrl = controlled([1, 2, 3]);
    const got: number[] = [];
    Stream.fromAsyncIterable(ctrl.asyncIterable)
      .map((n: number) => n * 10)
      .concurrent(3)
      .subscribe({ next: value => got.push(value) });
    ctrl.release(0);
    ctrl.release(1);
    ctrl.release(2);
    await tick();
    expect(got.slice().sort((a, b) => a - b)).toEqual([10, 20, 30]);
  });

  it('n이 양의 정수가 아니면 throw', () => {
    expect(() => Stream.concurrent(0)).toThrow(RangeError);
    expect(() => Stream.concurrent(-1)).toThrow(RangeError);
    expect(() => Stream.concurrent(1.5)).toThrow(RangeError);
  });
});

describe('concurrent — 관통 throw 뒤 윈도우 복원', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it.each([1, 2])(
    'concurrent(%i): 프라임 Pull이 던져도 다음 하류 Pull이 윈도우를 다시 채운다',
    n => {
      const src = pullCounter(3, { failFirstPull: true });
      const d = throwingDrive<number, never>(0);
      src.stream.concurrent(n).run(makeRootEnv(), d.sink);

      d.pull();
      expect(d.thrown).toEqual(['pull boom']);
      d.pull();
      expect(d.values).toEqual([0, 1, 2]);
      expect(d.exits.map(e => e._tag)).toEqual(['Success']);
      expect(src.pulls()).toBe(5);
      expect(d.thrown).toEqual(['pull boom']);
    }
  );

  it.each([1, 2])(
    'concurrent(%i): 동기 배달이 던져도 다음 하류 Pull이 남은 값을 잇는다',
    n => {
      const src = pullCounter(3);
      const d = throwingDrive<number, never>(2);
      src.stream.concurrent(n).run(makeRootEnv(), d.sink);

      d.pull();
      expect(d.thrown).toEqual(['sink boom']);
      d.pull();
      expect(d.values).toEqual([0, 1, 2]);
      expect(d.exits.map(e => e._tag)).toEqual(['Success']);
      expect(src.pulls()).toBe(4);
      expect(d.thrown).toEqual(['sink boom']);
    }
  );

  it('비동기 배달이 던지면 잃은 슬롯만 다시 채워 윈도우가 n을 넘지 않는다', () => {
    const src = pullCounter(4, { delay: 10 });
    const d = throwingDrive<number, never>(1);
    src.stream.concurrent(2).run(makeRootEnv(), d.sink);

    d.pull();
    expect(vi.getTimerCount()).toBe(2);
    // 첫 값의 배달이 던져 그 슬롯의 리필을 잃는다 — 둘째 값은 정상 리필해 윈도우가 1로 준다.
    expect(() => vi.advanceTimersByTime(10)).toThrow('sink boom');
    expect(d.values).toEqual([0, 1]);
    expect(vi.getTimerCount()).toBe(1);
    d.pull();
    expect(vi.getTimerCount()).toBe(2);
    d.pull(); // 재개 표식이 없으면 하류 Pull은 윈도우를 넓히지 않는다
    expect(vi.getTimerCount()).toBe(2);
    vi.runAllTimers();
    expect(d.values).toEqual([0, 1, 2, 3]);
    expect(d.exits.map(e => e._tag)).toEqual(['Success']);
    expect(d.thrown).toEqual([]);
  });

  it('동기로 응답한 Pull의 배달이 던지면 그 Pull은 잃은 슬롯으로 세지 않는다', () => {
    // 첫 Pull에만 동기로 답하고 이후는 타이머로 답한다 — 응답된 Pull을 두 번 되돌리면 윈도우가 n을 넘는다.
    const hybrid = Stream.make<number, never, never>((_env, sink) => {
      let next = 0;
      sink(
        start((signal: TalkbackKind) => {
          if (signal === TalkbackKind.Cancel) return;
          const value = next++;
          if (value === 0) {
            sink(push(value));
            return;
          }
          setTimeout(() => sink(push(value)), 10);
        })
      );
    });
    const d = throwingDrive<number, never>(1);
    hybrid.concurrent(1).run(makeRootEnv(), d.sink);

    d.pull();
    expect(d.thrown).toEqual(['sink boom']);
    d.pull();
    expect(vi.getTimerCount()).toBe(1);
    expect(d.thrown).toEqual(['sink boom']);
  });

  it('재개 Pull 안에서 상류가 끝나면 끝난 상류에 Pull을 더 보내지 않는다', () => {
    const log: string[] = [];
    let ended = false;
    const src = Stream.make<number, never, never>((_env, sink) => {
      let pulls = 0;
      sink(
        start((signal: TalkbackKind) => {
          if (signal === TalkbackKind.Cancel) return;
          pulls += 1;
          log.push(ended ? 'pull-after-terminate' : 'pull');
          if (pulls === 1) throw new Error('pull boom');
          ended = true;
          sink(terminate(Exit.success));
        })
      );
    });
    const d = throwingDrive<number, never>(0);
    src.concurrent(2).run(makeRootEnv(), d.sink);

    d.pull();
    expect(d.thrown).toEqual(['pull boom']);
    d.pull(); // 윈도우를 다시 채우는 첫 Pull에서 상류가 동기로 끝난다
    expect(d.exits.map(e => e._tag)).toEqual(['Success']);
    expect(log).toEqual(['pull', 'pull']);
    expect(d.thrown).toEqual(['pull boom']);
  });

  it('하류가 배달 중에 취소하면 상류에 Cancel 뒤 Pull을 보내지 않는다', () => {
    const log: string[] = [];
    const src = Stream.make<number, never, never>((_env, sink) => {
      let cancelled = false;
      sink(
        start((signal: TalkbackKind) => {
          if (signal === TalkbackKind.Cancel) {
            cancelled = true;
            log.push('cancel');
            return;
          }
          if (cancelled) {
            log.push('pull-after-cancel');
            return;
          }
          sink(push(0));
        })
      );
    });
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
    // 윈도우 1 — 프라임 루프가 아니라 배달 뒤 리필만 Cancel 뒤 Pull을 보낼 수 있다.
    src.concurrent(1).run(makeRootEnv(), sink);

    talkback(TalkbackKind.Pull);
    expect(log).toEqual(['cancel']);
  });

  it('상류 Failure는 받은 값 뒤에 그대로 전한다', () => {
    const { values, exit } = collect(
      Stream.concat(Stream.of(1, 2), Stream.fail('E')).concurrent(2)
    );
    expect(values).toEqual([1, 2]);
    expect(Exit.isFailure(exit) && exit.error).toBe('E');
  });
});
