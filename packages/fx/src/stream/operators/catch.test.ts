import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { makeRootEnv } from '@/core/env';
import { Exit, type UnknownError } from '@/core/exit';
import { Effect } from '@/effect';
import { Stream } from '@/stream';
import { push, start, terminate } from '@/stream/sink-signal';
import { Subject } from '@/stream/subject';
import {
  type Sink,
  SinkSignalKind,
  type Talkback,
  TalkbackKind,
} from '@/stream/types';
import { captureUnhandled, collect, drive, listenerSource } from '@/test-utils';

const captured: Array<ReturnType<typeof captureUnhandled>> = [];
const capture = () => {
  const c = captureUnhandled();
  captured.push(c);
  return c;
};
afterEach(() => {
  for (const c of captured.splice(0).reverse()) c.restore();
});

/** scope finalizer로 자기 해제 exit를 log에 남기고 곧장 error로 끝나는 상류. */
const failingWithRelease = <E>(error: E, log: string[]) =>
  Stream.make<never, E, never>((env, sink) => {
    env.scope.addFinalizer(exit =>
      log.push(
        `release:${exit._tag}${Exit.isFailure(exit) ? `:${JSON.stringify(exit.error)}` : ''}`
      )
    );
    sink(start(() => {}));
    sink(terminate(Exit.fail(error)));
  });

/** 신호를 문자열로 기록하는 raw sink. */
const recordingSink =
  <A, E>(log: string[], onPush?: (value: A) => void): Sink<A, E> =>
  signal => {
    if (signal.tag === SinkSignalKind.Start) {
      log.push('start');
    } else if (signal.tag === SinkSignalKind.Push) {
      log.push(`push:${String(signal.value)}`);
      onPush?.(signal.value);
    } else {
      const exit = signal.exit;
      log.push(
        Exit.isFailure(exit) && Exit.isUnknownError(exit.error)
          ? `terminate:UE(${(exit.error.defect as Error).message})`
          : `terminate:${exit._tag}`
      );
    }
  };

/** Failure(UnknownError(defect))인지 본다. */
const isDefectFailure = (
  exit: Exit<unknown, unknown> | undefined,
  defect: unknown
): boolean =>
  exit !== undefined &&
  Exit.isFailure(exit) &&
  Exit.isUnknownError(exit.error) &&
  exit.error.defect === defect;

