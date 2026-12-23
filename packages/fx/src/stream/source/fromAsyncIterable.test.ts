import { describe, expect, it } from 'vite-plus/test';

import { makeRootEnv } from '@/core/env';
import { Exit, type UnknownError } from '@/core/exit';
import { Stream } from '@/stream';
import { noopTalkback } from '@/stream/sink-signal';
import type { Sink, Talkback } from '@/stream/types';
import { SinkSignalKind, TalkbackKind } from '@/stream/types';
import {
  callbagConsumer,
  captureRejections,
  captureUnhandled,
  describeExit,
  drive,
  recordSignals,
} from '@/test-utils';

/** 모든 마이크로태스크 + 한 매크로태스크를 비운다. */
const tick = () => new Promise<void>(resolve => setTimeout(resolve, 0));

async function* gen<A>(items: A[]): AsyncIterableIterator<A> {
  for (const item of items) {
    yield item;
  }
}

/**
 * 테스트용 커스텀 동시 async iterator. next() 호출마다 deferred를 만들어 in-flight(active)를 추적하고,
 * release(idx)로 값을 풀어준다. done은 즉시 resolve(인덱스 초과). next()가 호출마다 독립이라
 * 여러 outstanding next()가 겹친다(async 제너레이터와 달리 직렬화되지 않는다).
 */
function controlled<A>(items: A[]) {
  const gates: Array<() => void> = [];
  const pending: Promise<void>[] = [];
  let i = 0;
  let active = 0;
  let maxActive = 0;
  let returnCalls = 0;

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
      returnCalls += 1;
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
    get returnCalls() {
      return returnCalls;
    },
  };
}

