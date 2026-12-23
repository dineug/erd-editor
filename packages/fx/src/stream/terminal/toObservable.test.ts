import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vite-plus/test';

import { Exit, type UnknownError } from '@/core/exit';
import { Stream } from '@/stream';
import { push, start } from '@/stream/sink-signal';
import type {
  ObservableObserver,
  ObservableSubscription,
} from '@/stream/source/observable';
import { Subject } from '@/stream/subject';
import { type Talkback, TalkbackKind } from '@/stream/types';
import { captureUnhandled, interruptAfterOne, messagesOf } from '@/test-utils';

const observableKey =
  (typeof Symbol === 'function' &&
    (Symbol as { observable?: symbol }).observable) ||
  '@@observable';

describe('toObservable (Stream → ES Observable)', () => {
  it('observer 객체형: next로 모든 값을 보고 complete로 끝난다', () => {
    const seen: number[] = [];
    let completed = false;
    Stream.of(1, 2, 3)
      .toObservable()
      .subscribe({
        next: v => seen.push(v),
        complete: () => {
          completed = true;
        },
      });
    expect(seen).toEqual([1, 2, 3]);
    expect(completed).toBe(true);
  });

  it('positional 콜백형: (next, error, complete)도 받는다', () => {
    const seen: number[] = [];
    let completed = false;
    Stream.of(1, 2)
      .toObservable()
      .subscribe(
        v => seen.push(v),
        undefined,
        () => {
          completed = true;
        }
      );
    expect(seen).toEqual([1, 2]);
    expect(completed).toBe(true);
  });

  it('Failure는 observer.error로 매핑한다', () => {
    let err: unknown;
    let completed = false;
    Stream.fail('boom')
      .toObservable()
      .subscribe({
        error: e => {
          err = e;
        },
        complete: () => {
          completed = true;
        },
      });
    expect(err).toBe('boom');
    expect(completed).toBe(false);
  });

  it('자연 완료 시 subscription.closed가 true가 된다', () => {
    const sub = Stream.of(1)
      .toObservable()
      .subscribe({ next: () => {} });
    expect(sub.closed).toBe(true);
  });

  it('unsubscribe는 상류를 취소하고 역통지하지 않으며 멱등이다', () => {
    const cancelSpy = vi.fn();
    const completeSpy = vi.fn();
    const errorSpy = vi.fn();
    // pull에 아무 값도 내지 않는 열린 소스 — unsubscribe가 끊는다.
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

    const sub = open.toObservable().subscribe({
      next: () => {},
      error: errorSpy,
      complete: completeSpy,
    });
    expect(sub.closed).toBe(false);

    sub.unsubscribe();
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(sub.closed).toBe(true);
    expect(completeSpy).not.toHaveBeenCalled(); // 떠난 consumer 역통지 없음
    expect(errorSpy).not.toHaveBeenCalled();

    sub.unsubscribe(); // 멱등
    expect(cancelSpy).toHaveBeenCalledTimes(1);
  });

  it('observer.next throw는 보고하고 구독을 이어 간다 — error로 되돌리지 않는다', async () => {
    const captured = captureUnhandled();
    try {
      const seen: number[] = [];
      let err: unknown;
      const completeSpy = vi.fn();
      const sub = Stream.of(1, 2, 3)
        .toObservable()
        .subscribe({
          next: v => {
            seen.push(v);
            throw new Error('consumer boom');
          },
          error: e => {
            err = e;
          },
          complete: completeSpy,
        });
      expect(seen).toEqual([1, 2, 3]); // 던진 뒤에도 다음 값을 받는다
      expect(err).toBeUndefined(); // 소비자 throw는 스트림의 실패가 아니다
      expect(completeSpy).toHaveBeenCalledTimes(1);
      expect(sub.closed).toBe(true);
      await captured.flush();
      expect(messagesOf(captured.errors)).toEqual([
        'consumer boom',
        'consumer boom',
        'consumer boom',
      ]);
    } finally {
      captured.restore();
    }
  });

  it('Symbol.observable interop으로 self를 노출한다', () => {
    const obs = Stream.of(1).toObservable();
    expect(
      (obs as unknown as Record<string | symbol, () => unknown>)[
        observableKey
      ]()
    ).toBe(obs);
  });

  it('round-trip: fromObservable(toObservable(stream))이 값과 Success를 보존한다', () => {
    const seen: number[] = [];
    let exit: Exit<void, UnknownError> | undefined;
    Stream.fromObservable<number>(Stream.of(1, 2, 3).toObservable()).subscribe({
      next: v => seen.push(v),
      terminate: e => {
        exit = e;
      },
    });
    expect(seen).toEqual([1, 2, 3]);
    expect(exit && Exit.isSuccess(exit)).toBe(true);
  });
});