describe('catch — 전환 창의 하류 Cancel', () => {
  it('handler 팩토리 안에서 하류가 떠나면 handler를 구독하지 않는다 — 리스너·Subject sink가 안 남는다', () => {
    const errors = Subject.make<string | UnknownError, never>();
    const fallback = Subject.make<number, never>();
    const target = new EventTarget();
    const live = new Set<unknown>();
    const add = target.addEventListener.bind(target);
    target.addEventListener = (type, listener, options) => {
      live.add(listener);
      add(type, listener, options);
    };
    let delivered = 0;
    const exits: string[] = [];
    for (const handler of [
      () => listenerSource(target, 'x').map(() => 0),
      () => fallback.asStream(),
    ]) {
      // 터미널이 root scope를 닫지 않게 raw run으로 구동한다 — 닫힌 scope면 handler가 획득 없이 끝난다.
      Stream.fail('e')
        .catchAll(error => {
          errors.push(error); // takeUntil이 여기서 하류를 끊는다
          return handler().tap(() => (delivered += 1));
        })
        .takeUntil(errors.asStream())
        .run(makeRootEnv(), signal => {
          if (signal.tag === SinkSignalKind.Start) {
            signal.talkback(TalkbackKind.Pull);
          } else if (signal.tag === SinkSignalKind.Terminate) {
            exits.push(signal.exit._tag);
          }
        });
    }
    target.dispatchEvent(new Event('x'));
    fallback.push(1);

    expect(exits).toEqual(['Success', 'Success']);
    expect(live.size).toBe(0);
    expect(delivered).toBe(0);
  });

  it('handler 팩토리 안에서 하류가 떠나면 돌려받은 handler를 run하지 않는다', () => {
    const log: string[] = [];
    let talkback: Talkback = () => {};
    Stream.fail('e')
      .catchAll(() => {
        talkback(TalkbackKind.Cancel);
        return Stream.make<number, never, never>((_env, sink) => {
          log.push('handler-run');
          sink(start(() => {}));
        });
      })
      .run(makeRootEnv(), signal => {
        if (signal.tag === SinkSignalKind.Start) {
          talkback = signal.talkback;
        }
        recordingSink<number, never>(log)(signal);
      });
    expect(log).toEqual(['start']);
  });

  it('하류가 떠난 뒤 늦게 온 handler Start에는 Cancel을 보낸다', () => {
    const log: string[] = [];
    let greet = () => {};
    const lateHandler = Stream.make<number, never, never>((_env, sink) => {
      greet = () =>
        sink(
          start(signal =>
            log.push(signal === TalkbackKind.Cancel ? 'cancel' : 'pull')
          )
        );
    });
    const subj = Subject.make<number, string>();
    const dispose = subj
      .asStream()
      .catchAll(() => lateHandler)
      .subscribe({});
    subj.terminate(Exit.fail('e'));
    dispose();
    greet();
    expect(log).toEqual(['cancel']);
  });

  it('늦은 handler Start에 보낸 Cancel이 던지면 Start를 배달한 쪽으로 넘기지 않고 보고한다', async () => {
    const c = capture();
    const cancelBoom = new Error('late-cancel');
    let greet = () => {};
    const lateHandler = Stream.make<number, never, never>((_env, sink) => {
      greet = () =>
        sink(
          start(signal => {
            if (signal === TalkbackKind.Cancel) throw cancelBoom;
          })
        );
    });
    const subj = Subject.make<number, string>();
    const dispose = subj
      .asStream()
      .catchAll(() => lateHandler)
      .subscribe({});
    subj.terminate(Exit.fail('e'));
    dispose();
    expect(() => greet()).not.toThrow();
    await c.flush();
    expect(c.errors).toEqual([cancelBoom]);
  });

  it('하류가 떠난 뒤 handler 팩토리가 던지면 종료를 보내지 않고 훅으로 보고한다', async () => {
    const c = capture();
    const log: string[] = [];
    let talkback: Talkback = () => {};
    const boom = new Error('after-cancel');
    Stream.fail('e')
      .catchAll((): Stream<number, never, never> => {
        talkback(TalkbackKind.Cancel);
        throw boom;
      })
      .run(makeRootEnv(), signal => {
        if (signal.tag === SinkSignalKind.Start) {
          talkback = signal.talkback;
          talkback(TalkbackKind.Pull);
        }
        recordingSink<number, never>(log)(signal);
      });
    await c.flush();
    expect(log).toEqual(['start']);
    expect(c.errors).toEqual([boom]);
  });
});

describe('catch — 끝난 상류', () => {
  it('전환 창의 하류 Pull·Cancel은 이미 끝난 상류로 가지 않는다', () => {
    const log: string[] = [];
    let talkback: Talkback = () => {};
    const upstream = Stream.make<never, string, never>((_env, sink) => {
      sink(
        start(signal =>
          log.push(
            signal === TalkbackKind.Cancel ? 'upstream:cancel' : 'upstream:pull'
          )
        )
      );
      sink(terminate(Exit.fail('e')));
    });
    upstream
      .catchAll(() => {
        talkback(TalkbackKind.Pull);
        talkback(TalkbackKind.Cancel);
        return Stream.of(1);
      })
      .run(makeRootEnv(), signal => {
        if (signal.tag === SinkSignalKind.Start) {
          talkback = signal.talkback;
        }
      });
    expect(log).toEqual([]);
  });

  it('상류가 종료 뒤에 보낸 신호는 전환 창에서도 하류로 가지 않는다', () => {
    const upstream = Stream.make<number, string, never>((_env, sink) => {
      sink(start(() => {}));
      sink(terminate(Exit.fail('e')));
      sink(push(99)); // 프로토콜 위반 — 종료 뒤 값
    });
    const d = drive<number, never>();
    upstream.catchAll(() => Stream.of(1)).run(makeRootEnv(), d.sink);
    d.pull();
    d.pull();
    expect(d.values).toEqual([1]);
  });

  it('전환 때 닫힌 상류 finalizer가 하류를 끊으면 종료를 보내지도 handler로 넘어가지도 않는다', () => {
    const log: string[] = [];
    let talkback: Talkback = () => {};
    let handlerCalls = 0;
    const upstream = Stream.make<never, string, never>((env, sink) => {
      env.scope.addFinalizer(() => talkback(TalkbackKind.Cancel));
      sink(start(() => {}));
      sink(terminate(Exit.fail('e')));
    });
    upstream
      .catchAll(() => {
        handlerCalls += 1;
        return Stream.of(1);
      })
      .run(makeRootEnv(), signal => {
        if (signal.tag === SinkSignalKind.Start) {
          talkback = signal.talkback;
        }
        recordingSink<number, never>(log)(signal);
      });
    expect(log).toEqual(['start']);
    expect(handlerCalls).toBe(0);
  });
});

