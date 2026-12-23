import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';

import { Exit, Stream, Subject } from '@/index';
import { push, start, terminate } from '@/stream/sink-signal';
import { type Talkback, TalkbackKind } from '@/stream/types';
import {
  callbagConsumer,
  captureUnhandled,
  countedHub,
  describeExit,
  interruptAfterOne,
  messagesOf,
  scriptedMember,
} from '@/test-utils';

/** Pull마다 값 하나를 내고 Cancel에서 던지는 상류 — 종료 원인은 scope finalizer로 본다. */
const cancelThrowing = (exits: Array<Exit<unknown, unknown>>) =>
  Stream.make<number, never, never>((env, sink) => {
    env.scope.addFinalizer(exit => exits.push(exit));
    const talkback: Talkback = signal => {
      if (signal === TalkbackKind.Cancel) throw new Error('cancel-boom');
      sink(push(1));
    };
    sink(start(talkback));
  });

describe('toAsyncIterable terminal', () => {
  it('for await로 모든 값을 순서대로 수집한다', async () => {
    const out: number[] = [];
    for await (const x of Stream.of(1, 2, 3).toAsyncIterable()) {
      out.push(x);
    }
    expect(out).toEqual([1, 2, 3]);
  });

  it('빈 스트림은 즉시 완료된다', async () => {
    const out: number[] = [];
    for await (const x of Stream.of<number>().toAsyncIterable()) {
      out.push(x);
    }
    expect(out).toEqual([]);
  });

  it('Failure는 for await에서 throw된다', async () => {
    const run = async () => {
      for await (const _x of Stream.fail('boom').toAsyncIterable()) {
        /* 도달 안 함 */
      }
    };
    await expect(run()).rejects.toBe('boom');
  });

  it('Failure 전달 후 next()는 done을 반환한다(재-throw 안 함)', async () => {
    const it = Stream.fail('boom').toAsyncIterable();
    await expect(it.next()).rejects.toBe('boom');
    await expect(it.next()).resolves.toEqual({ value: undefined, done: true });
  });

  it('operator 체인(map/take)과 함께 동작한다', async () => {
    const out: number[] = [];
    for await (const x of Stream.of(1, 2, 3, 4)
      .map(x => x * 10)
      .take(2)
      .toAsyncIterable()) {
      out.push(x);
    }
    expect(out).toEqual([10, 20]);
  });

  it('async 소스(fromAsyncIterable)를 round-trip한다', async () => {
    async function* gen() {
      yield 1;
      yield 2;
      yield 3;
    }
    const out: number[] = [];
    for await (const x of Stream.fromAsyncIterable(gen()).toAsyncIterable()) {
      out.push(x);
    }
    expect(out).toEqual([1, 2, 3]);
  });

  it('[Symbol.asyncIterator]는 self를 반환한다', () => {
    const it = Stream.of(1).toAsyncIterable();
    expect(it[Symbol.asyncIterator]()).toBe(it);
  });

  it('핫 소스(Subject) — pull 없이 도착한 값은 버퍼됐다 순서대로 전달된다', async () => {
    const subj = Subject.make<number>();
    const it = subj.asStream().toAsyncIterable();
    const p1 = it.next(); // 구독 시작(run) + pending 등록
    subj.push(10); // pending resolve
    expect(await p1).toEqual({ value: 10, done: false });
    subj.push(20); // pending 없음 → 버퍼
    subj.push(30); // 버퍼
    expect(await it.next()).toEqual({ value: 20, done: false }); // 버퍼에서
    expect(await it.next()).toEqual({ value: 30, done: false });
    subj.terminate(Exit.success);
    expect(await it.next()).toEqual({ value: undefined, done: true });
  });

  it('return()(=조기 break)은 상류를 취소하고 이후 next()는 done', async () => {
    const subj = Subject.make<number>();
    const { hub, counter } = countedHub(subj);
    const it = hub.toAsyncIterable();
    const p1 = it.next();
    subj.push(1);
    expect(await p1).toEqual({ value: 1, done: false });
    expect(counter.subscribers).toBe(1);
    await it.return?.(); // 취소
    expect(counter.subscribers).toBe(0);
    subj.push(2); // 취소 후 → 무시(구독 해제됨)
    expect(await it.next()).toEqual({ value: undefined, done: true });
  });

  it('break로 빠져나오면 return()이 호출돼 정리된다', async () => {
    const out: number[] = [];
    const exits: Array<Exit<unknown, unknown>> = [];
    for await (const x of scriptedMember([1, 2, 3, 4, 5], {
      exhaust: 'complete',
      onRelease: exit => exits.push(exit),
    }).toAsyncIterable()) {
      out.push(x);
      if (out.length === 2) break;
    }
    expect(out).toEqual([1, 2]);
    expect(exits).toEqual([Exit.interrupt]);
  });

  it('동기 host-throw(operator user-fn) → next() reject 후 done(wedge 없음)', async () => {
    const it = Stream.of(1, 2, 3)
      .map(x => {
        if (x === 1) throw new Error('boom');
        return x;
      })
      .toAsyncIterable();
    await expect(it.next()).rejects.toThrow('boom'); // host-throw가 Failure로 표면화
    await expect(it.next()).resolves.toEqual({ value: undefined, done: true }); // 재호출은 done(wedge 아님)
  });

  it('버퍼에 값이 남은 채 Failure가 와도 값 먼저 → throw 1회 → 이후 done', async () => {
    const subj = Subject.make<number, string>();
    const it = subj.asStream().toAsyncIterable();
    const p1 = it.next();
    subj.push(1);
    await p1;
    subj.push(2); // 버퍼
    subj.push(3); // 버퍼
    subj.terminate(Exit.fail('boom'));
    expect(await it.next()).toEqual({ value: 2, done: false }); // 버퍼 먼저
    expect(await it.next()).toEqual({ value: 3, done: false });
    await expect(it.next()).rejects.toBe('boom'); // 그다음 Failure 1회
    expect(await it.next()).toEqual({ value: undefined, done: true }); // 이후 done
  });

  it('return()은 남은 버퍼를 폐기한다 — 취소 뒤에는 stale 값이 흐르지 않는다', async () => {
    const subj = Subject.make<number>();
    const it = subj.asStream().toAsyncIterable();
    const p1 = it.next();
    subj.push(1);
    expect(await p1).toEqual({ value: 1, done: false });
    subj.push(2); // pending 없음 → 버퍼
    subj.push(3); // 버퍼

    await it.return?.(); // 조기 break — 상류 취소 + scope Interrupt

    // 취소한 iterator를 다시 도는 소비자(재시도 루프·Array.fromAsync)가 해제된 구독의 값을 받으면 안 된다.
    expect(await it.next()).toEqual({ value: undefined, done: true });
    expect(await it.next()).toEqual({ value: undefined, done: true });
  });

  it('스트림이 먼저 끝난 뒤의 return()도 남은 버퍼를 버린다 — 이후 next()는 done', async () => {
    const subj = Subject.make<number>();
    const it = subj.asStream().toAsyncIterable();
    const p1 = it.next();
    subj.push(1);
    await p1;
    subj.push(2);
    subj.push(3);
    subj.terminate(Exit.success);
    expect(await it.return!()).toEqual({ value: undefined, done: true });
    expect(await it.next()).toEqual({ value: undefined, done: true });
  });

  it('스트림이 먼저 끝난 뒤의 throw(e)도 남은 버퍼를 버리고 e로 reject한다', async () => {
    const subj = Subject.make<number>();
    const it = subj.asStream().toAsyncIterable();
    const p1 = it.next();
    subj.push(1);
    await p1;
    subj.push(2);
    subj.push(3);
    subj.terminate(Exit.success);
    const original = new Error('late-throw');
    await expect(it.throw!(original)).rejects.toBe(original);
    expect(await it.next()).toEqual({ value: undefined, done: true });
  });
});

