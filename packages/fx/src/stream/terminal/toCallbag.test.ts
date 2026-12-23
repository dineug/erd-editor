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
import { Signal } from '@/stream/signal';
import { push, start, terminate } from '@/stream/sink-signal';
import type { Callbag } from '@/stream/source/callbag';
import { Subject } from '@/stream/subject';
import { type Talkback, TalkbackKind } from '@/stream/types';
import {
  callbagConsumer,
  captureUnhandled,
  countedHub,
  describeExit,
  interruptAfterOne,
  messagesOf,
  recordSignals,
} from '@/test-utils';

describe('toCallbag (Stream → Callbag)', () => {
  it('소비자 주도 pull로 lockstep 무손실 전달 후 complete(2)로 끝난다', () => {
    const c = callbagConsumer<number>();
    Stream.of(1, 2, 3).toCallbag()(0, c.consumer);

    expect(c.datas).toEqual([]); // 아직 pull 안 함
    c.pull();
    expect(c.datas).toEqual([1]);
    c.pull();
    expect(c.datas).toEqual([1, 2]);
    c.pull();
    expect(c.datas).toEqual([1, 2, 3]);
    c.pull(); // 마지막 값 이후 pull → complete
    expect(c.ends).toEqual([{ error: undefined }]);
  });

  it('Failure는 callbag end(2, error)로 매핑한다', () => {
    const c = callbagConsumer<number>();
    Stream.fail('boom').toCallbag()(0, c.consumer);
    expect(c.ends).toEqual([{ error: 'boom' }]);
  });

  it('소비자 cancel(talkback(2))은 상류를 취소하고 역전송하지 않는다', () => {
    const cancelSpy = vi.fn();
    const open = Stream.make<number, never, never>((_env, sink) => {
      let closed = false;
      const talkback: Talkback = signal => {
        if (closed) return;
        if (signal === TalkbackKind.Cancel) {
          closed = true;
          cancelSpy();
        }
      };
      sink(start(talkback));
    });

    const c = callbagConsumer<number>();
    open.toCallbag()(0, c.consumer);
    c.terminate();
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(c.ends).toEqual([]); // 떠난 소비자 역통지 없음
  });

  it('소비자 cancel은 root scope를 Interrupt로 정리한다', () => {
    const seenExit: Array<Exit<unknown, unknown>> = [];
    const src = Stream.make<number, never, never>((env, sink) => {
      env.scope.addFinalizer(exit => seenExit.push(exit));
      sink(start(() => {}));
    });
    const c = callbagConsumer<number>();
    src.toCallbag()(0, c.consumer);
    c.terminate();
    expect(seenExit).toHaveLength(1);
    expect(Exit.isInterrupt(seenExit[0])).toBe(true);
  });

  it('자연 완료 시 root scope를 Success로 정리한다', () => {
    const seenExit: Array<Exit<unknown, unknown>> = [];
    const src = Stream.make<number, never, never>((env, sink) => {
      env.scope.addFinalizer(exit => seenExit.push(exit));
      let closed = false;
      const talkback: Talkback = signal => {
        if (closed) return;
        if (signal === TalkbackKind.Cancel) {
          closed = true;
          return;
        }
        sink(terminate(Exit.success));
      };
      sink(start(talkback));
    });
    const c = callbagConsumer<number>();
    src.toCallbag()(0, c.consumer);
    c.pull(); // terminate(Success) 유발
    expect(c.ends).toEqual([{ error: undefined }]);
    expect(seenExit).toHaveLength(1);
    expect(Exit.isSuccess(seenExit[0])).toBe(true);
  });

  it('source의 host throw는 end(2)에 원래 throw 값을 싣는다', () => {
    const hostBoom = new Error('host boom');
    const boom = Stream.make<number, never, never>(() => {
      throw hostBoom;
    });
    const c = callbagConsumer<number>();
    boom.toCallbag()(0, c.consumer);
    expect(c.ends).toHaveLength(1);
    expect(c.ends[0].error).toBe(hostBoom); // fx 래퍼가 아니라 던진 그 값이다
    expect(Exit.isUnknownError(c.ends[0].error)).toBe(false);
  });

  it('greet(0)가 아닌 신호는 무시한다(구독 시작 안 함)', () => {
    const nextSpy = vi.fn();
    const cb = Stream.of(1, 2, 3).toCallbag();
    cb(1 as 0, nextSpy as unknown as Callbag<number, unknown>); // greet 아님 → no-op
    expect(nextSpy).not.toHaveBeenCalled();
  });

  it('소비자 push 핸들러 throw는 상류 취소 + scope 정리 후 전파한다(누수 없음)', () => {
    const cancelSpy = vi.fn();
    const seenExit: Array<Exit<unknown, unknown>> = [];
    const src = Stream.make<number, never, never>((env, sink) => {
      env.scope.addFinalizer(exit => seenExit.push(exit));
      let closed = false;
      const talkback: Talkback = signal => {
        if (closed) return;
        if (signal === TalkbackKind.Cancel) {
          closed = true;
          cancelSpy();
          return;
        }
        sink(push(1)); // pull당 값 1개
      };
      sink(start(talkback));
    });

    // data(type 1) 수신 시 throw하는 소비자.
    let talkback: ((t: number, d?: unknown) => void) | undefined;
    const consumer = ((type: number, data?: unknown) => {
      if (type === 0) {
        talkback = data as (t: number, d?: unknown) => void;
      } else if (type === 1) throw new Error('consumer boom');
    }) as unknown as Callbag<number, unknown>;

    src.toCallbag()(0, consumer);
    expect(() => talkback?.(1)).toThrow('consumer boom'); // 소비자 throw 전파
    expect(cancelSpy).toHaveBeenCalledTimes(1); // 상류 취소
    expect(seenExit).toHaveLength(1);
    expect(Exit.isInterrupt(seenExit[0])).toBe(true); // scope를 Interrupt로 정리
  });

  it('cold: 같은 callbag을 두 번 greet하면 독립 구독이 된다', () => {
    const cb = Stream.of(1, 2, 3).toCallbag();
    const a = callbagConsumer<number>();
    const b = callbagConsumer<number>();
    cb(0, a.consumer);
    cb(0, b.consumer);

    a.pull();
    a.pull();
    b.pull();
    expect(a.datas).toEqual([1, 2]);
    expect(b.datas).toEqual([1]); // a의 진행과 무관 — per-greet 상태 격리
  });

  it('round-trip: fromCallbag(toCallbag(stream))이 값과 Success를 보존한다', () => {
    const seen: number[] = [];
    let exit: Exit<void, UnknownError> | undefined;
    Stream.fromCallbag(Stream.of(1, 2, 3).toCallbag()).subscribe({
      next: v => seen.push(v),
      terminate: e => {
        exit = e;
      },
    });
    expect(seen).toEqual([1, 2, 3]);
    expect(exit && Exit.isSuccess(exit)).toBe(true);
  });

  it('greeting 핸들러 throw는 상류 취소 + scope 정리 후 전파한다', () => {
    const cancelSpy = vi.fn();
    const seenExit: Array<Exit<unknown, unknown>> = [];
    const src = Stream.make<number, never, never>((env, sink) => {
      env.scope.addFinalizer(exit => seenExit.push(exit));
      sink(
        start(signal => {
          if (signal === TalkbackKind.Cancel) {
            cancelSpy();
          }
        })
      );
    });

    // greet(0) 수신 시 throw하는 소비자 — talkback을 못 받았으니 스스로 취소할 수단이 없다.
    const consumer = ((type: number) => {
      if (type === 0) throw new Error('greet boom');
    }) as unknown as Callbag<number, unknown>;

    expect(() => src.toCallbag()(0, consumer)).toThrow('greet boom');
    expect(cancelSpy).toHaveBeenCalledTimes(1); // 바깥 catch가 삼키면 0 — 상류 도달 불가
    expect(seenExit).toHaveLength(1);
    expect(Exit.isInterrupt(seenExit[0])).toBe(true);
  });

  it('greeting throw와 상류 Cancel throw가 겹치면 최초 오류가 이기고 scope는 그래도 닫히며 Cancel 오류는 보고된다', async () => {
    const captured = captureUnhandled();
    try {
      let finalized = 0;
      const src = Stream.make<number, never, never>((env, sink) => {
        env.scope.addFinalizer(() => {
          finalized += 1;
        });
        sink(
          start(signal => {
            if (signal === TalkbackKind.Cancel) throw new Error('cancel boom');
          })
        );
      });

      const consumer = ((type: number) => {
        if (type === 0) throw new Error('greet boom');
      }) as unknown as Callbag<number, unknown>;

      expect(() => src.toCallbag()(0, consumer)).toThrow('greet boom'); // 최초 오류 보존
      expect(finalized).toBe(1); // Cancel이 던져도 root scope는 닫힌다
      await captured.flush();
      expect(messagesOf(captured.errors)).toEqual(['cancel boom']);
    } finally {
      captured.restore();
    }
  });

  it('end(2) 핸들러 throw는 종료 exit를 지키며 전파한다(증발하지 않는다)', () => {
    const seenExit: Array<Exit<unknown, unknown>> = [];
    const src = Stream.make<number, string, never>((env, sink) => {
      env.scope.addFinalizer(exit => seenExit.push(exit));
      sink(start(() => {}));
      sink(terminate(Exit.fail('boom')));
    });

    // end(2) 수신 시 던지는 소비자 — 정리 중 이미 파괴된 뷰를 만지는 모양.
    const ends: unknown[] = [];
    const consumer = ((type: number, data?: unknown) => {
      if (type !== 2) return;
      ends.push(data);
      throw new Error('end boom');
    }) as unknown as Callbag<number, unknown>;

    expect(() => src.toCallbag()(0, consumer)).toThrow('end boom');
    expect(ends).toEqual(['boom']); // end 1회 — 폴백이 재전송하지 않는다
    expect(seenExit).toHaveLength(1);
    expect(Exit.isFailure(seenExit[0])).toBe(true); // 스트림의 종료 exit가 그대로 남는다
  });

  it('Pull 프레임 관통 throw는 통과시킨다 — 구독을 죽이지도 종료를 지어내지도 않는다', () => {
    // 이 자리에 배달 경계를 붙이지 마라. Pull을 보낸 소비자가 관통 throw를 받을 호출부이고
    // talkback(2)라는 회수 수단도 쥔다 — 터미널이 접으면 그 소비자는 자기 Pull의 실패를 못 본다.
    const cancelSpy = vi.fn();
    const seenExit: Array<Exit<unknown, unknown>> = [];
    let upstreamPulls = 0;
    let armed = true;
    const src = Stream.make<number, never, never>((env, sink) => {
      env.scope.addFinalizer(exit => seenExit.push(exit));
      let i = 0;
      sink(
        start(signal => {
          if (signal === TalkbackKind.Cancel) {
            cancelSpy();
            return;
          }
          upstreamPulls += 1;
          if (armed) {
            armed = false;
            throw new Error('pull boom');
          }
          sink(push(i++));
        })
      );
    });

    const c = callbagConsumer<number>();
    src.toCallbag()(0, c.consumer);

    expect(() => c.pull()).toThrow('pull boom'); // 호출부까지 그대로 관통
    expect(cancelSpy).not.toHaveBeenCalled(); // 상류를 죽이지 않는다
    expect(seenExit).toEqual([]); // 종료를 지어내지 않는다
    c.pull();
    c.pull();
    expect(c.datas).toEqual([0, 1]); // 구독 생존 — 다음 Pull이 상류에 도달한다
    expect(upstreamPulls).toBe(3);
    expect(c.ends).toEqual([]);

    // 취소 수단은 소비자에게 남아 있다 — talkback을 쥐고 있으니 자원 회수는 스스로 부른다.
    c.terminate();
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(seenExit).toHaveLength(1);
    expect(Exit.isInterrupt(seenExit[0])).toBe(true);
  });

  it('종료·취소는 멱등이다 — 상류 Cancel이 두 번 가지 않는다', () => {
    const cancelSpy = vi.fn();
    const make = () =>
      Stream.make<number, never, never>((_env, sink) => {
        let done = false;
        sink(
          start(signal => {
            if (signal === TalkbackKind.Cancel) {
              cancelSpy();
              return;
            }
            if (done) return;
            done = true;
            sink(terminate(Exit.success));
          })
        );
      });

    // 자연 완료 뒤 소비자 terminate — 이미 닫혔으니 상류로 Cancel이 안 간다.
    const a = callbagConsumer<number>();
    make().toCallbag()(0, a.consumer);
    a.pull();
    a.terminate();
    a.terminate();
    expect(a.ends).toEqual([{ error: undefined }]); // end 1회
    expect(cancelSpy).not.toHaveBeenCalled();

    // 명시적 cancel 두 번 — 상류 Cancel 1회.
    const b = callbagConsumer<number>();
    make().toCallbag()(0, b.consumer);
    b.terminate();
    b.terminate();
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(b.ends).toEqual([]);
  });

  it('소비자 취소에서 상류 teardown이 던져도 root scope는 닫히고 throw는 전파된다', () => {
    let finalized = 0;
    const stream = Stream.make<number, never, never>((env, sink) => {
      env.scope.addFinalizer(() => {
        finalized += 1;
      });
      sink(
        start(signal => {
          if (signal === TalkbackKind.Cancel) throw new Error('teardown boom');
        })
      );
    });

    const c = callbagConsumer<number>();
    stream.toCallbag()(0, c.consumer);

    // 자매 터미널 subscribe.dispose와 같은 R1 — 삼키면 호출부가 실패를 못 본다.
    expect(() => c.terminate()).toThrow('teardown boom');
    expect(finalized).toBe(1); // finally가 없으면 0 — root scope가 영영 안 닫힌다
  });
});

