import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';

import { makeRootEnv } from '@/core/env';
import { Exit, type UnknownError } from '@/core/exit';
import { Stream } from '@/stream';
import type { Callbag } from '@/stream/source/callbag';
import { type Sink, SinkSignalKind, TalkbackKind } from '@/stream/types';
import { captureUnhandled, collect, drive, recordSignals } from '@/test-utils';

/** 외래 callbag이 손에 쥐는 소비자 함수 모양. */
type ForeignSink = (type: number, data?: unknown) => void;

/** 수동 제어 가능한 가짜 source callbag(listenable 스타일) — greet 시 sink를 잡아두고 push/end를 노출. */
function makeCallbag<A>() {
  let sink: ((type: number, data?: unknown) => void) | undefined;
  const pulls: number[] = [];
  let cancelled = false;
  const source = ((type: number, data?: unknown) => {
    if (type !== 0) return;
    sink = data as (type: number, data?: unknown) => void;
    // greet back — 상류 talkback(pull/cancel 기록).
    sink(0, (t: number) => {
      if (t === 1) {
        pulls.push(1);
      } else if (t === 2) {
        cancelled = true;
      }
    });
  }) as unknown as Callbag<unknown, A>;
  return {
    source,
    pulls,
    get cancelled() {
      return cancelled;
    },
    push: (value: A) => sink?.(1, value),
    complete: () => sink?.(2),
    error: (err: unknown) => sink?.(2, err),
  };
}

/** pullable source callbag — pull(1)마다 다음 값을 emit하고, 소진되면 complete. */
function pullableOf<A>(values: A[]): Callbag<unknown, A> {
  return ((type: number, data?: unknown) => {
    if (type !== 0) return;
    const sink = data as (t: number, d?: unknown) => void;
    let i = 0;
    let done = false;
    sink(0, (t: number) => {
      if (done) return;
      if (t === 2) {
        done = true;
        return;
      }
      if (i < values.length) {
        sink(1, values[i++]);
      } else {
        done = true;
        sink(2);
      }
    });
  }) as unknown as Callbag<unknown, A>;
}