describe('fromAsyncIterable', () => {
  it('(a) 값을 순서대로 흘리고 Success로 끝난다 (lockstep)', async () => {
    const probe = drive<number, UnknownError>();
    Stream.fromAsyncIterable(gen([1, 2, 3])).run(makeRootEnv(), probe.sink);

    // lockstep: Start 후 pull마다 한 값씩.
    probe.pull();
    await tick();
    probe.pull();
    await tick();
    probe.pull();
    await tick();
    probe.pull(); // 더 당기면 done
    await tick();

    expect(probe.values).toEqual([1, 2, 3]);
    expect(probe.exits).toHaveLength(1);
    expect(Exit.isSuccess(probe.exits[0])).toBe(true);
  });

  it('(b) 빈 async iterable → 값 없이 Success', async () => {
    const probe = drive<number, UnknownError>();
    Stream.fromAsyncIterable(gen<number>([])).run(makeRootEnv(), probe.sink);

    probe.pull();
    await tick();

    expect(probe.values).toEqual([]);
    expect(probe.exits).toHaveLength(1);
    expect(Exit.isSuccess(probe.exits[0])).toBe(true);
  });

  it('(c) next() reject → Failure(UnknownError)', async () => {
    const probe = drive<number, UnknownError>();
    const boom = new Error('boom');
    async function* throwing(): AsyncIterableIterator<number> {
      throw boom;
    }
    Stream.fromAsyncIterable(throwing()).run(makeRootEnv(), probe.sink);

    probe.pull();
    await tick();

    expect(probe.values).toEqual([]);
    expect(probe.exits).toHaveLength(1);
    const exit = probe.exits[0];
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      expect(Exit.isUnknownError(exit.error)).toBe(true);
      expect((exit.error as UnknownError).defect).toBe(boom);
    }
  });

  it('(d) cancel 후 늦게 도착한 값을 드롭하고 iterator.return을 호출한다', async () => {
    const probe = drive<number, UnknownError>();
    const ctrl = controlled([1, 2, 3]);
    Stream.fromAsyncIterable(ctrl.asyncIterable).run(makeRootEnv(), probe.sink);

    probe.pull(); // next() 1개 in-flight
    expect(ctrl.active).toBe(1);
    probe.cancel();
    ctrl.release(0); // 늦은 resolve
    await tick();

    expect(probe.values).toEqual([]);
    expect(probe.exits).toEqual([]); // 떠난 consumer에게 역전송 없음
    expect(ctrl.returnCalls).toBe(1);
  });

  it('(e) 여러 outstanding Pull을 각각 next()로 띄운다(동시 in-flight)', async () => {
    const probe = drive<number, UnknownError>();
    const ctrl = controlled([10, 20, 30]);
    Stream.fromAsyncIterable(ctrl.asyncIterable).run(makeRootEnv(), probe.sink);

    probe.pull();
    probe.pull();
    probe.pull(); // 3개 동시 in-flight

    expect(ctrl.active).toBe(3);
    expect(ctrl.maxActive).toBe(3);

    // 도착 순서대로(비순서) push — release 순서 = 2,0,1
    ctrl.release(2);
    await tick();
    expect(probe.values).toEqual([30]);
    ctrl.release(0);
    await tick();
    ctrl.release(1);
    await tick();
    expect(probe.values).toEqual([30, 10, 20]);
  });

  it('(f) done이 형제 값보다 먼저 resolve돼도 값을 유실하지 않는다', async () => {
    const probe = drive<string, UnknownError>();
    const ctrl = controlled(['a']); // 실제 값 1개
    Stream.fromAsyncIterable(ctrl.asyncIterable).run(makeRootEnv(), probe.sink);

    // 3개 Pull: #0=a(gated), #1·#2는 인덱스 초과 → done 즉시
    probe.pull();
    probe.pull();
    probe.pull();
    await tick(); // done(#1,#2)이 먼저 settle

    expect(probe.values).toEqual([]);
    expect(probe.exits).toEqual([]); // 아직 종료 금지(a가 in-flight)

    ctrl.release(0);
    await tick();

    expect(probe.values).toEqual(['a']);
    expect(probe.exits).toHaveLength(1);
    expect(Exit.isSuccess(probe.exits[0])).toBe(true);
  });

  it('(i) push 중 재진입 취소 + 이미 exhausted면 terminate를 역전송하지 않는다', async () => {
    const ctrl = controlled(['a']); // 실제 값 1개 — 나머지 Pull은 done 즉시
    let pushed = 0;
    let terminated = 0;
    let tb: Talkback = noopTalkback;
    const sink: Sink<string, UnknownError> = signal => {
      if (signal.tag === SinkSignalKind.Start) {
        tb = signal.talkback;
      } else if (signal.tag === SinkSignalKind.Push) {
        pushed += 1;
        tb(TalkbackKind.Cancel); // 값 받자마자 재진입 취소
      } else {
        terminated += 1;
      }
    };
    Stream.fromAsyncIterable(ctrl.asyncIterable).run(makeRootEnv(), sink);

    tb(TalkbackKind.Pull); // #0 = a (gated)
    tb(TalkbackKind.Pull); // #1 = done 즉시
    tb(TalkbackKind.Pull); // #2 = done 즉시
    await tick(); // done(#1,#2) settle → exhausted=true (a는 아직 in-flight)
    expect(pushed).toBe(0);
    expect(terminated).toBe(0);

    ctrl.release(0); // a 도착 → push → 재진입 cancel → maybeComplete가 closed 가드로 억제
    await tick();

    expect(pushed).toBe(1);
    expect(terminated).toBe(0); // 떠난 consumer에게 terminate 역전송 없음
  });

  it('(g) bare AsyncIterator(Symbol.asyncIterator 없음)도 받는다', async () => {
    const probe = drive<number, UnknownError>();
    let i = 0;
    const iterator: AsyncIterator<number> = {
      next() {
        return Promise.resolve(
          i < 2
            ? { done: false, value: (i += 1) }
            : { done: true, value: undefined }
        );
      },
    };
    Stream.fromAsyncIterable(iterator).run(makeRootEnv(), probe.sink);

    probe.pull();
    await tick();
    probe.pull();
    await tick();
    probe.pull();
    await tick();

    expect(probe.values).toEqual([1, 2]);
    expect(Exit.isSuccess(probe.exits[0])).toBe(true);
  });

  it('(h) fromIterable(asyncIterable)은 fromAsyncIterable로 위임한다', async () => {
    const probe = drive<number, UnknownError>();
    Stream.fromIterable(gen([1, 2, 3])).run(makeRootEnv(), probe.sink);

    probe.pull();
    await tick();
    probe.pull();
    await tick();
    probe.pull();
    await tick();
    probe.pull();
    await tick();

    expect(probe.values).toEqual([1, 2, 3]);
    expect(Exit.isSuccess(probe.exits[0])).toBe(true);
  });

  it('(j) return()이 동기로 던져도 cancel이 하류 teardown을 끊지 않고 그 throw는 보고된다', async () => {
    // 공개 시그니처가 bare AsyncIterator를 받으므로 손수 짠 iterator의 동기 throw가 캐스트 없이
    // 닿는다. 전파하면 하류 Cancel 분기의 남은 순서(보조 dispose·cleanup)가 통째로 스킵된다.
    let i = 0;
    const iterator: AsyncIterator<number> = {
      next: () => Promise.resolve({ done: false, value: (i += 1) }),
      return: () => {
        throw new Error('cleanup boom');
      },
    };
    let cleanups = 0;
    const passthrough = Stream.operator<number, number>(ctx => {
      ctx.subscribe({ mode: 'passthrough', next: v => ctx.push(v) });
      return () => {
        cleanups += 1;
      };
    });

    const env = makeRootEnv();
    const probe = drive<number, UnknownError>();
    Stream.fromAsyncIterable(iterator).pipe(passthrough).run(env, probe.sink);

    probe.pull();
    await tick();
    expect(probe.values).toEqual([1]);

    const captured = captureUnhandled();
    try {
      expect(() => probe.cancel()).not.toThrow();
      expect(cleanups).toBe(1);
      expect(probe.values).toEqual([1]);
      expect(probe.exits).toEqual([]); // 떠난 소비자에게 역전송 없음
      // Cancel에는 보낼 신호가 없다 — 정리 실패는 삼키지 않고 훅으로 간다.
      await captured.flush();
      expect(captured.errors).toEqual([new Error('cleanup boom')]);
    } finally {
      captured.restore();
    }
  });

  it('(k) cancel 정리 중 재진입 Pull은 iterator를 한 번 더 당기지 않는다', async () => {
    // R2의 순서 규칙(정지 플래그를 return() 앞에)이 이 자리에도 서 있다는 증인. 뒤로 미루면
    // 떠난 소비자를 위해 next()가 한 번 더 나간다 — 값은 closed 가드에 걸려 버려지고 부작용만 남는다.
    let nextCalls = 0;
    let reenter: () => void = () => {};
    const iterator: AsyncIterator<number> = {
      next: () => {
        nextCalls += 1;
        return Promise.resolve({ done: false, value: nextCalls });
      },
      return: () => {
        reenter();
        return Promise.resolve({ done: true, value: undefined });
      },
    };
    const probe = drive<number, UnknownError>();
    reenter = () => probe.pull();
    Stream.fromAsyncIterable(iterator).run(makeRootEnv(), probe.sink);

    probe.pull();
    await tick();
    expect(probe.values).toEqual([1]);
    expect(nextCalls).toBe(1);

    probe.cancel();
    await tick();

    expect(nextCalls).toBe(1);
    expect(probe.values).toEqual([1]);
    expect(probe.exits).toEqual([]);
  });

  it('(l) 소비자 push 핸들러 throw는 마이크로태스크를 벗어나지 않고 훅으로 보고된다', async () => {
    const unhandled = captureRejections();
    const captured = captureUnhandled();
    try {
      const c = callbagConsumer<number>({ throwOn: 1 });
      Stream.fromAsyncIterable(gen([1, 2])).toCallbag()(0, c.consumer);

      c.pull();
      await tick();

      expect(unhandled.rejections).toEqual([]); // .then 프레임에는 받아 줄 호출부가 없다
      expect(c.datas).toEqual([1]);
      expect(c.ends).toEqual([]); // 하류가 이미 취소했다 — 종료를 지어내지 않는다
      // 소비자가 Cancel 뒤 던졌다 — 닫힌 이음매라 Failure 대신 훅이 받는다.
      await captured.flush();
      expect(captured.errors).toEqual([new Error('consumer boom 1')]);
    } finally {
      captured.restore();
      unhandled.restore();
    }
  });

  it('(m) 소비자 end 핸들러 throw는 마이크로태스크를 벗어나지 않고 훅으로 보고된다', async () => {
    const unhandled = captureRejections();
    const captured = captureUnhandled();
    try {
      const c = callbagConsumer<number>({ throwOn: 2 });
      Stream.fromAsyncIterable(gen([1])).toCallbag()(0, c.consumer);

      c.pull();
      await tick();
      c.pull(); // done → Success 종료 배달
      await tick();

      expect(unhandled.rejections).toEqual([]);
      expect(c.datas).toEqual([1]);
      expect(c.ends).toEqual([{ error: undefined }]);
      // 종료 뒤에는 전할 곳이 없다.
      await captured.flush();
      expect(captured.errors).toEqual([new Error('consumer boom 2')]);
    } finally {
      captured.restore();
      unhandled.restore();
    }
  });

  it('(n) next() reject 종료 배달에서 소비자가 던져도 벗어나지 않고 훅으로 보고된다', async () => {
    const unhandled = captureRejections();
    const captured = captureUnhandled();
    try {
      const c = callbagConsumer<number>({ throwOn: 2 });
      const iterator: AsyncIterator<number> = {
        next: () => Promise.reject(new Error('boom')),
      };
      Stream.fromAsyncIterable(iterator).toCallbag()(0, c.consumer);

      c.pull();
      await tick();

      expect(unhandled.rejections).toEqual([]);
      expect(c.ends).toHaveLength(1); // Failure end도 한 번만
      await captured.flush();
      expect(captured.errors).toEqual([new Error('consumer boom 2')]);
    } finally {
      captured.restore();
      unhandled.restore();
    }
  });
});

