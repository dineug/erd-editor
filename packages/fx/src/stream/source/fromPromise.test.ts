import { describe, expect, it } from 'vite-plus/test';

import { makeRootEnv } from '@/core/env';
import { Exit, type UnknownError } from '@/core/exit';
import { Stream } from '@/stream';
import type { Callbag } from '@/stream/source/callbag';
import type { Sink } from '@/stream/types';
import { SinkSignalKind, TalkbackKind } from '@/stream/types';
import {
  callbagConsumer,
  captureRejections,
  captureUnhandled,
  defectiveInners,
  defectOf,
  drive,
  messagesOf,
  watchRelease,
} from '@/test-utils';

const microtask = () => Promise.resolve();

/** 마이크로태스크를 비우고 매크로태스크 경계를 지난다 — Node의 rejection 판정이 그 뒤에 선다. */
const settle = () => new Promise<void>(resolve => setTimeout(resolve, 0));

describe('fromPromise', () => {
  it('(a) resolve → 값 그다음 Success', async () => {
    const probe = drive<number, UnknownError>();
    Stream.fromPromise(() => Promise.resolve(42)).run(
      makeRootEnv(),
      probe.sink
    );

    expect(probe.values).toEqual([]); // 아직 microtask 전

    await microtask();
    expect(probe.values).toEqual([42]);
    expect(probe.exits).toHaveLength(1);
    expect(probe.exits[0]._tag).toBe('Success');
  });

  it('(b) cancel 후 늦은 resolve를 드롭한다(역전송 없음)', async () => {
    const probe = drive<number, UnknownError>();
    let resolveLate: (value: number) => void = () => {};
    Stream.fromPromise(
      () =>
        new Promise<number>(resolve => {
          resolveLate = resolve;
        })
    ).run(makeRootEnv(), probe.sink);

    probe.cancel();
    resolveLate(7);
    await settle();
    expect(probe.values).toEqual([]);
    expect(probe.exits).toEqual([]);
  });

  it('(c) cancel 후 늦은 reject를 드롭한다', async () => {
    const probe = drive<number, UnknownError>();
    let rejectLate: (error: unknown) => void = () => {};
    Stream.fromPromise(
      () =>
        new Promise<number>((_resolve, reject) => {
          rejectLate = reject;
        })
    ).run(makeRootEnv(), probe.sink);

    probe.cancel();
    rejectLate(new Error('late'));
    await settle();
    expect(probe.values).toEqual([]);
    expect(probe.exits).toEqual([]);
  });

  it('(d) 여러 번 pull해도 단발로 한 번만 emit한다', async () => {
    const probe = drive<number, UnknownError>();
    Stream.fromPromise(() => Promise.resolve(1)).run(makeRootEnv(), probe.sink);

    probe.pull(); // Pull은 무시(단발)
    probe.pull();

    await microtask();
    await microtask();
    expect(probe.values).toEqual([1]);
    expect(probe.exits).toHaveLength(1);
    expect(probe.exits[0]._tag).toBe('Success');
  });

  it('(e) reject → Failure(UnknownError) (도메인 매핑은 mapError로)', async () => {
    const env = makeRootEnv();
    const probe = drive<number, UnknownError>();
    const boom = new Error('boom');
    Stream.fromPromise<number>(() => Promise.reject(boom)).run(env, probe.sink);

    await microtask();

    expect(probe.values).toEqual([]);
    expect(probe.exits).toHaveLength(1);
    const exit = probe.exits[0];
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      expect(Exit.isUnknownError(exit.error)).toBe(true);
      expect((exit.error as UnknownError).defect).toBe(boom);
    }
  });

  it('(f) Start 중 동기 cancel 시 push/terminate를 보내지 않는다', async () => {
    let pushed = 0;
    let terminated = 0;
    // Start 핸드셰이크 도중 곧장 cancel하는 sink.
    const sink: Sink<number, UnknownError> = signal => {
      if (signal.tag === SinkSignalKind.Start) {
        signal.talkback(TalkbackKind.Cancel);
      } else if (signal.tag === SinkSignalKind.Push) {
        pushed++;
      } else {
        terminated++;
      }
    };
    Stream.fromPromise(() => Promise.resolve(1)).run(makeRootEnv(), sink);

    await microtask();
    expect(pushed).toBe(0);
    expect(terminated).toBe(0);
  });

  it('(g) 소비자 push 핸들러 throw는 마이크로태스크를 벗어나지 않고 훅으로 보고된다', async () => {
    const unhandled = captureRejections();
    const captured = captureUnhandled();
    try {
      const c = callbagConsumer<number>({ throwOn: 1 });
      Stream.fromPromise(() => Promise.resolve(42)).toCallbag()(0, c.consumer);

      await settle();
      expect(unhandled.rejections).toEqual([]); // .then 프레임에는 받아 줄 호출부가 없다
      expect(c.datas).toEqual([42]);
      expect(c.ends).toEqual([]); // 하류가 이미 취소했다 — 종료를 지어내지 않는다
      await captured.flush();
      expect(messagesOf(captured.errors)).toEqual(['consumer boom 1']);
    } finally {
      captured.restore();
      unhandled.restore();
    }
  });

  it('(h) 소비자 end 핸들러 throw는 마이크로태스크를 벗어나지 않고 훅으로 보고된다', async () => {
    const unhandled = captureRejections();
    const captured = captureUnhandled();
    try {
      const c = callbagConsumer<number>({ throwOn: 2 });
      Stream.fromPromise(() => Promise.resolve(42)).toCallbag()(0, c.consumer);

      await settle();
      expect(unhandled.rejections).toEqual([]);
      expect(c.datas).toEqual([42]);
      expect(c.ends).toEqual([{ error: undefined }]); // 종료는 한 번 배달됐다
      await captured.flush();
      expect(messagesOf(captured.errors)).toEqual(['consumer boom 2']);
    } finally {
      captured.restore();
      unhandled.restore();
    }
  });

  it('(i) reject 종료 배달에서 소비자가 던져도 마이크로태스크를 벗어나지 않고 훅으로 보고된다', async () => {
    const unhandled = captureRejections();
    const captured = captureUnhandled();
    try {
      const c = callbagConsumer<number>({ throwOn: 2 });
      Stream.fromPromise<number>(() =>
        Promise.reject(new Error('boom'))
      ).toCallbag()(0, c.consumer);

      await settle();
      expect(unhandled.rejections).toEqual([]);
      expect(c.ends).toHaveLength(1); // Failure end도 한 번만
      await captured.flush();
      expect(messagesOf(captured.errors)).toEqual(['consumer boom 2']);
    } finally {
      captured.restore();
      unhandled.restore();
    }
  });

  it('(j) Start 중 동기 Cancel이어도 거부된 Promise에 처리자를 단다', async () => {
    const unhandled = captureRejections();
    try {
      let delivered = 0;
      const cancelOnStart: Sink<number, UnknownError> = signal => {
        if (signal.tag === SinkSignalKind.Start) {
          signal.talkback(TalkbackKind.Cancel);
        } else {
          delivered++;
        }
      };
      Stream.fromPromise<number>(() =>
        Promise.reject(new Error('rej-start'))
      ).run(makeRootEnv(), cancelOnStart);

      let ended = 0;
      const cancelOnGreet = ((type: number, payload?: unknown) => {
        if (type === 0) {
          (payload as Callbag<void, number>)(2);
        } else {
          ended++;
        }
      }) as unknown as Callbag<number, unknown>;
      Stream.fromPromise<number>(() =>
        Promise.reject(new Error('rej-greet'))
      ).toCallbag()(0, cancelOnGreet);

      await settle();
      expect(unhandled.rejections).toEqual([]); // 처리자가 빠지면 두 거부가 모두 여기로 온다
      expect(delivered).toBe(0);
      expect(ended).toBe(0);
    } finally {
      unhandled.restore();
    }
  });

  it.each(defectiveInners)(
    '(k) resolve 프레임이 연 파이프라인 결함(%s)은 구독을 Failure(UnknownError)로 끝내고 root scope를 닫는다',
    async (_name, inner) => {
      const boom = new Error('inner boom');
      const released: string[] = [];
      const exits: Array<Exit<void, unknown>> = [];
      watchRelease(
        Stream.fromPromise(() => Promise.resolve(1)).flatMap(() => inner(boom)),
        released
      ).subscribe({ terminate: exit => exits.push(exit) });

      await settle();
      expect(exits).toHaveLength(1);
      expect(defectOf(exits[0])).toBe(boom);
      expect(released).toEqual(['Failure']);
    }
  );

  it('(l) 값 배달이 던지고 구독이 살아 있으면 Failure로 끝나고 Success는 보내지 않는다', async () => {
    const boom = new Error('push boom');
    const seen: string[] = [];
    const exits: Array<Exit<void, UnknownError>> = [];
    const sink: Sink<number, UnknownError> = signal => {
      if (signal.tag === SinkSignalKind.Start) return;
      if (signal.tag === SinkSignalKind.Push) {
        seen.push(`push:${signal.value}`);
        throw boom;
      }
      seen.push(`terminate:${signal.exit._tag}`);
      exits.push(signal.exit);
    };
    Stream.fromPromise(() => Promise.resolve(42)).run(makeRootEnv(), sink);

    await microtask();
    expect(seen).toEqual(['push:42', 'terminate:Failure']);
    expect(defectOf(exits[0])).toBe(boom);
  });

  it('(m) scope를 보지 않는다 — 닫힌 scope로 run해도 값과 Success를 낸다', async () => {
    const env = makeRootEnv();
    env.scope.close(Exit.success);
    const probe = drive<number, UnknownError>();
    Stream.fromPromise(() => Promise.resolve(1)).run(env, probe.sink);

    await microtask();
    expect(probe.values).toEqual([1]);
    expect(probe.exits.map(exit => exit._tag)).toEqual(['Success']);
  });

  it('(n) Start 배달이 던져도 처리자를 달아 거절을 소비하고, Start를 못 받은 sink에는 정산을 보내지 않는다', async () => {
    const unhandled = captureRejections();
    try {
      const startBoom = new Error('start boom');
      let delivered = 0;
      const throwOnStart: Sink<number, UnknownError> = signal => {
        if (signal.tag === SinkSignalKind.Start) throw startBoom;
        delivered++;
      };
      expect(() =>
        Stream.fromPromise<number>(() => Promise.reject(new Error('rej'))).run(
          makeRootEnv(),
          throwOnStart
        )
      ).toThrow(startBoom);
      expect(() =>
        Stream.fromPromise(() => Promise.resolve(1)).run(
          makeRootEnv(),
          throwOnStart
        )
      ).toThrow(startBoom);

      await settle();
      expect(unhandled.rejections).toEqual([]); // 처리자가 Start 뒤에 달리면 거절이 여기로 온다
      expect(delivered).toBe(0);
    } finally {
      unhandled.restore();
    }
  });
});