describe('toAsyncIterable — 실패 정산·해지·출구', () => {
  it('run 프레임에 도착한 throw로 reject할 때 확보한 talkback에 Cancel을 보낸다 — hot 상류에 구독이 남지 않는다', async () => {
    const subj = Subject.make<number>();
    const { hub, counter } = countedHub(subj);
    // hot 구독을 쥔 뒤 던지는 파이프라인 결함 — 그 구독을 놓을 수 있는 것은 터미널의 Cancel뿐이다.
    const it = Stream.make<number, never, never>((env, sink) => {
      hub.run(env, sink);
      throw new Error('run-boom');
    }).toAsyncIterable();

    await expect(it.next()).rejects.toThrow('run-boom');
    expect(counter.subscribers).toBe(0);
  });

  it('run throw를 정산하는 Cancel에 상류가 동기로 종료를 답해도 next()는 그 throw로 reject한다 — 래치가 Cancel보다 먼저 선다', async () => {
    const exits: Array<Exit<unknown, unknown>> = [];
    const it = Stream.make<number, never, never>((env, sink) => {
      env.scope.addFinalizer(exit => exits.push(exit));
      sink(
        start(signal => {
          if (signal === TalkbackKind.Cancel) {
            sink(terminate(Exit.success));
          }
        })
      );
      throw new Error('run boom');
    }).toAsyncIterable();

    await expect(it.next()).rejects.toThrow('run boom');
    expect(await it.next()).toEqual({ value: undefined, done: true });
    expect(exits.map(describeExit)).toEqual(['Failure:UE(run boom)']);
  });

  it('return()은 상류 Cancel throw를 rejected Promise로 싣는다 — 동기로 던지지 않는다', async () => {
    const exits: Array<Exit<unknown, unknown>> = [];
    const it = cancelThrowing(exits).toAsyncIterable();
    expect(await it.next()).toEqual({ value: 1, done: false });

    let result: Promise<IteratorResult<number>> | undefined;
    expect(() => {
      result = it.return!();
    }).not.toThrow();
    await expect(result).rejects.toThrow('cancel-boom');
    expect(exits).toEqual([Exit.interrupt]); // Cancel이 던져도 scope는 닫힌다
  });

  it('throw(e)는 상류를 끊고 e로 reject한다 — yield* 위임이 원 오류를 보존한다', async () => {
    const exits: Array<Exit<unknown, unknown>> = [];
    const source = Stream.make<number, never, never>((env, sink) => {
      env.scope.addFinalizer(exit => exits.push(exit));
      let i = 0;
      sink(
        start(signal => {
          if (signal === TalkbackKind.Pull) {
            sink(push(i++));
          }
        })
      );
    });
    async function* outer() {
      yield* source.toAsyncIterable();
    }
    const delegating = outer();
    expect(await delegating.next()).toEqual({ value: 0, done: false });

    const original = new Error('outer-throw');
    await expect(delegating.throw(original)).rejects.toBe(original);
    expect(exits).toEqual([Exit.interrupt]);
  });

  it('throw(e)는 닫힌 뒤에도 e로 reject한다', async () => {
    const it = Stream.of(1).toAsyncIterable();
    expect(await it.next()).toEqual({ value: 1, done: false });
    expect(await it.next()).toEqual({ value: undefined, done: true });

    const original = new Error('after-close');
    await expect(it.throw!(original)).rejects.toBe(original);
  });

  it('return()은 대기 중 next()를 done으로 정산한다', async () => {
    const subj = Subject.make<number>();
    const it = subj.asStream().toAsyncIterable();
    const pending = it.next(); // 값이 오지 않은 채 대기

    await it.return!();
    await expect(pending).resolves.toEqual({ value: undefined, done: true });
  });

  it('스트림 주도 Interrupt는 done으로 끝난다', async () => {
    const it = interruptAfterOne.toAsyncIterable();

    expect(await it.next()).toEqual({ value: 1, done: false });
    expect(await it.next()).toEqual({ value: undefined, done: true });
  });

  it('도메인 오류가 UnknownError와 같은 모양이어도 그 객체 그대로 reject한다', async () => {
    const lookalike = { _tag: 'UnknownError', defect: 'not a defect' } as const;
    await expect(Stream.fail(lookalike).toAsyncIterable().next()).rejects.toBe(
      lookalike
    );
  });

  it('종료 뒤 도착한 Start에는 Cancel을 보낸다', async () => {
    const log: string[] = [];
    let lateStart: (() => void) | undefined;
    const it = Stream.make<number, never, never>((_env, sink) => {
      lateStart = () =>
        sink(
          start(signal => {
            log.push(signal === TalkbackKind.Pull ? 'Pull' : 'Cancel');
          })
        );
    }).toAsyncIterable();
    const pending = it.next(); // run은 시작했지만 Start가 아직 오지 않았다

    await it.return!();
    await expect(pending).resolves.toEqual({ value: undefined, done: true });
    lateStart!();
    expect(log).toEqual(['Cancel']);
  });

  it('두 번째로 도착한 Start에는 Cancel을 보낸다 — 첫 talkback이 수요를 받는다', async () => {
    const log: string[] = [];
    const it = Stream.make<number, never, never>((_env, sink) => {
      sink(
        start(signal => {
          log.push(`tb1:${signal === TalkbackKind.Pull ? 'Pull' : 'Cancel'}`);
          if (signal === TalkbackKind.Pull) {
            sink(push(1));
          }
        })
      );
      sink(
        start(signal => {
          log.push(`tb2:${signal === TalkbackKind.Pull ? 'Pull' : 'Cancel'}`);
          if (signal === TalkbackKind.Pull) {
            sink(push(2));
          }
        })
      );
    }).toAsyncIterable();

    expect(await it.next()).toEqual({ value: 1, done: false });
    expect(log).toEqual(['tb2:Cancel', 'tb1:Pull']);
  });
});