/**
 * 호출을 세는 손수 짠 AsyncIterator. step(n)이 n번째 next()의 반환을 정한다 — 동기 throw·이상한
 * 결과를 그대로 흘려 iterator 접촉면의 봉인 너비를 본다.
 */
function counted(step: (n: number) => unknown) {
  let nextCalls = 0;
  let returnCalls = 0;
  const iterator = {
    next: () => {
      nextCalls += 1;
      return step(nextCalls);
    },
    return: () => {
      returnCalls += 1;
      return Promise.resolve({ done: true, value: undefined });
    },
  } as unknown as AsyncIterator<number>;
  return {
    iterator,
    nextCalls: () => nextCalls,
    returnCalls: () => returnCalls,
  };
}

/** subscribe로 값과 종료를 적는다 — 구독이 끝나면 터미널이 root scope를 닫아 backstop이 돈다. */
const observe = <A>(stream: Stream<A, UnknownError, never>) => {
  const values: A[] = [];
  const exits: string[] = [];
  stream.subscribe({
    next: value => values.push(value),
    terminate: exit => exits.push(describeExit(exit)),
  });
  return { values, exits };
};

describe('fromAsyncIterable — iterator 접촉면의 봉인', () => {
  it('(o) 두 번째 next()가 동기로 던지면 Failure(UnknownError) 1회로 끝나고 return()을 부르지 않는다', async () => {
    const c = counted(n => {
      if (n === 2) throw new Error('next-sync-boom');
      return Promise.resolve({ done: false, value: n });
    });

    const seen = observe(Stream.fromAsyncIterable(c.iterator));
    await tick();
    await tick();

    // 봉인이 없으면 subscribe의 Pull 프레임이 마이크로태스크 안이라 무종료로 남는다.
    expect(seen.values).toEqual([1]);
    expect(seen.exits).toEqual(['Failure:UE(next-sync-boom)']);
    expect(c.returnCalls()).toBe(0);
  });

  it('(p) 첫 next()가 동기로 던져도 같은 답이고 return()은 0회다', async () => {
    const c = counted(() => {
      throw new Error('first-next-boom');
    });

    const seen = observe(Stream.fromAsyncIterable(c.iterator));
    await tick();

    // 던진 iterator를 backstop이 다시 정리하면 return()이 1회 불린다.
    expect(seen.values).toEqual([]);
    expect(seen.exits).toEqual(['Failure:UE(first-next-boom)']);
    expect(c.returnCalls()).toBe(0);
  });

  it('(q) done 게터가 던지면 Failure(UnknownError)이고 처리자 없는 rejection이 없다', async () => {
    const unhandled = captureRejections();
    try {
      const c = counted(n =>
        n === 1
          ? Promise.resolve({ done: false, value: 1 })
          : Promise.resolve({
              get done(): boolean {
                throw new Error('done-getter-boom');
              },
              value: n,
            })
      );

      const seen = observe(Stream.fromAsyncIterable(c.iterator));
      await tick();
      await tick();

      expect(seen.values).toEqual([1]);
      expect(seen.exits).toEqual(['Failure:UE(done-getter-boom)']);
      expect(unhandled.rejections).toEqual([]);
      expect(c.returnCalls()).toBe(0);
    } finally {
      unhandled.restore();
    }
  });

  it('(r) value 게터가 던지면 Failure(UnknownError)다', async () => {
    const c = counted(() =>
      Promise.resolve({
        done: false,
        get value(): number {
          throw new Error('value-getter-boom');
        },
      })
    );

    const seen = observe(Stream.fromAsyncIterable(c.iterator));
    await tick();

    expect(seen.values).toEqual([]);
    expect(seen.exits).toEqual(['Failure:UE(value-getter-boom)']);
  });

  it('(s) next()가 undefined로 resolve하면 Failure(TypeError)다', async () => {
    const c = counted(() => Promise.resolve(undefined));
    let defect: unknown;
    Stream.fromAsyncIterable(c.iterator).subscribe({
      terminate: exit => {
        if (Exit.isFailure(exit) && Exit.isUnknownError(exit.error)) {
          defect = exit.error.defect;
        }
      },
    });
    await tick();

    expect(defect).toBeInstanceOf(TypeError);
  });

  it('(t) iterator 실패는 하류 catchAll이 잡는다', async () => {
    const c = counted(() => {
      throw new Error('first-next-boom');
    });

    const seen = observe(
      Stream.fromAsyncIterable(c.iterator).catchAll(() => Stream.of(9))
    );
    await tick();

    expect(seen.values).toEqual([9]);
    expect(seen.exits).toEqual(['Success']);
  });

  it('(u) 접근자 throw는 Failure(UnknownError)로 접혀 프레임이 달라도 같고 catchAll이 잡는다', async () => {
    const bad: AsyncIterable<number> = {
      [Symbol.asyncIterator]() {
        throw new Error('async-acc');
      },
    };

    const direct = observe(Stream.fromAsyncIterable(bad));
    const viaSleep = observe(
      Stream.sleep(1).flatMap(() => Stream.fromAsyncIterable(bad))
    );
    const recovered = observe(
      Stream.fromAsyncIterable(bad).catchAll(() => Stream.of('rec'))
    );
    await new Promise<void>(resolve => setTimeout(resolve, 20));

    // 접근자를 관통시키면 동기 프레임은 터미널이, 비동기 프레임은 이음매가 접어 catchAll 포착이 갈린다.
    expect(direct.exits).toEqual(['Failure:UE(async-acc)']);
    expect(viaSleep.exits).toEqual(['Failure:UE(async-acc)']);
    expect(recovered.values).toEqual(['rec']);
    expect(recovered.exits).toEqual(['Success']);
  });

  it('(v) Symbol.asyncIterator가 함수가 아니면 bare iterator로 본다', async () => {
    let i = 0;
    const value = {
      [Symbol.asyncIterator]: undefined,
      next: () =>
        Promise.resolve(
          i < 2
            ? { done: false, value: (i += 1) }
            : { done: true, value: undefined }
        ),
    } as unknown as AsyncIterator<number>;
    const probe = drive<number, UnknownError>();
    Stream.fromAsyncIterable(value).run(makeRootEnv(), probe.sink);

    probe.pull();
    await tick();
    probe.pull();
    await tick();
    probe.pull();
    await tick();

    expect(probe.values).toEqual([1, 2]);
    expect(probe.exits.map(describeExit)).toEqual(['Success']);
  });

  it('(w) 살아 있는 하류의 push throw는 Failure(UnknownError) 1회 뒤 더 당기지 않고 scope 해제가 return()을 부른다', async () => {
    const c = counted(n => Promise.resolve({ done: false, value: n }));
    const env = makeRootEnv();
    const exits: string[] = [];
    let talkback: Talkback = noopTalkback;
    Stream.fromAsyncIterable(c.iterator).run(env, signal => {
      if (signal.tag === SinkSignalKind.Start) {
        talkback = signal.talkback;
      } else if (signal.tag === SinkSignalKind.Push) {
        throw new Error('boom');
      } else {
        exits.push(describeExit(signal.exit));
      }
    });

    talkback(TalkbackKind.Pull);
    await tick();
    talkback(TalkbackKind.Pull);
    await tick();

    // 삼키면 무종료로 남고 두 번째 Pull이 next()를 또 부른다.
    expect(exits).toEqual(['Failure:UE(boom)']);
    expect(c.nextCalls()).toBe(1);
    expect(c.returnCalls()).toBe(0);
    // 정산 뒤 iterator 정리는 Failure를 받은 쪽의 scope 해제가 진다.
    env.scope.close(Exit.interrupt);
    expect(c.returnCalls()).toBe(1);
  });

  it('(x) 닫힌 scope로 run하면 next()를 부르지 않고 Start만 오며 받은 iterator는 곧장 놓아 준다', async () => {
    const c = counted(n => Promise.resolve({ done: false, value: n }));
    const env = makeRootEnv();
    env.scope.close(Exit.success);
    const probe = recordSignals<number>();
    Stream.fromAsyncIterable(c.iterator).run(env, probe.sink);

    probe.pull();
    probe.pull();
    await tick();

    expect(probe.log).toEqual(['Start']);
    expect(c.nextCalls()).toBe(0);
    // iterator는 backstop보다 먼저 손에 들어온다 — 곧장 도는 backstop이 return()으로 한 번 놓는다.
    expect(c.returnCalls()).toBe(1);
  });
});