describe('toCallbag — 실패 정산·출구 표현·Start 규칙', () => {
  it('run 프레임에 도착한 throw를 end(2)로 접을 때 확보한 talkback에 Cancel을 보낸다 — hot 상류에 구독이 남지 않는다', () => {
    const subj = Subject.make<number>();
    const { hub, counter } = countedHub(subj);
    const c = callbagConsumer<number>();
    const runBoom = new Error('run-boom');
    // hot 구독을 쥔 뒤 던지는 파이프라인 결함 — 그 구독을 놓을 수 있는 것은 터미널의 Cancel뿐이다.
    Stream.make<number, never, never>((env, sink) => {
      hub.run(env, sink);
      throw runBoom;
    }).toCallbag()(0, c.consumer);

    expect(c.ends).toEqual([{ error: runBoom }]);
    expect(counter.subscribers).toBe(0);
  });

  it('run throw를 접는 Cancel에 상류가 동기로 종료를 답해도 end(2)는 run throw 한 번이다 — 래치가 Cancel보다 먼저 선다', () => {
    const c = callbagConsumer<number>();
    const runBoom = new Error('run boom');
    Stream.make<number, never, never>((_env, sink) => {
      sink(
        start(signal => {
          if (signal === TalkbackKind.Cancel) {
            sink(terminate(Exit.success));
          }
        })
      );
      throw runBoom;
    }).toCallbag()(0, c.consumer);

    expect(c.ends).toEqual([{ error: runBoom }]);
  });

  it('undefined를 던진 결함만 UnknownError 래퍼로 싣는다 — complete와 갈린다', () => {
    const c = callbagConsumer<number>();
    Stream.of(1)
      .map((): number => {
        throw undefined;
      })
      .toCallbag()(0, c.consumer);
    c.pull();

    expect(c.ends).toHaveLength(1);
    const payload = c.ends[0].error;
    expect(Exit.isUnknownError(payload)).toBe(true);
    expect((payload as UnknownError).defect).toBeUndefined();
  });

  it('error가 undefined인 타입드 Failure는 payload 없는 end로 나간다 — wire 한계', () => {
    const c = callbagConsumer<number>();
    Stream.fail(undefined).toCallbag()(0, c.consumer);
    expect(c.ends).toEqual([{ error: undefined }]);
  });

  it('스트림 주도 Interrupt는 payload 없는 end로 끝난다', () => {
    // Success도 같은 end()로 나가므로 픽스처가 정말 Interrupt로 끝나는지 raw 신호로 먼저 고정한다.
    const r = recordSignals<number>();
    interruptAfterOne.run(makeRootEnv(), r.sink);
    r.pull();
    expect(r.log).toEqual(['Start', 'Push:1', 'Terminate:Interrupt']);

    const c = callbagConsumer<number>();
    interruptAfterOne.toCallbag()(0, c.consumer);
    c.pull();
    expect(c.datas).toEqual([1]);
    expect(c.ends).toEqual([{ error: undefined }]);
  });

  it('종료 뒤 도착한 Start에는 Cancel을 보내고 소비자에게 greet하지 않는다', () => {
    const log: string[] = [];
    let lateStart: (() => void) | undefined;
    // greet 전 pull이 no-op이어야 하는 시나리오라 greet 전 pull에서 던지는 callbagConsumer를 쓰지 않는다.
    let talkback: ((type: number) => void) | undefined;
    const ends: Array<{ error: unknown }> = [];
    const c = {
      consumer: ((type: number, data?: unknown) => {
        if (type === 0) {
          talkback = data as (type: number) => void;
        } else if (type === 2) {
          ends.push({ error: data });
        }
      }) as unknown as Callbag<number, unknown>,
      ends,
      pull: () => talkback?.(1),
    };
    const runBoom = new Error('run-boom');
    Stream.make<number, never, never>((_env, sink) => {
      lateStart = () =>
        sink(
          start(signal => {
            log.push(signal === TalkbackKind.Pull ? 'Pull' : 'Cancel');
          })
        );
      throw runBoom;
    }).toCallbag()(0, c.consumer);
    expect(c.ends).toEqual([{ error: runBoom }]);

    lateStart!();
    expect(log).toEqual(['Cancel']);
    c.pull(); // greet를 받지 못했으니 소비자의 talkback도 없다
    expect(log).toEqual(['Cancel']);
  });

  it('두 번째 Start의 talkback은 쓰지 않고 바로 Cancel한다 — greet는 한 번이다', () => {
    const log: string[] = [];
    let greets = 0;
    const nameOf = (signal: TalkbackKind) =>
      signal === TalkbackKind.Pull ? 'Pull' : 'Cancel';
    Stream.make<number, never, never>((_env, sink) => {
      sink(start(signal => log.push(`tb1:${nameOf(signal)}`)));
      sink(start(signal => log.push(`tb2:${nameOf(signal)}`)));
    }).toCallbag()(0, ((type: number) => {
      if (type === 0) {
        greets += 1;
      }
    }) as unknown as Callbag<number, unknown>);

    expect(greets).toBe(1);
    expect(log).toEqual(['tb2:Cancel']);
  });

  it('round trip은 결함을 한 겹으로 보존한다', () => {
    const defect = new Error('defect');
    const exits: Array<Exit<void, UnknownError>> = [];
    Stream.fromCallbag<number>(
      Stream.of(1)
        .map((): number => {
          throw defect;
        })
        .toCallbag()
    ).subscribe({ terminate: e => exits.push(e) });

    expect(exits).toHaveLength(1);
    const error = Exit.isFailure(exits[0]) ? exits[0].error : undefined;
    expect(Exit.isUnknownError(error) && error.defect).toBe(defect);
  });
});

