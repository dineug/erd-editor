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
import type { Callbag } from '@/stream/source/callbag';
import {
  type ObservableLike,
  type ObservableObserver,
  observableSymbol,
  type Unsubscribe,
} from '@/stream/source/observable';
import {
  captureUnhandled,
  collect,
  drive,
  pullCounter,
  recordSignals,
} from '@/test-utils';

/** 수동 제어 가능한 가짜 Observable — subscribe 시 observer를 잡아두고 next/error/complete를 노출. */
function makeObservable<A>(unsubscribe: () => void = () => {}) {
  let observer: ObservableObserver<A> | undefined;
  return {
    subscribe(o: ObservableObserver<A>) {
      observer = o;
      return unsubscribe;
    },
    next: (value: A) => observer?.next?.(value),
    error: (error: unknown) => observer?.error?.(error),
    complete: () => observer?.complete?.(),
  };
}

describe('fromObservable 소스', () => {
  it('next를 도착 즉시 push하고 complete는 Success로 끝난다(pull 불필요)', () => {
    const obs = makeObservable<number>();
    const d = drive<number, UnknownError>();
    Stream.fromObservable(obs).run(makeRootEnv(), d.sink);

    obs.next(1);
    obs.next(2);
    expect(d.values).toEqual([1, 2]); // 버퍼 없이 즉시 흐른다

    obs.complete();
    expect(d.exits).toHaveLength(1);
    expect(Exit.isSuccess(d.exits[0])).toBe(true);
  });

  it('Pull은 무시한다(backpressure 없음) — pull 호출이 동작을 바꾸지 않는다', () => {
    const obs = makeObservable<number>();
    const d = drive<number, UnknownError>();
    Stream.fromObservable(obs).run(makeRootEnv(), d.sink);

    d.pull(); // no-op
    obs.next(42);
    d.pull(); // no-op
    expect(d.values).toEqual([42]);
  });

  it('error는 Failure(UnknownError)로 종료하고 구독을 해제한다', () => {
    const unsubscribe = vi.fn();
    const obs = makeObservable<number>(unsubscribe);
    const d = drive<number, UnknownError>();
    Stream.fromObservable(obs).run(makeRootEnv(), d.sink);

    const boom = new Error('boom');
    obs.error(boom);
    expect(d.exits).toHaveLength(1);
    expect(Exit.isFailure(d.exits[0])).toBe(true);
    expect(failureDefect(d.exits[0])).toBe(boom);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('cancel(talkback(2))은 구독을 해제하고 역전송하지 않는다', () => {
    const unsubscribe = vi.fn();
    const obs = makeObservable<number>(unsubscribe);
    const d = drive<number, UnknownError>();
    Stream.fromObservable(obs).run(makeRootEnv(), d.sink);

    d.cancel();
    expect(unsubscribe).toHaveBeenCalledTimes(1);

    // 해제 후 도착한 next/complete는 무시된다.
    obs.next(1);
    obs.complete();
    expect(d.values).toEqual([]);
    expect(d.exits).toEqual([]);
  });

  it('종료(complete) 후 도착한 next는 무시한다', () => {
    const obs = makeObservable<number>();
    const d = drive<number, UnknownError>();
    Stream.fromObservable(obs).run(makeRootEnv(), d.sink);

    obs.next(1);
    obs.complete();
    obs.next(2); // 무시
    expect(d.values).toEqual([1]);
    expect(d.exits).toHaveLength(1);
  });

  it('scope.close가 구독을 해제한다(백스톱)', () => {
    const unsubscribe = vi.fn();
    const obs = makeObservable<number>(unsubscribe);
    const env = makeRootEnv();
    const d = drive<number, UnknownError>();
    Stream.fromObservable(obs).run(env, d.sink);

    env.scope.close({ _tag: 'Interrupt' });
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('객체형 unsubscribe 핸들(RxJS Subscription)도 해제한다', () => {
    const unsubscribe = vi.fn();
    const obs = {
      subscribe(_observer: ObservableObserver<number>) {
        return { unsubscribe };
      },
    };
    const d = drive<number, UnknownError>();
    Stream.fromObservable(obs).run(makeRootEnv(), d.sink);

    d.cancel();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('subscribe 도중 동기 complete해도 늦게 도착한 핸들을 해제한다(누수 방지)', () => {
    const unsubscribe = vi.fn();
    // 핸들은 반환값으로만 주면서 subscribe 도중 동기적으로 next+complete한다.
    const sync = {
      subscribe(o: ObservableObserver<number>) {
        o.next?.(1);
        o.complete?.();
        return unsubscribe;
      },
    };
    const d = drive<number, UnknownError>();
    Stream.fromObservable(sync).run(makeRootEnv(), d.sink);

    expect(d.values).toEqual([1]);
    expect(d.exits).toHaveLength(1);
    expect(Exit.isSuccess(d.exits[0])).toBe(true);
    expect(unsubscribe).toHaveBeenCalledTimes(1); // 핸들이 늦게 와도 해제된다
  });

  it('subscribe 도중 동기 error도 늦게 도착한 핸들을 해제한다', () => {
    const unsubscribe = vi.fn();
    const sync = {
      subscribe(o: ObservableObserver<number>) {
        o.error?.(new Error('sync boom'));
        return unsubscribe;
      },
    };
    const d = drive<number, UnknownError>();
    Stream.fromObservable(sync).run(makeRootEnv(), d.sink);

    expect(d.exits).toHaveLength(1);
    expect(Exit.isFailure(d.exits[0])).toBe(true);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('Symbol.observable interop을 따라간다', () => {
    const inner = makeObservable<number>();
    // impl과 동일한 interop 키(observableSymbol())로 노출 — 환경의 Symbol.observable 유무와 무관하게
    // 추종한다. subscribe 없이 interop만 가진 입력이라 캐스트가 있어야 한다.
    const wrapper = {
      [observableSymbol()]: () => inner,
    } as unknown as ObservableLike<number>;
    const d = drive<number, UnknownError>();

    Stream.fromObservable(wrapper).run(makeRootEnv(), d.sink);

    inner.next(7);
    expect(d.values).toEqual([7]);
  });
});

/** ES 제안의 start 훅까지 받는 observer — 공개 ObservableObserver에는 없는 지역 모양이다. */
type StartObserver<A> = ObservableObserver<A> & {
  start?: (subscription: Unsubscribe) => void;
};

function failureDefect(exit: Exit<void, UnknownError> | undefined): unknown {
  if (exit === undefined || !Exit.isFailure(exit)) return 'no-failure';
  return Exit.isUnknownError(exit.error) ? exit.error.defect : 'typed';
}

describe('fromObservable 오류 경계', () => {
  let captured: ReturnType<typeof captureUnhandled>;
  beforeEach(() => {
    captured = captureUnhandled();
  });
  afterEach(() => {
    captured.restore();
  });

  it('비동기 error 뒤 teardown이 던져도 Failure 종료가 도착하고 teardown throw는 보고된다', async () => {
    const teardownError = new Error('td-boom');
    const obs = makeObservable<number>(() => {
      throw teardownError;
    });
    const d = drive<number, UnknownError>();
    Stream.fromObservable(obs).run(makeRootEnv(), d.sink);

    expect(() => obs.error(new Error('src'))).not.toThrow();
    expect(d.exits).toHaveLength(1);
    expect((failureDefect(d.exits[0]) as Error).message).toBe('src');

    await captured.flush();
    expect(captured.errors).toEqual([teardownError]);
  });

  it('complete 뒤 teardown이 던져도 Success 종료가 도착한다', async () => {
    const teardownError = new Error('td-boom');
    const obs = makeObservable<number>(() => {
      throw teardownError;
    });
    const d = drive<number, UnknownError>();
    Stream.fromObservable(obs).run(makeRootEnv(), d.sink);

    expect(() => obs.complete()).not.toThrow();
    expect(d.exits).toEqual([Exit.success]);

    await captured.flush();
    expect(captured.errors).toEqual([teardownError]);
  });

  it('subscribe 도중 동기 종료 뒤 늦은 핸들의 teardown throw는 run 밖으로 새지 않는다 — flatMap inner의 성공이 바깥 Failure가 되지 않는다', async () => {
    const latchError = new Error('latch-boom');
    const src: ObservableLike<number> = {
      subscribe(o) {
        o.next?.(5);
        o.complete?.();
        return () => {
          throw latchError;
        };
      },
    };

    const { values, exit } = collect(
      Stream.of(1).flatMap(() => Stream.fromObservable(src))
    );

    expect(values).toEqual([5]);
    expect(exit).toEqual(Exit.success);
    await captured.flush();
    expect(captured.errors).toEqual([latchError]);
  });

  it('subscribe가 핸들 없이(null·undefined) 돌아오면 해제는 아무것도 하지 않는다', async () => {
    for (const nothing of [null, undefined]) {
      const bare = {
        subscribe(o: ObservableObserver<number>) {
          o.next?.(1);
          o.complete?.();
          return nothing as unknown as Unsubscribe;
        },
      };

      const { values, exit } = collect(Stream.fromObservable(bare));

      expect(values).toEqual([1]);
      expect(exit).toEqual(Exit.success);
    }
    await captured.flush();
    expect(captured.errors).toEqual([]);
  });

  it('하류 Cancel 경로의 teardown throw는 Cancel 호출부로 전파되고 보고하지 않는다', async () => {
    const obs = makeObservable<number>(() => {
      throw new Error('cancel-td');
    });
    const d = drive<number, UnknownError>();
    Stream.fromObservable(obs).run(makeRootEnv(), d.sink);

    expect(() => d.cancel()).toThrow('cancel-td');

    await captured.flush();
    expect(captured.errors).toEqual([]);
  });

  it('scope backstop의 teardown throw는 Scope가 격리하고 보고한다', async () => {
    const teardownError = new Error('td');
    const obs = makeObservable<number>(() => {
      throw teardownError;
    });
    const env = makeRootEnv();
    Stream.fromObservable(obs).run(env, drive<number, UnknownError>().sink);

    expect(() => env.scope.close(Exit.interrupt)).not.toThrow();

    await captured.flush();
    expect(captured.errors).toEqual([teardownError]);
  });

  it('teardown이 던지는 비동기 error도 toAsyncIterable 소비자는 reject로 받는다', async () => {
    const sourceError = new Error('src');
    const teardownError = new Error('td');
    const obs = makeObservable<number>(() => {
      throw teardownError;
    });
    const iterator = Stream.fromObservable(obs).toAsyncIterable();

    const first = iterator.next();
    obs.next(1);
    await expect(first).resolves.toEqual({ value: 1, done: false });
    const second = iterator.next();
    obs.error(sourceError);
    await expect(second).rejects.toBe(sourceError);

    await captured.flush();
    expect(captured.errors).toEqual([teardownError]);
  });

  it('외래 subscribe의 동기 throw는 그 구독의 Failure(UnknownError)라 하류 catchAll이 잡는다', async () => {
    const throwing: ObservableLike<number> = {
      subscribe() {
        throw new Error('subscribe-boom');
      },
    };

    const { values, exit } = collect(
      Stream.fromObservable(throwing).catchAll(error =>
        Stream.of(
          Exit.isUnknownError(error) ? (error.defect as Error).message : 'typed'
        )
      )
    );

    expect(values).toEqual(['subscribe-boom']);
    expect(exit).toEqual(Exit.success);
    await captured.flush();
    expect(captured.errors).toEqual([]);
  });

  it('Symbol.observable이 subscribe 없는 값을 주면 Failure(UnknownError(TypeError))다', async () => {
    const bad = {
      [observableSymbol()]: () => ({}),
    } as unknown as ObservableLike<number>;
    const defects: unknown[] = [];

    collect(
      Stream.fromObservable(bad).catchAll(error => {
        defects.push(Exit.isUnknownError(error) ? error.defect : error);
        return Stream.of(0);
      })
    );

    expect(defects).toHaveLength(1);
    expect(defects[0]).toBeInstanceOf(TypeError);
    expect((defects[0] as TypeError).message).toContain(
      'Stream.fromObservable'
    );
    await captured.flush();
    expect(captured.errors).toEqual([]);
  });

  it('외래 setup throw는 run 밖으로 새지 않는다 — Start 뒤 Failure 1회', async () => {
    const throwing: ObservableLike<number> = {
      subscribe() {
        throw new Error('subscribe-boom');
      },
    };
    const r = recordSignals<number>();

    expect(() =>
      Stream.fromObservable(throwing).run(makeRootEnv(), r.sink)
    ).not.toThrow();

    expect(r.log).toEqual(['Start', 'Terminate:Failure:UE(subscribe-boom)']);
    await captured.flush();
    expect(captured.errors).toEqual([]);
  });

  it('외래 subscribe가 start로 핸들을 준 뒤 던지면 그 핸들을 해제하고 Failure로 끝낸다', async () => {
    const unsubscribe = vi.fn();
    const throwing: ObservableLike<number> = {
      subscribe(o) {
        (o as StartObserver<number>).start?.({ unsubscribe });
        throw new Error('after-start-boom');
      },
    };
    const r = recordSignals<number>();

    Stream.fromObservable(throwing).run(makeRootEnv(), r.sink);

    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(r.log).toEqual(['Start', 'Terminate:Failure:UE(after-start-boom)']);
    await captured.flush();
    expect(captured.errors).toEqual([]);
  });

  it('하류 정산으로 끝난 구독에서 외래 subscribe가 던지면 종료를 더 보내지 않고 보고한다', async () => {
    const foreignError = new Error('late-subscribe-boom');
    const src: ObservableLike<number> = {
      subscribe(o) {
        o.next?.(1);
        throw foreignError;
      },
    };
    const r = recordSignals<number>('Push');

    expect(() =>
      Stream.fromObservable(src).run(makeRootEnv(), r.sink)
    ).not.toThrow();

    expect(r.log).toEqual([
      'Start',
      'Push:1',
      'Terminate:Failure:UE(raw-boom)',
    ]);
    await captured.flush();
    expect(captured.errors).toEqual([foreignError]);
  });

  it('외래 subscribe 도중 부모가 scope를 닫은 뒤 subscribe가 던지면 종료를 보내지 않고 보고한다', async () => {
    const env = makeRootEnv();
    const foreignError = new Error('closed-subscribe-boom');
    const src: ObservableLike<number> = {
      subscribe() {
        env.scope.close(Exit.interrupt);
        throw foreignError;
      },
    };
    const r = recordSignals<number>();

    expect(() => Stream.fromObservable(src).run(env, r.sink)).not.toThrow();

    expect(r.log).toEqual(['Start']);
    await captured.flush();
    expect(captured.errors).toEqual([foreignError]);
  });

  it('외래 subscribe 도중 동기 배달의 하류 throw는 외래 생산자로 돌아가지 않는다', async () => {
    let producerSaw: unknown;
    const src: ObservableLike<number> = {
      subscribe(o) {
        try {
          o.next?.(1);
        } catch (error) {
          producerSaw = error;
        }
        o.next?.(2);
        return () => {};
      },
    };
    const r = recordSignals<number>('Push');

    expect(() =>
      Stream.fromObservable(src).run(makeRootEnv(), r.sink)
    ).not.toThrow();

    expect(producerSaw).toBeUndefined();
    expect(r.log).toEqual([
      'Start',
      'Push:1',
      'Terminate:Failure:UE(raw-boom)',
    ]);
    await captured.flush();
    expect(captured.errors).toEqual([]);
  });

  it('비동기 next의 하류 throw가 Cancel 뒤의 것이면 생산자는 보지 않고 보고된다', async () => {
    const unsubscribe = vi.fn();
    const obs = makeObservable<number>(unsubscribe);
    const consumerError = new Error('consumer-boom');
    Stream.fromObservable(obs).toCallbag()(0, ((type: number) => {
      if (type === 1) throw consumerError;
    }) as unknown as Callbag<number, unknown>);

    expect(() => obs.next(1)).not.toThrow();

    expect(unsubscribe).toHaveBeenCalledTimes(1);
    await captured.flush();
    expect(captured.errors).toEqual([consumerError]);
  });

  it('start(subscription)를 주는 동기 생산자는 하류 take의 Cancel로 subscribe 도중 멈춘다', async () => {
    let emitted = 0;
    const esRange: ObservableLike<number> = {
      subscribe(o) {
        const subscription = {
          closed: false,
          unsubscribe() {
            subscription.closed = true;
          },
        };
        (o as StartObserver<number>).start?.(subscription);
        for (let i = 0; i < 100_000 && !subscription.closed; i += 1) {
          emitted += 1;
          o.next?.(i);
        }
        return subscription;
      },
    };

    const { values, exit } = collect(Stream.fromObservable(esRange).take(1));

    expect(values).toEqual([0]);
    expect(exit).toEqual(Exit.success);
    expect(emitted).toBe(1);
    await captured.flush();
    expect(captured.errors).toEqual([]);
  });

  it('넘긴 observer의 closed를 보는 동기 생산자는 하류 take의 Cancel로 subscribe 도중 멈춘다', async () => {
    let emitted = 0;
    const closedAware: ObservableLike<number> = {
      subscribe(o) {
        for (let i = 0; i < 100_000 && o.closed !== true; i += 1) {
          emitted += 1;
          o.next?.(i);
        }
        return () => {};
      },
    };

    const { values, exit } = collect(
      Stream.fromObservable(closedAware).take(1)
    );

    expect(values).toEqual([0]);
    expect(exit).toEqual(Exit.success);
    expect(emitted).toBe(1);
    await captured.flush();
    expect(captured.errors).toEqual([]);
  });

  it('넘긴 observer의 closed는 종료·Cancel 전에는 false고 하류가 끊으면 true다', async () => {
    let observer: ObservableObserver<number> | undefined;
    const obs: ObservableLike<number> = {
      subscribe(o) {
        observer = o;
        return () => {};
      },
    };
    const d = drive<number, UnknownError>();
    Stream.fromObservable(obs).run(makeRootEnv(), d.sink);

    expect(observer?.closed).toBe(false);
    d.cancel();
    expect(observer?.closed).toBe(true);
    await captured.flush();
    expect(captured.errors).toEqual([]);
  });

  it('하류 배달이 던져 구독이 Failure로 끝나면 넘긴 observer의 closed도 true라 생산이 멈춘다', async () => {
    let emitted = 0;
    const closedAware: ObservableLike<number> = {
      subscribe(o) {
        for (let i = 0; i < 1000 && o.closed !== true; i += 1) {
          emitted += 1;
          o.next?.(i);
        }
        return () => {};
      },
    };
    const r = recordSignals<number>('Push');

    Stream.fromObservable(closedAware).run(makeRootEnv(), r.sink);

    expect(emitted).toBe(1);
    expect(r.log).toEqual([
      'Start',
      'Push:0',
      'Terminate:Failure:UE(raw-boom)',
    ]);
    await captured.flush();
    expect(captured.errors).toEqual([]);
  });

  it('start를 주지 않는 동기 생산자는 subscribe가 돌아올 때까지 멈추지 않는다 — 값은 버린다', async () => {
    let emitted = 0;
    const unsubscribe = vi.fn();
    const syncRange: ObservableLike<number> = {
      subscribe(o) {
        for (let i = 0; i < 1000; i += 1) {
          emitted += 1;
          o.next?.(i);
        }
        o.complete?.();
        return unsubscribe;
      },
    };

    const { values, exit } = collect(Stream.fromObservable(syncRange).take(1));

    expect(values).toEqual([0]);
    expect(exit).toEqual(Exit.success);
    expect(emitted).toBe(1000);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    await captured.flush();
    expect(captured.errors).toEqual([]);
  });

  it('toObservable round trip은 take의 Cancel을 상류까지 전한다 — 상류는 한 번만 당겨진다', async () => {
    const counter = pullCounter(1000);

    const { values, exit } = collect(
      Stream.fromObservable<number>(counter.stream.toObservable()).take(1)
    );

    expect(values).toEqual([0]);
    expect(exit).toEqual(Exit.success);
    expect(counter.pulls()).toBe(1);
    await captured.flush();
    expect(captured.errors).toEqual([]);
  });

  it('이미 UnknownError인 오류는 다시 감싸지 않는다 — toObservable round trip은 한 겹이다', async () => {
    const boom = new Error('defect');

    const { exit } = collect(
      Stream.fromObservable<number>(
        Stream.of(1)
          .map((): number => {
            throw boom;
          })
          .toObservable()
      )
    );

    expect(failureDefect(exit)).toBe(boom);
    await captured.flush();
    expect(captured.errors).toEqual([]);
  });

  it('외래 error가 이미 UnknownError면 그 값 그대로 Failure에 싣는다', async () => {
    const obs = makeObservable<number>();
    const d = drive<number, UnknownError>();
    Stream.fromObservable(obs).run(makeRootEnv(), d.sink);
    const defect = Exit.unknownError(new Error('defect'));

    obs.error(defect);

    expect(d.exits).toHaveLength(1);
    const [exit] = d.exits;
    expect(Exit.isFailure(exit) && exit.error).toBe(defect);
    await captured.flush();
    expect(captured.errors).toEqual([]);
  });

  it('브랜드 없는 같은 모양의 외래 오류는 감싼다', async () => {
    const obs = makeObservable<number>();
    const d = drive<number, UnknownError>();
    Stream.fromObservable(obs).run(makeRootEnv(), d.sink);
    const lookalike = { _tag: 'UnknownError', defect: 1 };

    obs.error(lookalike);

    expect(failureDefect(d.exits[0])).toBe(lookalike);
    await captured.flush();
    expect(captured.errors).toEqual([]);
  });

  it('닫힌 scope로 run하면 Start만 보내고 외래 subscribe를 열지 않는다', async () => {
    const subscribe = vi.fn(() => () => {});
    const env = makeRootEnv();
    env.scope.close(Exit.success);
    const r = recordSignals<number>();

    Stream.fromObservable<number>({ subscribe }).run(env, r.sink);

    expect(subscribe).not.toHaveBeenCalled();
    expect(r.log).toEqual(['Start']);
    await captured.flush();
    expect(captured.errors).toEqual([]);
  });

  it('Start 배달이 던지면 run 호출부가 받고 외래 subscribe는 열리지 않는다', async () => {
    const subscribe = vi.fn(() => () => {});
    const r = recordSignals<number>('Start', 'start-boom');

    expect(() =>
      Stream.fromObservable<number>({ subscribe }).run(makeRootEnv(), r.sink)
    ).toThrow('start-boom');

    expect(subscribe).not.toHaveBeenCalled();
    expect(r.log).toEqual(['Start']);
    await captured.flush();
    expect(captured.errors).toEqual([]);
  });

  it('fx Stream은 ObservableLike가 아니다 — 타입이 거르고 캐스트로 와도 생성 시점에 TypeError다', async () => {
    expect(() =>
      // @ts-expect-error fx Stream은 run을 가져 ObservableLike의 run?: never에 막힌다
      Stream.fromObservable(Stream.of(1))
    ).toThrow(TypeError);
    await captured.flush();
    expect(captured.errors).toEqual([]);
  });
});