describe('fromCallbag 소스', () => {
  it('listenable: push를 즉시 흘리고 complete는 Success로 끝난다(pull 불필요)', () => {
    const cb = makeCallbag<number>();
    const d = drive<number, UnknownError>();
    Stream.fromCallbag(cb.source).run(makeRootEnv(), d.sink);

    cb.push(1);
    cb.push(2);
    expect(d.values).toEqual([1, 2]); // 버퍼 없이 즉시 흐른다

    cb.complete();
    expect(d.exits).toHaveLength(1);
    expect(Exit.isSuccess(d.exits[0])).toBe(true);
  });

  it('Pull(1)을 상류 callbag pull(1)로 직결한다(backpressure 보존)', () => {
    const cb = makeCallbag<number>();
    const d = drive<number, UnknownError>();
    Stream.fromCallbag(cb.source).run(makeRootEnv(), d.sink);

    d.pull();
    d.pull();
    expect(cb.pulls).toEqual([1, 1]); // 매 Pull이 상류로 전달된다
  });

  it('pullable callbag을 subscribe lockstep으로 무손실 소비한다', () => {
    const seen: number[] = [];
    let exit: Exit<void, UnknownError> | undefined;
    Stream.fromCallbag(pullableOf([1, 2, 3])).subscribe({
      next: v => seen.push(v),
      terminate: e => {
        exit = e;
      },
    });
    expect(seen).toEqual([1, 2, 3]);
    expect(exit && Exit.isSuccess(exit)).toBe(true);
  });

  it('end(payload 있음)은 Failure(UnknownError)로 종료한다', () => {
    const cb = makeCallbag<number>();
    const d = drive<number, UnknownError>();
    Stream.fromCallbag(cb.source).run(makeRootEnv(), d.sink);

    const boom = new Error('boom');
    cb.error(boom);
    expect(d.exits).toHaveLength(1);
    expect(Exit.isFailure(d.exits[0])).toBe(true);
    if (Exit.isFailure(d.exits[0])) {
      expect(d.exits[0].error._tag).toBe('UnknownError');
      expect(d.exits[0].error.defect).toBe(boom);
    }
  });

  it('cancel(talkback(Cancel))은 상류를 callbag(2)로 끊고 역전송하지 않는다', () => {
    const cb = makeCallbag<number>();
    const d = drive<number, UnknownError>();
    Stream.fromCallbag(cb.source).run(makeRootEnv(), d.sink);

    d.cancel();
    expect(cb.cancelled).toBe(true);

    // 해제 후 도착한 push/complete는 무시된다(역전송 없음).
    cb.push(1);
    cb.complete();
    expect(d.values).toEqual([]);
    expect(d.exits).toEqual([]);
  });

  it('종료(complete) 후 도착한 push는 무시한다', () => {
    const cb = makeCallbag<number>();
    const d = drive<number, UnknownError>();
    Stream.fromCallbag(cb.source).run(makeRootEnv(), d.sink);

    cb.push(1);
    cb.complete();
    cb.push(2); // 무시
    expect(d.values).toEqual([1]);
    expect(d.exits).toHaveLength(1);
  });

  it('scope.close가 상류 구독을 해제한다(백스톱)', () => {
    const cb = makeCallbag<number>();
    const env = makeRootEnv();
    const d = drive<number, UnknownError>();
    Stream.fromCallbag(cb.source).run(env, d.sink);

    env.scope.close({ _tag: 'Interrupt' });
    expect(cb.cancelled).toBe(true);
  });

  it('end(falsy 비-undefined payload)도 Failure(UnknownError)로 종료한다(=== undefined 계약)', () => {
    for (const payload of [0, '', false, null]) {
      const cb = makeCallbag<number>();
      const d = drive<number, UnknownError>();
      Stream.fromCallbag(cb.source).run(makeRootEnv(), d.sink);

      cb.error(payload); // sink(2, payload) — payload가 undefined가 아니면 에러다
      expect(d.exits).toHaveLength(1);
      expect(Exit.isFailure(d.exits[0])).toBe(true);
      if (Exit.isFailure(d.exits[0])) {
        expect(d.exits[0].error._tag).toBe('UnknownError');
        expect(d.exits[0].error.defect).toBe(payload);
      }
    }
  });

  it('cancel 후 Pull은 상류 callbag으로 새지 않는다(post-cancel talkback 무력화)', () => {
    const cb = makeCallbag<number>();
    const d = drive<number, UnknownError>();
    Stream.fromCallbag(cb.source).run(makeRootEnv(), d.sink);

    d.cancel();
    d.pull(); // 닫힌 뒤 Pull — callbag(1)을 보내면 안 된다(use-after-cancel)
    expect(cb.pulls).toEqual([]);
  });
});

function failureDefect(exit: Exit<void, UnknownError> | undefined): unknown {
  if (exit === undefined || !Exit.isFailure(exit)) return 'no-failure';
  return Exit.isUnknownError(exit.error) ? exit.error.defect : 'typed';
}

/** greet 안에서 script를 돌리는 callbag — script가 소비자 함수를 받아 순서를 정한다. */
function scripted<A>(script: (sink: ForeignSink) => void): Callbag<unknown, A> {
  return ((type: number, payload?: unknown) => {
    if (type !== 0) return;
    script(payload as ForeignSink);
  }) as unknown as Callbag<unknown, A>;
}