describe('toCallbag — 소비자 throw는 생산자로 역류하지 않는다', () => {
  let captured: ReturnType<typeof captureUnhandled>;
  beforeEach(() => {
    captured = captureUnhandled();
  });
  afterEach(() => captured.restore());

  it('hot 소스의 toCallbag 소비자 throw는 push 호출부로 역류하지 않고 보고된다', async () => {
    const subj = Subject.make<number>();
    subj.toCallbag()(
      0,
      callbagConsumer<number>({ throwOn: 1, message: 'cb-consumer-boom' })
        .consumer
    );
    const b: number[] = [];
    subj.subscribe({ next: v => b.push(v) });

    expect(() => subj.push(1)).not.toThrow();
    subj.push(2);
    expect(b).toEqual([1, 2]);
    await captured.flush();
    // toCallbag은 상류를 Cancel한 뒤 되던졌다 — 떠난 구독자의 throw라 Failure가 아니라 보고다.
    expect(messagesOf(captured.errors)).toEqual(['cb-consumer-boom']);
  });

  it('end(2) 핸들러 throw도 Subject.terminate 호출부로 역류하지 않는다', async () => {
    const subj = Subject.make<number>();
    subj.toCallbag()(0, ((type: number) => {
      if (type === 2) throw new Error('cb-end-boom');
    }) as unknown as Callbag<number, unknown>);
    const exits: Array<Exit<void, UnknownError>> = [];
    subj.subscribe({ terminate: e => exits.push(e) });

    expect(() => subj.terminate(Exit.success)).not.toThrow();
    expect(exits).toEqual([Exit.success]);
    await captured.flush();
    expect(messagesOf(captured.errors)).toEqual(['cb-end-boom']);
  });

  it('Signal.set도 toCallbag 소비자 throw를 되던지지 않는다', async () => {
    const signal = Signal.make(0);
    signal.toCallbag()(0, ((type: number, data?: unknown) => {
      if (type === 1 && data === 1) throw new Error('signal-cb-boom');
    }) as unknown as Callbag<number, unknown>);

    expect(() => signal.set(1)).not.toThrow();
    expect(signal.get()).toBe(1);
    await captured.flush();
    expect(messagesOf(captured.errors)).toEqual(['signal-cb-boom']);
  });

  it('fx 생산자 파이프라인이 남의 소비자 throw로 죽지 않는다', async () => {
    const subj = Subject.make<number>();
    subj.toCallbag()(
      0,
      callbagConsumer<number>({
        throwOn: 1,
        message: 'downstream-consumer-boom',
      }).consumer
    );
    const values: number[] = [];
    const exits: Array<Exit<void, UnknownError>> = [];
    Stream.of(1, 2, 3)
      .tap(v => subj.push(v))
      .subscribe({ next: v => values.push(v), terminate: e => exits.push(e) });

    expect(values).toEqual([1, 2, 3]);
    expect(exits).toEqual([Exit.success]);
    await captured.flush();
    expect(messagesOf(captured.errors)).toEqual(['downstream-consumer-boom']);
  });

  it('종료한 뒤 run이 던지면 end를 바꾸지 않고 보고한다', async () => {
    const c = callbagConsumer<number>();
    Stream.make<number, string, never>((_env, sink) => {
      sink(start(() => {}));
      sink(terminate(Exit.fail('first')));
      throw new Error('after terminate');
    }).toCallbag()(0, c.consumer);

    expect(c.ends).toEqual([{ error: 'first' }]);
    await captured.flush();
    expect(messagesOf(captured.errors)).toEqual(['after terminate']);
  });

  it('run throw를 접는 Cancel이 던지면 보고하고 end(2)는 run throw로 한 번 가며 scope는 닫힌다', async () => {
    const c = callbagConsumer<number>();
    const runBoom = new Error('run boom');
    const exits: Array<Exit<unknown, unknown>> = [];
    const greet = () =>
      Stream.make<number, never, never>((env, sink) => {
        env.scope.addFinalizer(exit => exits.push(exit));
        sink(
          start(signal => {
            if (signal === TalkbackKind.Cancel) throw new Error('cancel boom');
          })
        );
        throw runBoom;
      }).toCallbag()(0, c.consumer);

    expect(greet).not.toThrow(); // 정산 중 Cancel 오류는 greet 호출부로 나가지 않는다
    expect(c.ends).toEqual([{ error: runBoom }]);
    expect(exits.map(describeExit)).toEqual(['Failure:UE(run boom)']);
    await captured.flush();
    expect(messagesOf(captured.errors)).toEqual(['cancel boom']);
  });

  it('종료 뒤 도착한 Start의 Cancel이 던지면 보고하고 Start를 보낸 생산자에게 되던지지 않는다', async () => {
    let lateStart: (() => void) | undefined;
    const c = callbagConsumer<number>();
    const runBoom = new Error('run-boom');
    Stream.make<number, never, never>((_env, sink) => {
      lateStart = () =>
        sink(
          start(signal => {
            if (signal === TalkbackKind.Cancel) {
              throw new Error('late-cancel-boom');
            }
          })
        );
      throw runBoom;
    }).toCallbag()(0, c.consumer);
    expect(c.ends).toEqual([{ error: runBoom }]);

    expect(() => lateStart!()).not.toThrow();
    await captured.flush();
    expect(messagesOf(captured.errors)).toEqual(['late-cancel-boom']);
  });

  it('두 번째 Start의 Cancel이 던지면 보고하고 첫 talkback이 수요를 이어 받는다', async () => {
    const c = callbagConsumer<number>();
    let pushed = 0;
    let secondStart: (() => void) | undefined;
    Stream.make<number, never, never>((_env, sink) => {
      sink(
        start(signal => {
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
    }).toCallbag()(0, c.consumer);

    c.pull();
    expect(() => secondStart!()).not.toThrow();
    c.pull();
    expect(c.datas).toEqual([0, 1]);
    expect(c.ends).toEqual([]);
    await captured.flush();
    expect(messagesOf(captured.errors)).toEqual(['second-cancel-boom']);
  });

  it('비동기 소스 위 소비자 throw는 타이머 프레임에서 보고된다', async () => {
    vi.useFakeTimers();
    try {
      Stream.interval(5).toCallbag()(0, ((type: number, data?: unknown) => {
        if (type === 0) {
          (data as (t: number) => void)(1);
        }
        if (type === 1) {
          throw new Error('async-cb-boom');
        }
      }) as unknown as Callbag<number, unknown>);

      expect(() => vi.advanceTimersByTime(5)).not.toThrow();
      expect(vi.getTimerCount()).toBe(0); // 상류 Cancel로 다시 무장하지 않는다
    } finally {
      vi.useRealTimers();
    }
    await captured.flush();
    expect(messagesOf(captured.errors)).toEqual(['async-cb-boom']);
  });
});