describe('fromPromise — 게으른 입력', () => {
  it('구독마다 make를 한 번 부른다 — 구독하지 않으면 0번, 두 번 구독하면 두 번이다', async () => {
    let calls = 0;
    const s = Stream.fromPromise(() => {
      calls += 1;
      return Promise.resolve(1);
    });
    expect(calls).toBe(0);
    const first = drive<number, UnknownError>();
    const second = drive<number, UnknownError>();
    s.run(makeRootEnv(), first.sink);
    s.run(makeRootEnv(), second.sink);
    await microtask();
    expect(calls).toBe(2);
    expect(first.values).toEqual([1]);
    expect(second.values).toEqual([1]);
  });

  it('take(0) 단락이면 make를 부르지 않는다', () => {
    let calls = 0;
    const make = () => {
      calls += 1;
      return Promise.resolve(1);
    };
    const probe = drive<number, UnknownError>();
    Stream.fromPromise(make).take(0).run(makeRootEnv(), probe.sink);
    expect(calls).toBe(0);
    expect(probe.exits.map(exit => exit._tag)).toEqual(['Success']);
  });

  it('make가 던지면 Start 뒤 Failure(UnknownError)이고 그 원인을 싣는다', () => {
    const boom = new Error('make boom');
    const tags: number[] = [];
    const exits: Array<Exit<void, UnknownError>> = [];
    Stream.fromPromise<number>(() => {
      throw boom;
    }).run(makeRootEnv(), signal => {
      tags.push(signal.tag);
      if (signal.tag === SinkSignalKind.Terminate) {
        exits.push(signal.exit);
      }
    });
    expect(tags).toEqual([SinkSignalKind.Start, SinkSignalKind.Terminate]);
    expect(exits).toHaveLength(1);
    const exit = exits[0];
    expect(Exit.isFailure(exit) && Exit.isUnknownError(exit.error)).toBe(true);
    expect(defectOf(exit)).toBe(boom);
  });

  it('PromiseLike(thenable)도 받는다', () => {
    const probe = drive<number, UnknownError>();
    const thenable: PromiseLike<number> = {
      then(onfulfilled) {
        onfulfilled?.(5);
        return thenable as never;
      },
    };
    Stream.fromPromise(() => thenable).run(makeRootEnv(), probe.sink);
    expect(probe.values).toEqual([5]);
    expect(probe.exits.map(exit => exit._tag)).toEqual(['Success']);
  });

  it('정산한 뒤 then이 던지는 thenable은 정산을 내고 그 throw를 보고한다', async () => {
    const captured = captureUnhandled();
    try {
      const probe = drive<number, UnknownError>();
      Stream.fromPromise(
        () =>
          ({
            then(resolve: (value: number) => void) {
              resolve(1);
              throw new Error('then boom');
            },
          }) as unknown as PromiseLike<number>
      ).run(makeRootEnv(), probe.sink);

      expect(probe.values).toEqual([1]);
      expect(probe.exits).toEqual([Exit.success]);
      await captured.flush();
      expect(messagesOf(captured.errors)).toEqual(['then boom']);
    } finally {
      captured.restore();
    }
  });

  it('Start 전에 두 처리자를 다 부르는 thenable은 먼저 부른 정산 하나만 낸다', () => {
    const probe = drive<number, UnknownError>();
    const thenable: PromiseLike<number> = {
      then(onfulfilled, onrejected) {
        onfulfilled?.(1);
        onrejected?.(new Error('late'));
        return thenable as never;
      },
    };
    Stream.fromPromise(() => thenable).run(makeRootEnv(), probe.sink);
    expect(probe.values).toEqual([1]);
    expect(probe.exits.map(exit => exit._tag)).toEqual(['Success']);
  });
});

// 타입 전용(미실행) — 이미 돌고 있는 Promise 값은 받지 않는다.
function _lazyInputTypeTests() {
  // @ts-expect-error Promise 값은 받지 않는다 — 게으른 () => PromiseLike만 받는다
  Stream.fromPromise(Promise.resolve(1));
}
void _lazyInputTypeTests;