describe('catch — 상류의 경계 scope', () => {
  it('매치된 Failure면 실패한 상류의 scope를 그 Failure로 닫은 뒤 handler를 부른다', () => {
    const log: string[] = [];
    const { values } = collect(
      failingWithRelease('e', log).catchAll(() => {
        log.push('handler');
        return Stream.of(1);
      })
    );
    expect(values).toEqual([1]);
    expect(log).toEqual(['release:Failure:"e"', 'handler']);
  });

  it('통과 종료와 하류 Cancel에서는 상류 자원이 구독 scope와 함께 닫힌다', () => {
    for (const scenario of ['success', 'cancel'] as const) {
      const log: string[] = [];
      const env = makeRootEnv();
      const upstream = Stream.make<number, string, never>(
        (upstreamEnv, sink) => {
          upstreamEnv.scope.addFinalizer(exit =>
            log.push(`release:${exit._tag}`)
          );
          sink(
            start(signal => {
              if (signal === TalkbackKind.Cancel) {
                log.push('cancel');
                return;
              }
              sink(push(1));
              sink(terminate(Exit.success));
            })
          );
        }
      );
      const d = drive<number, never>();
      upstream.catchAll(() => Stream.of(0)).run(env, d.sink);
      if (scenario === 'success') {
        d.pull();
      } else {
        d.cancel();
      }
      // catch를 붙였다고 성공·취소 경로의 상류 자원이 먼저 닫히지 않는다.
      expect(log).toEqual(scenario === 'success' ? [] : ['cancel']);
      env.scope.close(Exit.interrupt);
      expect(log.at(-1)).toBe('release:Interrupt');
    }
  });

  it('catchAll 재귀 재시도는 시도마다 그 시도의 자원을 해제한다', () => {
    let released = 0;
    let attempt = 0;
    const releasedAtStart: number[] = [];
    const attemptStream = (): Stream<string, string, never> =>
      Stream.fromEffect(Effect.addFinalizer(() => (released += 1))).flatMap(
        () => {
          attempt += 1;
          releasedAtStart.push(released);
          return attempt < 5 ? Stream.fail('net') : Stream.of('ok');
        }
      );
    const retry = (): Stream<string, string, never> =>
      attemptStream().catchAll(() => retry());
    const { values } = collect(retry());
    expect(values).toEqual(['ok']);
    expect(releasedAtStart).toEqual([0, 1, 2, 3, 4]);
    expect(released).toBe(5);
  });

  it('동기 실패의 전환은 상류 run 프레임이 풀린 뒤에 handler를 구독한다', () => {
    const log: string[] = [];
    const upstream = Stream.make<never, string, never>((_env, sink) => {
      sink(start(() => {}));
      sink(terminate(Exit.fail('e')));
      log.push('upstream-returned');
    });
    collect(
      upstream.catchAll(() =>
        Stream.make<number, never, never>((_env, sink) => {
          log.push('handler-run');
          sink(start(() => {}));
          sink(terminate(Exit.success));
        })
      )
    );
    expect(log).toEqual(['upstream-returned', 'handler-run']);
  });
});