describe('fromCallbag 오류 경계', () => {
  let captured: ReturnType<typeof captureUnhandled>;
  beforeEach(() => {
    captured = captureUnhandled();
  });
  afterEach(() => {
    captured.restore();
  });

  it('겹친 greet의 talkback은 곧바로 end로 닫고 첫 talkback만 쓴다', async () => {
    const first: number[] = [];
    const second: number[] = [];
    const cb = scripted<number>(sink => {
      sink(0, (t: number) => first.push(t));
      sink(0, (t: number) => second.push(t));
    });
    const r = recordSignals<number>();

    Stream.fromCallbag(cb).run(makeRootEnv(), r.sink);
    expect(second).toEqual([2]);
    r.pull();
    r.cancel();

    expect(r.log).toEqual(['Start']);
    expect(first).toEqual([1, 2]);
    expect(second).toEqual([2]);
    await captured.flush();
    expect(captured.errors).toEqual([]);
  });

  it('take로 끝나면 겹친 greet가 아니라 첫 greet의 상류가 닫힌다', async () => {
    const first: number[] = [];
    const second: number[] = [];
    const cb = scripted<string>(sink => {
      sink(0, (t: number) => first.push(t));
      sink(0, (t: number) => second.push(t));
      sink(1, 'a');
    });

    const { values, exit } = collect(Stream.fromCallbag(cb).take(1));

    expect(values).toEqual(['a']);
    expect(exit).toEqual(Exit.success);
    // Pull 횟수는 하류 연산자가 정한다 — 이 증인은 end가 첫 상류에 한 번, 마지막으로 가는지만 본다.
    expect(first.filter(t => t === 2)).toEqual([2]);
    expect(first.at(-1)).toBe(2);
    expect(second).toEqual([2]);
    await captured.flush();
    expect(captured.errors).toEqual([]);
  });

  it('greet 전 data는 Start 뒤 Failure(UnknownError(TypeError))로 끝내고 늦은 greet를 닫는다', async () => {
    const talkback: number[] = [];
    const cb = scripted<string>(sink => {
      sink(1, 'early');
      sink(0, (t: number) => talkback.push(t));
      sink(1, 'late');
    });
    const r = recordSignals<string>();

    Stream.fromCallbag(cb).run(makeRootEnv(), r.sink);

    expect(r.log).toEqual([
      'Start',
      'Terminate:Failure:UE(Stream.fromCallbag: data came before the greet)',
    ]);
    const defect = failureDefect(r.exits[0]);
    expect(defect).toBeInstanceOf(TypeError);
    expect((defect as TypeError).cause).toBe('early');
    expect(talkback).toEqual([2]);
    await captured.flush();
    expect(captured.errors).toEqual([]);
  });

  it('greet 전 end도 Start 없는 종료가 아니라 Start 뒤 Failure다 — payload는 cause다', async () => {
    const cb = scripted<number>(sink => {
      sink(2, 'pre-end');
    });
    const r = recordSignals<number>();

    Stream.fromCallbag(cb).run(makeRootEnv(), r.sink);

    expect(r.log).toEqual([
      'Start',
      'Terminate:Failure:UE(Stream.fromCallbag: end came before the greet)',
    ]);
    expect((failureDefect(r.exits[0]) as TypeError).cause).toBe('pre-end');
    await captured.flush();
    expect(captured.errors).toEqual([]);
  });

  it('toCallbag으로 다시 내보내도 greet 전 data가 외래 소비자에게 새지 않는다', async () => {
    const cb = scripted<string>(sink => {
      sink(1, 'early');
      sink(0, () => {});
    });
    const seen: string[] = [];
    let endPayload: unknown;

    Stream.fromCallbag(cb).toCallbag()(0, ((type: number, data?: unknown) => {
      if (type === 0) {
        seen.push('greet');
      } else if (type === 1) {
        seen.push(`data:${String(data)}`);
      } else {
        seen.push('end');
        endPayload = data;
      }
    }) as unknown as Callbag<string, unknown>);

    expect(seen).toEqual(['greet', 'end']);
    const reason = Exit.isUnknownError(endPayload)
      ? endPayload.defect
      : endPayload;
    expect(reason).toBeInstanceOf(TypeError);
    await captured.flush();
    expect(captured.errors).toEqual([]);
  });

  it('greet 중 동기 throw는 그 구독의 Failure(UnknownError)라 하류 catchAll이 잡는다', async () => {
    const cb = ((type: number) => {
      if (type === 0) throw new Error('greet-boom');
    }) as unknown as Callbag<unknown, number>;

    const { values, exit } = collect(
      Stream.fromCallbag(cb).catchAll(error =>
        Stream.of(
          Exit.isUnknownError(error) ? (error.defect as Error).message : 'typed'
        )
      )
    );

    expect(values).toEqual(['greet-boom']);
    expect(exit).toEqual(Exit.success);
    await captured.flush();
    expect(captured.errors).toEqual([]);
  });

  it('greet 중 throw는 run 밖으로 새지 않는다 — Start 뒤 Failure 1회', async () => {
    const cb = ((type: number) => {
      if (type === 0) throw new Error('greet-boom');
    }) as unknown as Callbag<unknown, number>;
    const r = recordSignals<number>();

    expect(() =>
      Stream.fromCallbag(cb).run(makeRootEnv(), r.sink)
    ).not.toThrow();

    expect(r.log).toEqual(['Start', 'Terminate:Failure:UE(greet-boom)']);
    await captured.flush();
    expect(captured.errors).toEqual([]);
  });

  it('greet가 Start 뒤에 던지면 상류를 닫고 Failure로 끝낸다', async () => {
    const talkback: number[] = [];
    const cb = scripted<number>(sink => {
      sink(0, (t: number) => talkback.push(t));
      throw new Error('after-greet-boom');
    });
    const r = recordSignals<number>();

    expect(() =>
      Stream.fromCallbag(cb).run(makeRootEnv(), r.sink)
    ).not.toThrow();

    expect(r.log).toEqual(['Start', 'Terminate:Failure:UE(after-greet-boom)']);
    expect(talkback).toEqual([2]);
    await captured.flush();
    expect(captured.errors).toEqual([]);
  });

  it('Start 배달이 던지면 외래 greet는 throw를 보지 않고 상류가 닫히며 run 호출부가 받는다', async () => {
    const talkback: number[] = [];
    const foreignSaw: unknown[] = [];
    const cb = scripted<string>(sink => {
      try {
        sink(0, (t: number) => talkback.push(t));
        sink(1, 'x');
      } catch (error) {
        foreignSaw.push(error);
      }
    });
    const r = recordSignals<string>('Start', 'start-boom');

    expect(() => Stream.fromCallbag(cb).run(makeRootEnv(), r.sink)).toThrow(
      'start-boom'
    );

    expect(foreignSaw).toEqual([]);
    expect(talkback).toEqual([2]);
    expect(r.log).toEqual(['Start']);
    await captured.flush();
    expect(captured.errors).toEqual([]);
  });

  it('외래 greet가 Start throw를 삼키는 구현이어도 run 호출부는 그 throw를 받는다', async () => {
    const swallowed: unknown[] = [];
    const cb = scripted<number>(sink => {
      try {
        sink(0, () => {});
      } catch (error) {
        swallowed.push(error);
      }
    });
    const r = recordSignals<number>('Start', 'start-boom');

    expect(() => Stream.fromCallbag(cb).run(makeRootEnv(), r.sink)).toThrow(
      'start-boom'
    );

    expect(swallowed).toEqual([]);
    await captured.flush();
    expect(captured.errors).toEqual([]);
  });

  it('Start throw 뒤 외래 greet가 다른 throw를 내면 Start throw가 이기고 외래 throw는 보고한다', async () => {
    const foreignError = new Error('foreign-boom');
    const cb = scripted<number>(sink => {
      sink(0, () => {});
      throw foreignError;
    });
    const r = recordSignals<number>('Start', 'start-boom');

    expect(() => Stream.fromCallbag(cb).run(makeRootEnv(), r.sink)).toThrow(
      'start-boom'
    );

    await captured.flush();
    expect(captured.errors).toEqual([foreignError]);
  });

  it('greet가 비동기로 와도 Start 배달이 던지면 외래 greet는 throw를 보지 않고 그 구독을 Failure(UnknownError)로 끝낸다', async () => {
    const talkback: number[] = [];
    let greetLater: () => void = () => {};
    const cb = ((type: number, payload?: unknown) => {
      if (type !== 0) return;
      const sink = payload as ForeignSink;
      greetLater = () => sink(0, (t: number) => talkback.push(t));
    }) as unknown as Callbag<unknown, number>;
    const r = recordSignals<number>('Start', 'start-boom');

    expect(() =>
      Stream.fromCallbag(cb).run(makeRootEnv(), r.sink)
    ).not.toThrow();
    expect(r.log).toEqual([]);
    expect(() => greetLater()).not.toThrow();

    expect(r.log).toEqual(['Start', 'Terminate:Failure:UE(start-boom)']);
    expect(talkback).toEqual([2]);
    await captured.flush();
    expect(captured.errors).toEqual([]);
  });

  it('하류가 Start 중 Cancel한 뒤 외래 greet가 던지면 종료를 더 보내지 않고 보고한다', async () => {
    const talkback: number[] = [];
    const foreignError = new Error('foreign-boom');
    const cb = scripted<number>(sink => {
      sink(0, (t: number) => talkback.push(t));
      throw foreignError;
    });
    const log: string[] = [];
    const cancelOnStart: Sink<number, UnknownError> = signal => {
      if (signal.tag !== SinkSignalKind.Start) {
        log.push(signal.tag === SinkSignalKind.Push ? 'Push' : 'Terminate');
        return;
      }
      log.push('Start');
      signal.talkback(TalkbackKind.Cancel);
    };

    expect(() =>
      Stream.fromCallbag(cb).run(makeRootEnv(), cancelOnStart)
    ).not.toThrow();

    expect(log).toEqual(['Start']);
    expect(talkback).toEqual([2]);
    await captured.flush();
    expect(captured.errors).toEqual([foreignError]);
  });

  it('Start 배달 중 첫 Pull 관통 throw는 구독 시작 호출부로 간다 — catchAll은 못 잡는다', async () => {
    const cb = scripted<string>(sink => {
      sink(0, (t: number) => {
        if (t === 1) throw new Error('first-pull');
      });
    });

    const { values, exit } = collect(
      Stream.fromCallbag(cb).catchAll(() => Stream.of('caught'))
    );

    expect(values).toEqual([]);
    expect((failureDefect(exit) as Error).message).toBe('first-pull');
    await captured.flush();
    expect(captured.errors).toEqual([]);
  });

  it('상류 Pull의 관통 throw는 봉인하지 않는다 — Pull 호출부로 가고 다음 Pull은 흐른다', async () => {
    let armed = true;
    const cb = scripted<number>(sink => {
      sink(0, (t: number) => {
        if (t !== 1) return;
        if (armed) {
          armed = false;
          throw new Error('pull-boom');
        }
        sink(1, 1);
      });
    });
    const d = drive<number, UnknownError>();
    Stream.fromCallbag(cb).run(makeRootEnv(), d.sink);

    expect(() => d.pull()).toThrow('pull-boom');
    d.pull();

    expect(d.values).toEqual([1]);
    expect(d.exits).toEqual([]);
    await captured.flush();
    expect(captured.errors).toEqual([]);
  });

  it('비동기 data의 하류 throw는 외래 callbag으로 돌아가지 않는다 — 살아 있으면 Failure 1회', async () => {
    const cb = makeCallbag<number>();
    const env = makeRootEnv();
    const r = recordSignals<number>('Push');
    Stream.fromCallbag(cb.source).run(env, r.sink);

    expect(() => cb.push(1)).not.toThrow();
    expect(() => cb.push(2)).not.toThrow();

    expect(r.log).toEqual([
      'Start',
      'Push:1',
      'Terminate:Failure:UE(raw-boom)',
    ]);
    expect(cb.cancelled).toBe(false);
    env.scope.close(Exit.interrupt);
    expect(cb.cancelled).toBe(true);
    await captured.flush();
    expect(captured.errors).toEqual([]);
  });

  it('하류가 Cancel한 뒤 던진 data throw는 보고된다', async () => {
    const cb = makeCallbag<number>();
    const consumerError = new Error('consumer-boom');
    Stream.fromCallbag(cb.source).toCallbag()(0, ((type: number) => {
      if (type === 1) throw consumerError;
    }) as unknown as Callbag<number, unknown>);

    expect(() => cb.push(1)).not.toThrow();

    expect(cb.cancelled).toBe(true);
    await captured.flush();
    expect(captured.errors).toEqual([consumerError]);
  });

  it('pullable callbag의 Pull 안 data 배달 throw도 외래 callbag으로 돌아가지 않고 보고된다', async () => {
    const upstream: number[] = [];
    let i = 0;
    const cb = scripted<number>(sink => {
      sink(0, (t: number) => {
        upstream.push(t);
        if (t === 1) {
          sink(1, (i += 1));
        }
      });
    });
    const dataError = new Error('data-boom');
    let pull: () => void = () => {};
    const ends: unknown[] = [];
    Stream.fromCallbag(cb).toCallbag()(0, ((type: number, data?: unknown) => {
      if (type === 0) {
        const tb = data as (t: number) => void;
        pull = () => tb(1);
        return;
      }
      if (type === 1) throw dataError;
      ends.push(data);
    }) as unknown as Callbag<number, unknown>);

    expect(() => pull()).not.toThrow();

    expect(upstream).toEqual([1, 2]);
    expect(ends).toEqual([]);
    await captured.flush();
    expect(captured.errors).toEqual([dataError]);
  });

  it('이미 UnknownError인 end payload는 다시 감싸지 않는다 — toCallbag round trip은 한 겹이다', async () => {
    const boom = new Error('defect');

    const { exit } = collect(
      Stream.fromCallbag(
        Stream.of(1)
          .map((): number => {
            throw boom;
          })
          .toCallbag()
      )
    );

    expect(failureDefect(exit)).toBe(boom);
    await captured.flush();
    expect(captured.errors).toEqual([]);
  });

  it('undefined를 던진 결함도 toCallbag round trip에서 한 겹으로 Failure에 남는다', async () => {
    const { exit } = collect(
      Stream.fromCallbag(
        Stream.of(1)
          .map((): number => {
            throw undefined;
          })
          .toCallbag()
      )
    );

    expect(Exit.isFailure(exit)).toBe(true);
    expect(failureDefect(exit)).toBeUndefined();
    await captured.flush();
    expect(captured.errors).toEqual([]);
  });

  it('end payload가 이미 UnknownError면 그 값 그대로 Failure에 싣는다', async () => {
    const cb = makeCallbag<number>();
    const d = drive<number, UnknownError>();
    Stream.fromCallbag(cb.source).run(makeRootEnv(), d.sink);
    const defect = Exit.unknownError(new Error('defect'));

    cb.error(defect);

    expect(d.exits).toHaveLength(1);
    const [exit] = d.exits;
    expect(Exit.isFailure(exit) && exit.error).toBe(defect);
    await captured.flush();
    expect(captured.errors).toEqual([]);
  });

  it('payload 없는 end는 Success라 toCallbag의 Failure(undefined)는 Success로 읽힌다', async () => {
    const { exit } = collect(
      Stream.fromCallbag(Stream.fail(undefined).toCallbag())
    );

    expect(exit).toEqual(Exit.success);
    await captured.flush();
    expect(captured.errors).toEqual([]);
  });

  it('닫힌 scope로 run하면 Start만 보내고 greet하지 않는다', async () => {
    let greets = 0;
    const cb = ((type: number) => {
      if (type === 0) {
        greets += 1;
      }
    }) as unknown as Callbag<unknown, number>;
    const env = makeRootEnv();
    env.scope.close(Exit.success);
    const r = recordSignals<number>();

    Stream.fromCallbag(cb).run(env, r.sink);

    expect(greets).toBe(0);
    expect(r.log).toEqual(['Start']);
    await captured.flush();
    expect(captured.errors).toEqual([]);
  });

  it('구독이 닫힌 뒤 늦게 온 greet의 talkback end가 던지면 외래 greet로 내보내지 않고 보고한다', async () => {
    let greet: ((talkback: (t: number) => void) => void) | undefined;
    const cb = ((type: number, payload?: unknown) => {
      if (type !== 0) return;
      const sink = payload as ForeignSink;
      greet = talkback => sink(0, talkback);
    }) as unknown as Callbag<unknown, number>;
    const env = makeRootEnv();
    Stream.fromCallbag(cb).run(env, recordSignals<number>().sink);
    env.scope.close(Exit.interrupt);
    const lateError = new Error('late-end');

    expect(() =>
      greet?.((t: number) => {
        if (t === 2) throw lateError;
      })
    ).not.toThrow();

    await captured.flush();
    expect(captured.errors).toEqual([lateError]);
  });

  it('상류가 end로 끝나면 backstop은 그 상류에 end를 되보내지 않는다', async () => {
    const cb = makeCallbag<number>();
    const env = makeRootEnv();
    const d = drive<number, UnknownError>();
    Stream.fromCallbag(cb.source).run(env, d.sink);

    cb.complete();
    env.scope.close(Exit.interrupt);

    expect(d.exits).toEqual([Exit.success]);
    expect(cb.cancelled).toBe(false);
    await captured.flush();
    expect(captured.errors).toEqual([]);
  });

  it('하류 배달 throw로 정산된 구독에서도 상류가 end로 끝나면 backstop은 그 상류에 end를 되보내지 않는다', async () => {
    const cb = makeCallbag<number>();
    const env = makeRootEnv();
    const r = recordSignals<number>('Push');
    Stream.fromCallbag(cb.source).run(env, r.sink);

    cb.push(1);
    cb.complete();
    env.scope.close(Exit.interrupt);

    expect(r.log).toEqual([
      'Start',
      'Push:1',
      'Terminate:Failure:UE(raw-boom)',
    ]);
    expect(cb.cancelled).toBe(false);
    await captured.flush();
    expect(captured.errors).toEqual([]);
  });

  it('Cancel의 end(2) throw는 Cancel 호출부로 전파되고 보고하지 않는다', async () => {
    const cb = scripted<number>(sink => {
      sink(0, (t: number) => {
        if (t === 2) throw new Error('cancel-end');
      });
    });
    const d = drive<number, UnknownError>();
    Stream.fromCallbag(cb).run(makeRootEnv(), d.sink);

    expect(() => d.cancel()).toThrow('cancel-end');

    await captured.flush();
    expect(captured.errors).toEqual([]);
  });

  it('backstop의 end(2) throw는 Scope가 격리하고 보고한다', async () => {
    const endError = new Error('backstop-end');
    const cb = scripted<number>(sink => {
      sink(0, (t: number) => {
        if (t === 2) throw endError;
      });
    });
    const env = makeRootEnv();
    Stream.fromCallbag(cb).run(env, drive<number, UnknownError>().sink);

    expect(() => env.scope.close(Exit.interrupt)).not.toThrow();

    await captured.flush();
    expect(captured.errors).toEqual([endError]);
  });
});