describe('fromAsyncIterable — 해제와 결과 정규화', () => {
  it('return()의 비동기 거부는 삼키지 않고 보고된다', async () => {
    const boom = new Error('return reject');
    const iterator: AsyncIterator<number> = {
      next: () => Promise.resolve({ done: false, value: 1 }),
      return: () => Promise.reject(boom),
    };
    const probe = drive<number, UnknownError>();
    Stream.fromAsyncIterable(iterator).run(makeRootEnv(), probe.sink);

    probe.pull();
    await tick();
    const captured = captureUnhandled();
    try {
      expect(() => probe.cancel()).not.toThrow();
      await tick();

      expect(probe.values).toEqual([1]);
      expect(probe.exits).toEqual([]);
      // Cancel에는 보낼 신호가 없다 — 거부를 빈 처리자로 받으면 정리 실패가 무음이 된다.
      await captured.flush();
      expect(captured.errors).toEqual([boom]);
    } finally {
      captured.restore();
    }
  });

  it('Success 뒤의 scope 해제는 return()을 부르지 않는다', async () => {
    const c = counted(n =>
      Promise.resolve(
        n === 1 ? { done: false, value: 1 } : { done: true, value: undefined }
      )
    );

    const seen = observe(Stream.fromAsyncIterable(c.iterator));
    await tick();
    await tick();

    // done을 돌려준 iterator는 이미 끝났다 — 터미널의 scope 해제가 다시 정리하면 return()이 1회 불린다.
    expect(seen.values).toEqual([1]);
    expect(seen.exits).toEqual(['Success']);
    expect(c.returnCalls()).toBe(0);
  });

  it('next()가 Promise가 아닌 결과를 돌려줘도 값으로 받는다', async () => {
    const c = counted(n =>
      n === 1 ? { done: false, value: 7 } : { done: true, value: undefined }
    );
    const probe = drive<number, UnknownError>();
    Stream.fromAsyncIterable(c.iterator).run(makeRootEnv(), probe.sink);

    probe.pull();
    await tick();
    probe.pull();
    await tick();

    // 결과를 Promise로 정규화하지 않으면 then 호출이 TypeError로 갈린다.
    expect(probe.values).toEqual([7]);
    expect(probe.exits.map(describeExit)).toEqual(['Success']);
  });
});