describe('catch — 매치 Failure 뒤의 상류 run throw', () => {
  const afterTerminate = new Error('after-terminate');
  /** 매치될 Failure로 스스로 끝난 뒤 run에서 던지는 상류 — 이중 종료 결함. */
  const failsThenThrows = Stream.make<never, string, never>((_env, sink) => {
    sink(start(() => {}));
    sink(terminate(Exit.fail('e')));
    throw afterTerminate;
  });

  it('상류가 매치 Failure를 보낸 뒤 run에서 던져도 handler로 복구하고 그 throw는 이중 종료로 보고된다', async () => {
    const c = capture();
    const values: number[] = [];
    const exits: Array<Exit<void, unknown>> = [];
    expect(() =>
      failsThenThrows
        .catchAll(() => Stream.of(1))
        .subscribe({
          next: value => values.push(value),
          terminate: exit => exits.push(exit),
        })
    ).not.toThrow();
    expect(values).toEqual([1]);
    expect(exits).toEqual([Exit.success]);
    await c.flush();
    expect(c.errors).toEqual([afterTerminate]);
  });

  it('handler가 Start 뒤에 던지면 그 throw를 호출부로 넘기고 상류 run throw는 보고한다', async () => {
    const c = capture();
    const handlerBoom = new Error('handler-after-start');
    const log: string[] = [];
    expect(() =>
      failsThenThrows
        .catchAll(() =>
          Stream.make<number, never, never>((_env, sink) => {
            sink(start(() => {}));
            throw handlerBoom;
          })
        )
        .run(makeRootEnv(), recordingSink<number, never>(log))
    ).toThrow(handlerBoom);
    expect(log).toEqual(['start']);
    await c.flush();
    expect(c.errors).toEqual([afterTerminate]);
  });
});

describe('catch — handler 반환값', () => {
  const notAStream = (() =>
    Promise.resolve(Stream.of(1))) as unknown as () => Stream<
    number,
    never,
    never
  >;
  const isNotAStreamDefect = (defect: unknown) =>
    defect instanceof TypeError &&
    defect.message === 'catchAll·catchTag: handler must return a Stream';

  it('Stream이 아닌 반환은 동기 상류에서 하류 catchAll이 잡는 Failure(UnknownError(TypeError))다', () => {
    const seen: unknown[] = [];
    const { values, exit } = collect(
      Stream.fail('e')
        .catchAll(notAStream)
        .catchAll(error => {
          seen.push(error);
          return Stream.of(-1);
        })
    );
    expect(values).toEqual([-1]);
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(seen).toHaveLength(1);
    expect(
      Exit.isUnknownError(seen[0]) && isNotAStreamDefect(seen[0].defect)
    ).toBe(true);
  });

  it('Stream이 아닌 반환은 Subject 프레임에서도 생산자로 새지 않고 Failure 1회다', () => {
    const subj = Subject.make<number, string>();
    const exits: Array<Exit<void, unknown>> = [];
    subj
      .asStream()
      .catchAll(notAStream)
      .subscribe({ terminate: e => exits.push(e) });
    expect(() => subj.terminate(Exit.fail('e'))).not.toThrow();
    expect(exits).toHaveLength(1);
    const [exit] = exits;
    expect(
      Exit.isFailure(exit) &&
        Exit.isUnknownError(exit.error) &&
        isNotAStreamDefect(exit.error.defect)
    ).toBe(true);
  });
});