describe('toAsyncIterable — 보고', () => {
  let captured: ReturnType<typeof captureUnhandled>;
  beforeEach(() => {
    captured = captureUnhandled();
  });
  afterEach(() => captured.restore());

  it('throw(e) 중 Cancel이 던지면 e를 보존하고 Cancel 오류는 보고한다', async () => {
    const exits: Array<Exit<unknown, unknown>> = [];
    const it = cancelThrowing(exits).toAsyncIterable();
    expect(await it.next()).toEqual({ value: 1, done: false });

    const original = new Error('orig');
    await expect(it.throw!(original)).rejects.toBe(original);
    expect(exits).toEqual([Exit.interrupt]);
    await captured.flush();
    expect(messagesOf(captured.errors)).toEqual(['cancel-boom']);
  });

  it('전하지 않은 Failure를 남긴 채 return()하면 버리고 보고하지 않는다 — 이후 next()는 done', async () => {
    const subj = Subject.make<number, string>();
    const it = subj.asStream().toAsyncIterable();
    const p1 = it.next();
    subj.push(1);
    await p1;
    subj.terminate(Exit.fail('boom'));
    await it.return!();
    expect(await it.next()).toEqual({ value: undefined, done: true });
    await captured.flush();
    expect(captured.errors).toEqual([]);
  });

  it('종료한 뒤 run이 던지면 Failure를 바꾸지 않고 보고한다', async () => {
    const it = Stream.make<number, string, never>((_env, sink) => {
      sink(start(() => {}));
      sink(terminate(Exit.fail('first')));
      throw new Error('after terminate');
    }).toAsyncIterable();

    await expect(it.next()).rejects.toBe('first');
    expect(await it.next()).toEqual({ value: undefined, done: true });
    await captured.flush();
    expect(messagesOf(captured.errors)).toEqual(['after terminate']);
  });

  it('run throw를 정산하는 Cancel이 던지면 보고하고 next()는 run throw로 reject하며 scope는 Failure로 닫힌다', async () => {
    const exits: Array<Exit<unknown, unknown>> = [];
    const it = Stream.make<number, never, never>((env, sink) => {
      env.scope.addFinalizer(exit => exits.push(exit));
      sink(
        start(signal => {
          if (signal === TalkbackKind.Cancel) throw new Error('cancel boom');
        })
      );
      throw new Error('run boom');
    }).toAsyncIterable();

    await expect(it.next()).rejects.toThrow('run boom');
    expect(exits.map(describeExit)).toEqual(['Failure:UE(run boom)']);
    await captured.flush();
    expect(messagesOf(captured.errors)).toEqual(['cancel boom']);
  });

  it('종료 뒤 도착한 Start의 Cancel이 던지면 보고하고 Start를 보낸 생산자에게 되던지지 않는다', async () => {
    let lateStart: (() => void) | undefined;
    const it = Stream.make<number, never, never>((_env, sink) => {
      lateStart = () =>
        sink(
          start(signal => {
            if (signal === TalkbackKind.Cancel) {
              throw new Error('late-cancel-boom');
            }
          })
        );
    }).toAsyncIterable();
    const pending = it.next(); // run은 시작했지만 Start가 아직 오지 않았다

    await it.return!();
    await expect(pending).resolves.toEqual({ value: undefined, done: true });
    expect(() => lateStart!()).not.toThrow();
    await captured.flush();
    expect(messagesOf(captured.errors)).toEqual(['late-cancel-boom']);
  });

  it('두 번째 Start의 Cancel이 던지면 보고하고 첫 talkback이 수요를 이어 받는다', async () => {
    const log: string[] = [];
    let pushed = 0;
    let secondStart: (() => void) | undefined;
    const it = Stream.make<number, never, never>((_env, sink) => {
      sink(
        start(signal => {
          log.push(signal === TalkbackKind.Pull ? 'Pull' : 'Cancel');
          if (signal === TalkbackKind.Pull) {
            sink(push(pushed++));
          }
        })
      );
      secondStart = () =>
        sink(
          start(signal => {
            if (signal === TalkbackKind.Cancel) {
              throw new Error('second-cancel-boom');
            }
          })
        );
    }).toAsyncIterable();

    expect(await it.next()).toEqual({ value: 0, done: false });
    expect(() => secondStart!()).not.toThrow();
    expect(await it.next()).toEqual({ value: 1, done: false });
    expect(log).toEqual(['Pull', 'Pull']);
    await captured.flush();
    expect(messagesOf(captured.errors)).toEqual(['second-cancel-boom']);
  });

  it('share 형제의 소비자 throw로 next()가 reject되지 않는다', async () => {
    const shared = Stream.of(0, 1, 2).share();
    shared.toCallbag()(
      0,
      callbagConsumer<number>({ throwOn: 1, message: 'A-consumer-boom' })
        .consumer
    );

    const out: number[] = [];
    for await (const x of shared.toAsyncIterable()) {
      out.push(x);
    }
    expect(out).toEqual([0, 1, 2]);
    await captured.flush();
    expect(messagesOf(captured.errors)).toEqual(['A-consumer-boom']);
  });
});