describe('toObservable — Interrupt 종료', () => {
  it('Interrupt는 complete로 낸다 — 종료 콜백 없는 닫힘을 만들지 않는다', () => {
    const seen: number[] = [];
    let completed = 0;
    let errored = 0;
    const subscription = interruptAfterOne.toObservable().subscribe({
      next: v => seen.push(v),
      error: () => {
        errored += 1;
      },
      complete: () => {
        completed += 1;
      },
    });

    expect(seen).toEqual([1]);
    // 어느 갈래에도 안 들면 구독은 닫혔는데 종료 콜백이 영영 안 오는 상태가 남는다(ES 계약 위반).
    expect([completed, errored]).toEqual([1, 0]);
    expect(subscription.closed).toBe(true);
  });
});

describe('toObservable — 소비자 콜백의 보고', () => {
  let captured: ReturnType<typeof captureUnhandled>;
  beforeEach(() => {
    captured = captureUnhandled();
  });
  afterEach(() => captured.restore());

  it('positional 형태에서도 next throw는 보고되고 나머지 값이 온다', async () => {
    const seen: number[] = [];
    Stream.of(1, 2, 3)
      .toObservable()
      .subscribe(v => {
        seen.push(v);
        if (v === 1) {
          throw new Error('positional');
        }
      });

    expect(seen).toEqual([1, 2, 3]);
    await captured.flush();
    expect(messagesOf(captured.errors)).toEqual(['positional']);
  });

  it('error 콜백이 없으면 Failure는 보고된다 — 결함은 원래 throw 값으로', async () => {
    const defect = new Error('defect');
    Stream.fail('lost').toObservable().subscribe({});
    Stream.of(1)
      .map((): number => {
        throw defect;
      })
      .toObservable()
      .subscribe(() => {});

    await captured.flush();
    expect(captured.errors).toEqual(['lost', defect]);
    expect(captured.errors[1]).toBe(defect);
  });

  it('error·complete 콜백이 던지면 보고된다', async () => {
    Stream.fail('boom')
      .toObservable()
      .subscribe({
        error: () => {
          throw new Error('err-handler');
        },
      });
    Stream.of(1)
      .toObservable()
      .subscribe({
        complete: () => {
          throw new Error('cmp-handler');
        },
      });

    await captured.flush();
    expect(messagesOf(captured.errors)).toEqual(['err-handler', 'cmp-handler']);
  });

  it('error·complete는 observer의 메서드로 불린다 — this에 기대는 클래스형 observer도 종료를 받는다', async () => {
    class Recorder {
      readonly log: string[] = [];
      next(value: number) {
        this.log.push(`next:${value}`);
      }
      error(error: unknown) {
        this.log.push(`error:${String(error)}`);
      }
      complete() {
        this.log.push('complete');
      }
    }
    const failed = new Recorder();
    const completed = new Recorder();

    Stream.fail('boom').toObservable().subscribe(failed);
    Stream.of(1).toObservable().subscribe(completed);
    expect(failed.log).toEqual(['error:boom']);
    expect(completed.log).toEqual(['next:1', 'complete']);
    await captured.flush();
    expect(captured.errors).toEqual([]);
  });

  it('hot 상류에서 next가 던져도 구독은 남아 다음 값을 받고 형제도 받는다', async () => {
    const subj = Subject.make<number>();
    const a: number[] = [];
    const b: number[] = [];
    const subA = subj
      .asStream()
      .toObservable()
      .subscribe({
        next: v => {
          a.push(v);
          if (v === 1) {
            throw new Error('a-boom');
          }
        },
      });
    subj
      .asStream()
      .toObservable()
      .subscribe({ next: v => b.push(v) });

    expect(() => subj.push(1)).not.toThrow();
    subj.push(2);
    subA.unsubscribe(); // 살아 있는 구독이라 해지가 Subject sink를 뗀다
    subj.push(3);
    expect(a).toEqual([1, 2]);
    expect(b).toEqual([1, 2, 3]);
    await captured.flush();
    expect(messagesOf(captured.errors)).toEqual(['a-boom']);
  });

  it('closed를 노출하는 소비자가 떠날 때 상류 Cancel이 던지면 보고하고 scope는 닫는다', async () => {
    const exits: Array<Exit<unknown, unknown>> = [];
    let pulled = 0;
    const source = Stream.make<number, never, never>((env, sink) => {
      env.scope.addFinalizer(exit => exits.push(exit));
      sink(
        start(signal => {
          if (signal === TalkbackKind.Cancel) {
            throw new Error('leave-cancel-boom');
          }
          sink(push(pulled++));
        })
      );
    });
    const values: number[] = [];
    const takeOne: ObservableObserver<number> & { closed: boolean } = {
      closed: false,
      next(v) {
        values.push(v);
        this.closed = true;
      },
    };

    const sub = source.toObservable().subscribe(takeOne);
    expect(values).toEqual([0]);
    expect(pulled).toBe(1);
    expect(exits).toEqual([Exit.interrupt]);
    expect(sub.closed).toBe(true);
    await captured.flush();
    expect(messagesOf(captured.errors)).toEqual(['leave-cancel-boom']);
  });

  it('비동기 프레임에서 next가 던져도 보고하고 계속 받는다', async () => {
    vi.useFakeTimers();
    try {
      const log: string[] = [];
      Stream.interval(5)
        .take(3)
        .toObservable()
        .subscribe({
          next: v => {
            log.push(`n${v}`);
            if (v === 1) {
              throw new Error('timer-boom');
            }
          },
          error: () => log.push('error'),
          complete: () => log.push('complete'),
        });

      vi.advanceTimersByTime(20);
      expect(log).toEqual(['n0', 'n1', 'n2', 'complete']);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
    await captured.flush();
    expect(messagesOf(captured.errors)).toEqual(['timer-boom']);
  });
});

describe('toObservable — 출구 표현·observer 정규화·소비자 closed', () => {
  it('Failure(UnknownError)는 error에 원래 throw 값을 싣는다 — 타입드 오류는 그대로', () => {
    const defect = new Error('defect');
    const errors: unknown[] = [];
    Stream.of(1)
      .map((): number => {
        throw defect;
      })
      .toObservable()
      .subscribe({ error: e => errors.push(e) });
    Stream.fail('typed')
      .toObservable()
      .subscribe({ error: e => errors.push(e) });

    expect(errors).toEqual([defect, 'typed']);
    expect(errors[0]).toBe(defect);
  });

  it('round trip은 결함을 한 겹으로 보존한다', () => {
    const defect = new Error('defect');
    const exits: Array<Exit<void, UnknownError>> = [];
    Stream.fromObservable<number>(
      Stream.of(1)
        .map((): number => {
          throw defect;
        })
        .toObservable()
    ).subscribe({ terminate: e => exits.push(e) });

    expect(exits).toHaveLength(1);
    const error = Exit.isFailure(exits[0]) ? exits[0].error : undefined;
    expect(Exit.isUnknownError(error) && error.defect).toBe(defect);
  });

  it('unsubscribe 중 상류 Cancel이 던지면 그 호출자에게 가고 scope는 그래도 닫힌다', () => {
    const exits: Array<Exit<unknown, unknown>> = [];
    const source = Stream.make<number, never, never>((env, sink) => {
      env.scope.addFinalizer(exit => exits.push(exit));
      sink(
        start(signal => {
          if (signal === TalkbackKind.Cancel) {
            throw new Error('unsubscribe-cancel-boom');
          }
        })
      );
    });

    const sub = source.toObservable().subscribe({ next: () => {} });
    // 해지를 요청한 소비자가 받을 호출부다 — 보고로 돌리지 않는다.
    expect(() => sub.unsubscribe()).toThrow('unsubscribe-cancel-boom');
    expect(sub.closed).toBe(true);
    expect(exits).toEqual([Exit.interrupt]);
    expect(() => sub.unsubscribe()).not.toThrow(); // 멱등
  });

  it('observer 없이 subscribe하면 빈 observer로 보고 끝까지 당긴다', () => {
    let pulled = 0;
    const observable = Stream.of(1, 2, 3)
      .tap(() => {
        pulled += 1;
      })
      .toObservable();
    const loose = observable.subscribe as unknown as (
      observer?: unknown
    ) => ObservableSubscription;

    expect(loose.call(observable).closed).toBe(true);
    expect(loose.call(observable, null).closed).toBe(true);
    expect(pulled).toBe(6);
  });

  it('closed를 노출하는 소비자가 배달 중 닫히면 상류를 끊는다 — 동기 소스를 끝까지 당기지 않는다', () => {
    let pulled = 0;
    const exits: Array<Exit<unknown, unknown>> = [];
    const items = Array.from({ length: 100 }, (_, i) => i);
    const source = Stream.make<number, never, never>((env, sink) => {
      env.scope.addFinalizer(exit => exits.push(exit));
      sink(
        start(signal => {
          if (signal === TalkbackKind.Pull && pulled < items.length) {
            sink(push(items[pulled++]));
          }
        })
      );
    });
    const values: number[] = [];
    const takeOne: ObservableObserver<number> & { closed: boolean } = {
      closed: false,
      next(v) {
        values.push(v);
        this.closed = true;
      },
    };

    const sub = source.toObservable().subscribe(takeOne);
    expect(values).toEqual([0]);
    expect(pulled).toBe(1);
    expect(exits).toEqual([Exit.interrupt]);
    expect(sub.closed).toBe(true);
  });

  it('구독할 때 이미 닫힌 소비자에게는 값을 내지 않고 상류를 끊는다', () => {
    let pulled = 0;
    const exits: Array<Exit<unknown, unknown>> = [];
    const source = Stream.make<number, never, never>((env, sink) => {
      env.scope.addFinalizer(exit => exits.push(exit));
      sink(
        start(signal => {
          if (signal === TalkbackKind.Pull) {
            sink(push(pulled++));
          }
        })
      );
    });
    const values: number[] = [];

    const sub = source
      .toObservable()
      .subscribe({ closed: true, next: v => values.push(v) });
    expect(values).toEqual([]);
    expect(pulled).toBe(1);
    expect(exits).toEqual([Exit.interrupt]);
    expect(sub.closed).toBe(true);
  });

  it('next 밖에서 닫힌 소비자에게는 다음 비동기 값을 내지 않고 상류를 끊는다', () => {
    vi.useFakeTimers();
    try {
      let produced = 0;
      const exits: Array<Exit<unknown, unknown>> = [];
      const source = Stream.make<number, never, never>((env, sink) => {
        env.scope.addFinalizer(exit => exits.push(exit));
        sink(
          start(signal => {
            if (signal === TalkbackKind.Pull) {
              setTimeout(() => sink(push(produced++)), 1);
            }
          })
        );
      });
      const values: number[] = [];
      const consumer = {
        closed: false,
        next: (v: number) => {
          values.push(v);
        },
      };

      const sub = source.toObservable().subscribe(consumer);
      vi.advanceTimersByTime(1);
      expect(values).toEqual([0]);
      consumer.closed = true; // 배달과 배달 사이에 소비자가 떠난다
      vi.advanceTimersByTime(1);

      expect(values).toEqual([0]);
      expect(produced).toBe(2);
      expect(exits).toEqual([Exit.interrupt]);
      expect(sub.closed).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