describe('catch — handler run의 시동 실패', () => {
  const boom = new Error('handler-run-boom');
  /** Start를 보내기 전에 run에서 던지는 handler. */
  const throwsBeforeStart = () =>
    Stream.make<number, never, never>(() => {
      throw boom;
    });

  it('비동기 상류 Failure로 전환한 handler가 Start 전에 던지면 Failure(UnknownError) 1회로 끝나고 root scope가 해제된다', async () => {
    const c = capture();
    const released: Array<Exit<unknown, unknown>> = [];
    const exits: Array<Exit<void, unknown>> = [];
    const upstream = Stream.fromPromise<never>(() =>
      Promise.reject(new Error('rej'))
    ).mapError(() => 'rej');
    // finalizer는 catch가 받는 env에 단다 — 상류 몫의 child scope는 전환 때 이미 닫힌다.
    Stream.make<number, never, never>((env, sink) => {
      env.scope.addFinalizer(exit => released.push(exit));
      upstream.catchAll(throwsBeforeStart).run(env, sink);
    }).subscribe({ terminate: exit => exits.push(exit) });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(exits).toHaveLength(1);
    expect(isDefectFailure(exits[0], boom)).toBe(true);
    expect(released).toHaveLength(1);
    expect(isDefectFailure(released[0], boom)).toBe(true);
    await c.flush();
    expect(c.errors).toEqual([]);
  });

  it('호출부 없는 프레임의 종료 배달에서 handler가 Start 전에 던져도 그 프레임으로 새지 않는다', async () => {
    const c = capture();
    const log: string[] = [];
    let fire = () => {};
    const timerLike = Stream.make<never, string, never>((_env, sink) => {
      sink(start(() => {}));
      fire = () => sink(terminate(Exit.fail('e')));
    });
    timerLike
      .catchAll(throwsBeforeStart)
      .run(makeRootEnv(), recordingSink<number, never>(log));
    expect(() => fire()).not.toThrow();
    expect(log).toEqual(['start', 'terminate:UE(handler-run-boom)']);
    await c.flush();
    expect(c.errors).toEqual([]);
  });

  it('동기 상류에서 handler가 Start 전에 던지면 하류 catchAll이 잡는다', () => {
    const seen: unknown[] = [];
    const { values, exit } = collect(
      Stream.fail('e')
        .catchAll(throwsBeforeStart)
        .catchAll(error => {
          seen.push(error);
          return Stream.of(-1);
        })
    );
    expect(values).toEqual([-1]);
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(seen).toHaveLength(1);
    expect(Exit.isUnknownError(seen[0]) && seen[0].defect).toBe(boom);
  });

  it('handler가 Start를 보낸 뒤 run에서 던지면 접지 않고 호출부로 넘긴다 — 하류 catchAll이 잡지 않는다', () => {
    let outerCalls = 0;
    const throwsAfterStart = () =>
      Stream.make<number, never, never>((_env, sink) => {
        sink(start(() => {}));
        throw boom;
      });
    const { values, exit } = collect(
      Stream.fail('e')
        .catchAll(throwsAfterStart)
        .catchAll(() => {
          outerCalls += 1;
          return Stream.of(-1);
        })
    );
    expect(values).toEqual([]);
    expect(outerCalls).toBe(0);
    expect(isDefectFailure(exit, boom)).toBe(true);
  });

  it('handler run이 Start 전에 하류를 끊고 던지면 종료를 지어내지 않고 보고한다', async () => {
    const c = capture();
    const log: string[] = [];
    let talkback: Talkback = () => {};
    Stream.fail('e')
      .catchAll(() =>
        Stream.make<number, never, never>(() => {
          talkback(TalkbackKind.Cancel);
          throw boom;
        })
      )
      .run(makeRootEnv(), signal => {
        if (signal.tag === SinkSignalKind.Start) {
          talkback = signal.talkback;
        }
        recordingSink<number, never>(log)(signal);
      });
    await c.flush();
    expect(log).toEqual(['start']);
    expect(c.errors).toEqual([boom]);
  });

  it('Start 전 시동 실패로 끝낸 뒤 늦게 온 handler Start에는 Pull 없이 Cancel만 보낸다', () => {
    const log: string[] = [];
    const handlerTalk: string[] = [];
    let greet = () => {};
    Stream.fail('e')
      .catchAll(() =>
        Stream.make<number, never, never>((_env, sink) => {
          greet = () =>
            sink(
              start(signal =>
                handlerTalk.push(
                  signal === TalkbackKind.Cancel ? 'cancel' : 'pull'
                )
              )
            );
          throw boom;
        })
      )
      .run(makeRootEnv(), signal => {
        if (signal.tag === SinkSignalKind.Start) {
          signal.talkback(TalkbackKind.Pull);
        }
        recordingSink<number, never>(log)(signal);
      });
    greet();
    expect(log).toEqual(['start', 'terminate:UE(handler-run-boom)']);
    expect(handlerTalk).toEqual(['cancel']);
  });

  it('handler run이 하류를 끊고 늦은 Start를 받은 뒤 던져도 되던지지 않고 보고한다', async () => {
    const c = capture();
    const log: string[] = [];
    const handlerTalk: string[] = [];
    let talkback: Talkback = () => {};
    expect(() =>
      Stream.fail('e')
        .catchAll(() =>
          Stream.make<number, never, never>((_env, sink) => {
            talkback(TalkbackKind.Cancel);
            sink(
              start(signal =>
                handlerTalk.push(
                  signal === TalkbackKind.Cancel ? 'cancel' : 'pull'
                )
              )
            );
            throw boom;
          })
        )
        .run(makeRootEnv(), signal => {
          if (signal.tag === SinkSignalKind.Start) {
            talkback = signal.talkback;
          }
          recordingSink<number, never>(log)(signal);
        })
    ).not.toThrow();
    expect(log).toEqual(['start']);
    expect(handlerTalk).toEqual(['cancel']);
    await c.flush();
    expect(c.errors).toEqual([boom]);
  });
});

describe('catch — 되돌아온 배달 throw', () => {
  it('하류 배달을 관통한 throw가 상류에서 Failure로 되돌아오면 catchAll은 복구하지 않고 통과시킨다', () => {
    const log: string[] = [];
    let handlerCalls = 0;
    // 호출부 없는 프레임의 하류 접촉면을 흉내 낸다 — 배달 throw를 그 구독의 Failure로 정산한다.
    const seamLike = Stream.make<number, never, never>((_env, sink) => {
      sink(start(() => {}));
      try {
        sink(push(1));
      } catch (error) {
        sink(
          terminate(Exit.fail(Exit.unknownError(error)) as Exit<void, never>)
        );
      }
    });
    seamLike
      .catchAll(() => {
        handlerCalls += 1;
        return Stream.of(2);
      })
      .run(
        makeRootEnv(),
        recordingSink<number, never>(log, () => {
          throw new Error('consumer boom');
        })
      );
    expect(handlerCalls).toBe(0);
    expect(log).toEqual(['start', 'push:1', 'terminate:UE(consumer boom)']);
  });

  it('하류가 UnknownError 값 자체를 던져 관통해도 되돌림으로 보고 복구하지 않는다', () => {
    const log: string[] = [];
    let handlerCalls = 0;
    const seamLike = Stream.make<number, never, never>((_env, sink) => {
      sink(start(() => {}));
      try {
        sink(push(1));
      } catch (error) {
        sink(
          terminate(Exit.fail(Exit.unknownError(error)) as Exit<void, never>)
        );
      }
    });
    seamLike
      .catchAll(() => {
        handlerCalls += 1;
        return Stream.of(2);
      })
      .run(
        makeRootEnv(),
        recordingSink<number, never>(log, () => {
          throw Exit.unknownError(new Error('consumer boom'));
        })
      );
    expect(handlerCalls).toBe(0);
    expect(log).toEqual(['start', 'push:1', 'terminate:UE(consumer boom)']);
  });

  it('handler가 받은 UnknownError를 되던지면 Failure의 defect는 원래 throw 값이다', () => {
    const boom = new Error('boom');
    let exit: Exit<void, unknown> | undefined;
    Stream.make<number, never, never>((_env, sink) => {
      sink(start(() => {}));
      sink(terminate(Exit.fail(Exit.unknownError(boom)) as Exit<void, never>));
    })
      .catchAll((error): Stream<number, never, never> => {
        throw error;
      })
      .subscribe({
        terminate: e => {
          exit = e;
        },
      });
    if (exit === undefined || !Exit.isFailure(exit)) {
      throw new Error('Failure여야 한다');
    }
    expect(Exit.isUnknownError(exit.error)).toBe(true);
    const defect = (exit.error as UnknownError).defect;
    expect(defect).toBe(boom);
    expect(Exit.isUnknownError(defect)).toBe(false);
  });

  describe('되돌림이 아닌 Failure는 복구한다', () => {
    const consumerBoom = new Error('consumer boom');
    /** 값 1의 배달에서만 던지는 하류. */
    const throwsOnFirst = (log: string[]) =>
      recordingSink<number, never>(log, value => {
        if (value === 1) throw consumerBoom;
      });
    /** 곧장 Success로 끝나는 handler. */
    const endsAtOnce = Stream.make<number, never, never>((_env, sink) => {
      sink(start(() => {}));
      sink(terminate(Exit.success));
    });

    it('상류가 배달 throw를 삼키고 자기 결함으로 끝나면 catchAll이 그 Failure를 복구한다', () => {
      const log: string[] = [];
      const swallowed: unknown[] = [];
      let handlerCalls = 0;
      const own = new Error('own');
      Stream.make<number, never, never>((_env, sink) => {
        sink(start(() => {}));
        try {
          sink(push(1));
        } catch (error) {
          swallowed.push(error);
        }
        sink(terminate(Exit.fail(Exit.unknownError(own)) as Exit<void, never>));
      })
        .catchAll(() => {
          handlerCalls += 1;
          return endsAtOnce;
        })
        .run(makeRootEnv(), throwsOnFirst(log));
      expect(swallowed).toEqual([consumerBoom]);
      expect(handlerCalls).toBe(1);
      expect(log).toEqual(['start', 'push:1', 'terminate:Success']);
    });

    it('되돌림 판정은 직전 배달만 본다 — 뒤의 배달이 성공했으면 같은 결함의 Failure도 복구한다', () => {
      const log: string[] = [];
      const swallowed: unknown[] = [];
      let handlerCalls = 0;
      Stream.make<number, never, never>((_env, sink) => {
        sink(start(() => {}));
        try {
          sink(push(1));
        } catch (error) {
          swallowed.push(error);
        }
        sink(push(2));
        sink(
          terminate(
            Exit.fail(Exit.unknownError(swallowed[0])) as Exit<void, never>
          )
        );
      })
        .catchAll(() => {
          handlerCalls += 1;
          return endsAtOnce;
        })
        .run(makeRootEnv(), throwsOnFirst(log));
      expect(swallowed).toEqual([consumerBoom]);
      expect(handlerCalls).toBe(1);
      expect(log).toEqual(['start', 'push:1', 'push:2', 'terminate:Success']);
    });
  });
});

describe('오류 연산자 관용구의 한계', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('횟수를 센 재귀 catchAll은 남은 횟수가 0이면 마지막 실패를 그대로 낸다', () => {
    let attempts = 0;
    const load = Stream.make<never, string, never>((_env, sink) => {
      attempts += 1;
      sink(start(() => {}));
      sink(terminate(Exit.fail(`net-${attempts}`)));
    });
    const retry = (left: number): Stream<never, string | UnknownError, never> =>
      load.catchAll(error => (left > 0 ? retry(left - 1) : Stream.fail(error)));
    const { exit } = collect(retry(2));
    expect(attempts).toBe(3);
    expect(Exit.isFailure(exit) && exit.error).toBe('net-3');
  });

  it('takeUntil(sleep)은 시간 초과를 Success로 자르고, 실패하는 notifier면 태그 Failure로 끝난다', () => {
    vi.useFakeTimers();
    const cut: string[] = [];
    Stream.interval(10)
      .takeUntil(Stream.sleep(25))
      .subscribe({ terminate: exit => cut.push(exit._tag) });
    const timedOut: Array<Exit<void, unknown>> = [];
    const values: number[] = [];
    Stream.interval(10)
      .takeUntil(
        Stream.sleep(25).flatMap(() =>
          Stream.fail({ _tag: 'Timeout' as const })
        )
      )
      .subscribe({
        next: v => values.push(v),
        terminate: exit => timedOut.push(exit),
      });
    vi.advanceTimersByTime(30);
    expect(cut).toEqual(['Success']);
    expect(values).toEqual([0, 1]);
    expect(timedOut).toEqual([Exit.fail({ _tag: 'Timeout' })]);
    expect(vi.getTimerCount()).toBe(0);
  });
});
