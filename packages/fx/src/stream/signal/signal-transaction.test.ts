import { describe, expect, it } from 'vite-plus/test';

import { makeRootEnv } from '@/core/env';
import {
  Exit,
  Signal,
  type SignalBeginOptions,
  type SignalTransaction,
  type SignalTransactionHandle,
  type SignalTransactionOptions,
  Stream,
} from '@/index';
import { type Sink, SinkSignalKind } from '@/stream/types';
import { captureUnhandled, messagesOf } from '@/test-utils';

/** 신호의 구독자가 받은 값 — 구독 순간의 지금 값도 든다. */
const heardOf = <T>(signal: Signal<T>): T[] => {
  const heard: T[] = [];
  signal.subscribe({ next: value => heard.push(value) });
  return heard;
};

/** 오류 문구의 첫 마디 — Error는 message로 접는다. */
const headOf = (error: unknown): string =>
  String(messagesOf([error])[0]).split(':')[0]!;

/** 던진 오류 문구의 첫 마디. 던지지 않으면 빈 문자열이다. */
const thrown = (run: () => void): string => {
  try {
    run();
    return '';
  } catch (error) {
    return headOf(error);
  }
};

/** 구독의 끝을 한 줄로 — UnknownError는 원래 throw의 문구로 푼다. */
const endOf = (exit: Exit<unknown, unknown>): string =>
  Exit.isFailure(exit) && Exit.isUnknownError(exit.error)
    ? headOf(exit.error.defect)
    : exit._tag;

type Same<A, B> =
  (<V>() => V extends A ? 1 : 2) extends <V>() => V extends B ? 1 : 2
    ? true
    : false;

/**
 * 배럴이 트랜잭션의 타입 넷을 내고 begin의 손잡이가 SignalTransactionHandle이다. 이름을 배럴에서
 * 빼거나 반환 타입이 갈리면 tsc가 붉는다. 실재하지 않는 호출이라 실행하지 않는다.
 */
function _transactionTypeWitnesses() {
  const options: SignalTransactionOptions = { onCommit: () => {} };
  const transaction: SignalTransaction = Signal.transaction(options);
  const beginOptions: SignalBeginOptions = { rollbackOnly: true };
  const handle: SignalTransactionHandle = transaction.begin(beginOptions);
  const sameTransaction: Same<
    ReturnType<typeof Signal.transaction>,
    SignalTransaction
  > = true;
  const sameHandle: Same<
    ReturnType<ReturnType<typeof Signal.transaction>['begin']>,
    SignalTransactionHandle
  > = true;
  void handle;
  void sameTransaction;
  void sameHandle;
}
void _transactionTypeWitnesses;

/** Signal에 update · is · group이 없고 fx 배럴에 ProvidePipe가 없다. 더하면 지시문이 미사용으로 붉는다. */
function _absentNameWitnesses() {
  const count = Signal.make(0);
  // @ts-expect-error Signal 값에 update가 없다
  void count.update;
  // @ts-expect-error Signal 네임스페이스에 is가 없다
  void Signal.is;
  // @ts-expect-error Signal 네임스페이스에 group이 없다
  void Signal.group;
  // @ts-expect-error fx 배럴은 ProvidePipe를 내지 않는다
  const pipe: import('@/index').ProvidePipe | null = null;
  void pipe;
}
void _absentNameWitnesses;

describe('Signal.transaction — 모양과 이름', () => {
  it('Signal.transaction()이 낸 값에 adopt · begin · dispose · revision이 있다', () => {
    const transaction = Signal.transaction();
    expect(typeof transaction.adopt).toBe('function');
    expect(typeof transaction.begin).toBe('function');
    expect(typeof transaction.dispose).toBe('function');
    expect(typeof transaction.revision).toBe('object');
    expect(transaction.revision).not.toBeNull();
    const handle = transaction.begin();
    expect(typeof handle.commit).toBe('function');
    expect(typeof handle.rollback).toBe('function');
    handle.rollback();
  });

  it('Signal에 update · is · group이라는 이름이 없다', () => {
    const count = Signal.make(0);
    expect(Object.keys(Signal).sort()).toEqual(['make', 'transaction']);
    for (const name of ['update', 'is', 'group']) {
      expect(name in Signal).toBe(false);
      expect(name in count).toBe(false);
    }
  });
});

describe('Signal.transaction — 함께 확정되고 함께 되감기는 신호', () => {
  it('열려 있는 동안의 set은 값만 바꾸고, 통지는 가장 바깥 commit에서 신호마다 한 번 나간다', () => {
    const transaction = Signal.transaction();
    const a = transaction.adopt(Signal.make(0));
    const b = transaction.adopt(Signal.make('x'));
    const heardA = heardOf(a);
    const heardB = heardOf(b);
    const handle = transaction.begin();
    a.set(1);
    a.set(2);
    b.set('y');
    expect(a.get()).toBe(2);
    expect(heardA).toEqual([0]);
    handle.commit();
    expect(heardA).toEqual([0, 2]);
    expect(heardB).toEqual(['x', 'y']);
  });

  it('통지가 시작될 때 모든 신호는 이미 끝 값이다 — 통지의 차례는 처음 쓰인 차례다', () => {
    const transaction = Signal.transaction();
    const a = transaction.adopt(Signal.make(0));
    const b = transaction.adopt(Signal.make(0));
    const log: string[] = [];
    a.subscribe({ next: value => log.push(`a=${value} b는 ${b.get()}`) });
    b.subscribe({ next: value => log.push(`b=${value} a는 ${a.get()}`) });
    log.length = 0;
    const handle = transaction.begin();
    b.set(1);
    a.set(1);
    b.set(2);
    handle.commit();
    expect(log).toEqual(['b=2 a는 1', 'a=1 b는 2']);
  });

  it('rollback은 값을 되돌리고 통지하지 않는다', () => {
    const transaction = Signal.transaction();
    const a = transaction.adopt(Signal.make(0));
    const heard = heardOf(a);
    const handle = transaction.begin();
    a.set(1);
    handle.rollback();
    expect(a.get()).toBe(0);
    expect(heard).toEqual([0]);
  });

  it('안쪽 자리는 저장점이다 — 안쪽 rollback은 안쪽 쓰기만 되돌린다', () => {
    const transaction = Signal.transaction();
    const a = transaction.adopt(Signal.make(0));
    const heard = heardOf(a);
    const outer = transaction.begin();
    a.set(1);
    const inner = transaction.begin();
    a.set(2);
    inner.rollback();
    expect(a.get()).toBe(1);
    outer.commit();
    expect(heard).toEqual([0, 1]);
  });

  it('안쪽 commit 뒤의 바깥 rollback은 안쪽 쓰기까지 되돌린다', () => {
    const transaction = Signal.transaction();
    const a = transaction.adopt(Signal.make(0));
    const heard = heardOf(a);
    const outer = transaction.begin();
    const inner = transaction.begin();
    a.set(2);
    inner.commit();
    expect(heard).toEqual([0]);
    outer.rollback();
    expect(a.get()).toBe(0);
    expect(heard).toEqual([0]);
  });

  it('끝 값이 구독자가 받은 값과 같으면 통지가 없다', () => {
    const transaction = Signal.transaction();
    const a = transaction.adopt(Signal.make(0));
    const heard = heardOf(a);
    const handle = transaction.begin();
    a.set(1);
    a.set(0);
    handle.commit();
    expect(heard).toEqual([0]);
  });

  it('commit과 rollback은 먼저 부른 것만 듣는다', () => {
    const transaction = Signal.transaction();
    const a = transaction.adopt(Signal.make(0));
    const handle = transaction.begin();
    a.set(1);
    handle.commit();
    handle.rollback();
    expect(a.get()).toBe(1);
  });

  it('바깥 자리를 닫으면 닫지 않고 남긴 안쪽 자리는 되감긴다', () => {
    const transaction = Signal.transaction();
    const a = transaction.adopt(Signal.make(0));
    const b = transaction.adopt(Signal.make(0));
    const outer = transaction.begin();
    a.set(1);
    transaction.begin();
    b.set(1);
    outer.commit();
    expect([a.get(), b.get()]).toEqual([1, 0]);
  });

  it('열려 있지 않을 때 든 신호는 그 자리에서 통지한다', () => {
    const transaction = Signal.transaction();
    const a = transaction.adopt(Signal.make(0));
    const heard = heardOf(a);
    a.set(1);
    a.set(1);
    expect(heard).toEqual([0, 1]);
  });

  it('rollbackOnly 자리는 commit해도 되감긴다', () => {
    const transaction = Signal.transaction();
    const a = transaction.adopt(Signal.make(0));
    const heard = heardOf(a);
    const handle = transaction.begin({ rollbackOnly: true });
    a.set(1);
    handle.commit();
    expect(a.get()).toBe(0);
    expect(heard).toEqual([0]);
  });

  it('통지 중인 신호의 set은 열린 자리 안에서도, 값이 같아도 throw이고 값이 그대로다', () => {
    const transaction = Signal.transaction();
    const a = transaction.adopt(Signal.make(0));
    const messages: string[] = [];
    a.subscribe({
      next: value => {
        if (value !== 1) return;
        const handle = transaction.begin();
        messages.push(thrown(() => a.set(2)));
        messages.push(thrown(() => a.set(1)));
        handle.commit();
      },
    });
    a.set(1);
    expect(messages).toEqual([
      'Signal.set was re-entered',
      'Signal.set was re-entered',
    ]);
    expect(a.get()).toBe(1);
  });

  it('rollbackOnly 자리 안에서는 통지 중인 신호도 값만 바뀐다 — 그 안에 겹쳐 연 자리도 같다', () => {
    const transaction = Signal.transaction();
    const a = transaction.adopt(Signal.make(0));
    const seen: number[] = [];
    a.subscribe({
      next: value => {
        if (value !== 1) return;
        const dry = transaction.begin({ rollbackOnly: true });
        a.set(2);
        const inner = transaction.begin();
        a.set(3);
        seen.push(a.get());
        inner.commit();
        dry.commit();
        seen.push(a.get());
      },
    });
    a.set(1);
    expect(seen).toEqual([3, 1]);
  });

  it('열려 있는 동안 구독하면 마지막으로 통지된 값을 받고, 그 자리가 쓴 값은 commit 때 받는다', () => {
    const transaction = Signal.transaction();
    const a = transaction.adopt(Signal.make(0));
    const handle = transaction.begin();
    a.set(1);
    const heard = heardOf(a);
    expect(heard).toEqual([0]);
    handle.commit();
    expect(heard).toEqual([0, 1]);
  });

  it('가장 바깥 commit의 통지 도중 구독자가 열고 닫지 않은 자리가 쓴 값은 그 차례에 나가지 않는다', () => {
    for (const close of ['rollback', 'commit'] as const) {
      const transaction = Signal.transaction();
      const a = transaction.adopt(Signal.make(0));
      const b = transaction.adopt(Signal.make(0));
      const held: SignalTransactionHandle[] = [];
      a.subscribe({
        next: value => {
          if (value !== 1) return;
          held.push(transaction.begin());
          b.set(4);
          b.set(5);
        },
      });
      const heardB = heardOf(b);
      const handle = transaction.begin();
      a.set(1);
      b.set(1);
      handle.commit();
      expect(heardB).toEqual([0, 1]);
      expect(b.get()).toBe(5);
      held[0]![close]();
      expect([close, b.get(), heardB]).toEqual(
        close === 'rollback' ? [close, 1, [0, 1]] : [close, 5, [0, 1, 5]]
      );
    }
  });

  it('통지가 남은 든 신호를 다른 신호의 구독자가 구독하면 첫 값이 get()이고 그 값을 한 번만 받는다', () => {
    const transaction = Signal.transaction();
    const b = transaction.adopt(Signal.make(0));
    const c = transaction.adopt(Signal.make(0));
    const heardC = heardOf(c);
    const lateC: number[] = [];
    b.subscribe({
      next: value => {
        if (value !== 1) return;
        c.subscribe({ next: late => lateC.push(late) });
      },
    });
    const handle = transaction.begin();
    b.set(1);
    c.set(1);
    handle.commit();
    expect(lateC).toEqual([1]);
    expect(heardC).toEqual([0, 1]);
  });

  it('onSubscribe가 던지면 그 구독은 서지 않고 Failure(UnknownError)로 끝난다 — asStream과 연산자를 거쳐도 같다', () => {
    let refuse = false;
    const transaction = Signal.transaction({
      onSubscribe: () => {
        if (refuse) throw new Error('구독을 받지 않는다');
      },
    });
    const a = transaction.adopt(Signal.make(0));
    refuse = true;
    const heard: number[] = [];
    const ended: string[] = [];
    const sources: Stream<number, never, never>[] = [
      a,
      a.asStream(),
      a.map(value => value + 1),
    ];
    for (const source of sources) {
      source.subscribe({
        next: value => heard.push(value),
        terminate: exit => ended.push(endOf(exit)),
      });
    }
    refuse = false;
    a.set(1);
    expect(heard).toEqual([]);
    expect(ended).toEqual([
      '구독을 받지 않는다',
      '구독을 받지 않는다',
      '구독을 받지 않는다',
    ]);
  });

  it('asStream과 연산자를 거친 구독도 onSubscribe를 지난다', () => {
    let subscribes = 0;
    const transaction = Signal.transaction({
      onSubscribe: () => void subscribes++,
    });
    const a = transaction.adopt(Signal.make(0));
    a.asStream().subscribe({ next: () => {} });
    a.map(value => value + 1).subscribe({ next: () => {} });
    expect(subscribes).toBe(2);
  });

  it('onCommit은 가장 바깥 commit의 통지가 끝난 뒤에 한 번 불린다', () => {
    const log: string[] = [];
    const transaction = Signal.transaction({
      onCommit: () => log.push('onCommit'),
    });
    const a = transaction.adopt(Signal.make(0));
    a.subscribe({ next: value => log.push(`a=${value}`) });
    log.length = 0;
    const outer = transaction.begin();
    const inner = transaction.begin();
    a.set(1);
    inner.commit();
    expect(log).toEqual([]);
    outer.commit();
    expect(log).toEqual(['a=1', 'onCommit']);
  });

  it('열려 있지 않을 때의 set은 확정 하나다 — 통지 뒤에 onCommit이 한 번 불린다', () => {
    const log: string[] = [];
    const transaction = Signal.transaction({
      onCommit: () => log.push('onCommit'),
    });
    const a = transaction.adopt(Signal.make(0));
    a.subscribe({ next: value => log.push(`a=${value}`) });
    log.length = 0;
    a.set(1);
    a.set(1);
    expect(log).toEqual(['a=1', 'onCommit']);
  });

  it('rollback과 rollbackOnly 자리는 onCommit을 부르지 않는다', () => {
    let commits = 0;
    const transaction = Signal.transaction({ onCommit: () => void commits++ });
    const a = transaction.adopt(Signal.make(0));
    const handle = transaction.begin();
    a.set(1);
    handle.rollback();
    const dry = transaction.begin({ rollbackOnly: true });
    a.set(1);
    dry.commit();
    expect(commits).toBe(0);
  });

  it('쓴 것이 없는 확정도 onCommit을 부른다 — 통지 도중이면 바깥 통지가 끝날 때 한 번에 친다', () => {
    const log: string[] = [];
    const transaction = Signal.transaction({
      onCommit: () => log.push('onCommit'),
    });
    const a = transaction.adopt(Signal.make(0));
    transaction.begin().commit();
    expect(log).toEqual(['onCommit']);
    log.length = 0;
    a.subscribe({
      next: value => {
        log.push(`a=${value}`);
        if (value === 1) {
          transaction.begin().commit();
        }
      },
    });
    a.subscribe({ next: value => log.push(`again=${value}`) });
    log.length = 0;
    a.set(1);
    expect(log).toEqual(['a=1', 'again=1', 'onCommit']);
  });

  it('통지 도중에 구독자가 일으킨 확정은 onCommit을 따로 부르지 않고 바깥 통지가 끝날 때 한 번에 친다', () => {
    const log: string[] = [];
    const transaction = Signal.transaction({
      onCommit: () => log.push('onCommit'),
    });
    const a = transaction.adopt(Signal.make(0));
    const b = transaction.adopt(Signal.make(0));
    const c = transaction.adopt(Signal.make(0));
    a.subscribe({
      next: value => {
        log.push(`a=${value}`);
        if (value === 1) {
          c.set(1);
        }
      },
    });
    b.subscribe({ next: value => log.push(`b=${value}`) });
    c.subscribe({ next: value => log.push(`c=${value}`) });
    log.length = 0;
    const handle = transaction.begin();
    a.set(1);
    b.set(1);
    handle.commit();
    expect(log).toEqual(['a=1', 'c=1', 'b=1', 'onCommit']);
  });

  it('든 신호의 첫 배달 안에서 일으킨 확정은 onCommit을 그 배달이 끝난 뒤에 한 번 친다', () => {
    const log: string[] = [];
    const transaction = Signal.transaction({
      onCommit: () => log.push('onCommit'),
    });
    const a = transaction.adopt(Signal.make(0));
    const b = transaction.adopt(Signal.make(0));
    const c = transaction.adopt(Signal.make(0));
    b.subscribe({ next: value => log.push(`b=${value}`) });
    log.length = 0;
    a.subscribe({
      next: value => {
        log.push(`a=${value} 들어옴`);
        if (value === 0) {
          b.set(1);
          c.set(1);
          transaction.begin().commit();
        }
        log.push(`a=${value} 나감`);
      },
    });
    expect(log).toEqual(['a=0 들어옴', 'b=1', 'a=0 나감', 'onCommit']);
    log.length = 0;
    b.set(2);
    expect(log).toEqual(['b=2', 'onCommit']);
  });

  it('첫 배달 안에 겹친 첫 배달도 한 겹이다 — onCommit은 가장 바깥 배달이 끝난 뒤에 한 번이다', () => {
    const log: string[] = [];
    const transaction = Signal.transaction({
      onCommit: () => log.push('onCommit'),
    });
    const a = transaction.adopt(Signal.make(0));
    const b = transaction.adopt(Signal.make(0));
    const c = transaction.adopt(Signal.make(0));
    a.subscribe({
      next: () => {
        b.subscribe({
          next: value => {
            if (value === 0) {
              c.set(1);
            }
          },
        });
        log.push('안쪽 구독이 돌아왔다');
      },
    });
    expect(log).toEqual(['안쪽 구독이 돌아왔다', 'onCommit']);
  });

  it('첫 배달 안에 확정이 없으면 onCommit을 부르지 않는다 — 통지 안의 구독도 바깥 통지에 맡긴다', () => {
    const log: string[] = [];
    const transaction = Signal.transaction({
      onCommit: () => log.push('onCommit'),
    });
    const a = transaction.adopt(Signal.make(0));
    const b = transaction.adopt(Signal.make(0));
    a.subscribe({ next: value => log.push(`a=${value}`) });
    expect(log).toEqual(['a=0']);
    log.length = 0;
    a.subscribe({
      next: value => {
        if (value === 1) {
          b.subscribe({ next: () => b.get() });
        }
      },
    });
    a.set(1);
    expect(log).toEqual(['a=1', 'onCommit']);
  });

  it('들지 않은 신호의 첫 배달은 겹이 아니다 — 그 안의 확정은 그 자리에서 onCommit을 부른다', () => {
    const log: string[] = [];
    const transaction = Signal.transaction({
      onCommit: () => log.push('onCommit'),
    });
    const a = transaction.adopt(Signal.make(0));
    const outside = Signal.make(0);
    outside.subscribe({
      next: () => {
        log.push('들어옴');
        a.set(1);
        log.push('나감');
      },
    });
    expect(log).toEqual(['들어옴', 'onCommit', '나감']);
  });

  it('revision은 든 신호가 쓰일 때마다 새 객체이고 되감기면 열 때의 객체로 돌아온다', () => {
    const transaction = Signal.transaction();
    const a = transaction.adopt(Signal.make(0));
    const before = transaction.revision;
    const handle = transaction.begin();
    a.set(1);
    const written = transaction.revision;
    expect(written === before).toBe(false);
    a.set(2);
    expect(transaction.revision === written).toBe(false);
    handle.rollback();
    expect(transaction.revision === before).toBe(true);
    a.set(1);
    expect(transaction.revision === before).toBe(false);
  });

  it('안쪽 자리를 되감으면 revision은 안쪽 자리를 열 때의 객체다', () => {
    const transaction = Signal.transaction();
    const a = transaction.adopt(Signal.make(0));
    const outer = transaction.begin();
    a.set(1);
    const atInner = transaction.revision;
    const inner = transaction.begin();
    a.set(2);
    inner.rollback();
    expect(transaction.revision === atInner).toBe(true);
    outer.commit();
    expect(transaction.revision === atInner).toBe(true);
  });

  it('값을 처음 값으로 되돌려 확정해도 쓰인 것이라 revision은 새 객체다', () => {
    const transaction = Signal.transaction();
    const a = transaction.adopt(Signal.make(0));
    const before = transaction.revision;
    const handle = transaction.begin();
    a.set(1);
    a.set(0);
    handle.commit();
    expect(a.get()).toBe(0);
    expect(transaction.revision === before).toBe(false);
  });

  it('통지 도중에 연 자리가 아직 통지되지 않은 신호를 통지 전의 값으로 되돌려도 revision은 새 객체다', () => {
    const transaction = Signal.transaction();
    const n = transaction.adopt(Signal.make(0));
    const m = transaction.adopt(Signal.make(0));
    const seen: object[] = [];
    n.subscribe({
      next: value => {
        if (value !== 1) return;
        seen.push(transaction.revision);
        const inner = transaction.begin();
        m.set(0);
        inner.commit();
        seen.push(transaction.revision);
      },
    });
    const heardM = heardOf(m);
    const outer = transaction.begin();
    n.set(1);
    m.set(1);
    outer.commit();
    expect(m.get()).toBe(0);
    expect(seen[0] === seen[1]).toBe(false);
    expect(transaction.revision === seen[1]).toBe(true);
    expect(heardM).toEqual([0]);
  });

  it('adopt는 Signal.make가 만든 신호만 받는다 — 인터페이스의 꼴만 갖춘 값은 타입을 지나고 adopt 줄에서 TypeError다', () => {
    const transaction = Signal.transaction();
    // Stream은 동결돼 있어 그 위에 얹지 못한다 — 프로토타입으로 물려 꼴만 갖춘다.
    const stream: Stream<number, never, never> = Object.create(Stream.of(0));
    const shaped: Signal<number> = Object.assign(stream, {
      get: () => 0,
      set: (_value: number) => {},
      asStream: () => Stream.of(0),
    });
    expect(() => transaction.adopt(shaped)).toThrow(TypeError);
    expect(() => transaction.adopt(shaped)).toThrow(
      'not a Signal made by Signal.make'
    );
    const view = Signal.make(0).asStream();
    expect(() => transaction.adopt(view as never)).toThrow(TypeError);
    expect(() => transaction.adopt(null as never)).toThrow(TypeError);
  });

  it('한 신호는 닫히지 않은 트랜잭션 하나에만 든다', () => {
    const first = Signal.transaction();
    const second = Signal.transaction();
    const a = first.adopt(Signal.make(0));
    expect(first.adopt(a)).toBe(a);
    expect(() => second.adopt(a)).toThrow('already in another transaction');
    first.dispose();
    expect(second.adopt(a)).toBe(a);
  });

  it('dispose는 열린 자리를 되감고, 들었던 신호를 트랜잭션 밖의 신호로 돌려놓는다', () => {
    let commits = 0;
    const transaction = Signal.transaction({ onCommit: () => void commits++ });
    const a = transaction.adopt(Signal.make(0));
    const heard = heardOf(a);
    transaction.begin();
    a.set(1);
    transaction.dispose();
    expect(a.get()).toBe(0);
    a.set(2);
    expect(heard).toEqual([0, 2]);
    expect(commits).toBe(0);
    expect(() => transaction.begin()).toThrow('the transaction is closed');
  });

  it('닫힌 트랜잭션은 begin과 adopt가 던지고, 들었던 신호는 다른 트랜잭션이 받는다', () => {
    const transaction = Signal.transaction();
    const a = transaction.adopt(Signal.make(0));
    transaction.dispose();
    expect(thrown(() => transaction.begin())).toBe('Signal.transaction.begin');
    expect(thrown(() => transaction.adopt(Signal.make(0)))).toBe(
      'Signal.transaction.adopt'
    );
    expect(thrown(() => Signal.transaction().adopt(a))).toBe('');
  });

  it('통지 전에 쓴 자리를 그 신호의 구독자가 확정하면 통지 재진입으로 throw이고 나머지 신호는 통지된다', () => {
    const transaction = Signal.transaction();
    const a = transaction.adopt(Signal.make(0));
    const b = transaction.adopt(Signal.make(0));
    const heardB = heardOf(b);
    const handle = transaction.begin();
    a.set(1);
    b.set(1);
    const messages: string[] = [];
    a.subscribe({
      next: () => {
        messages.push(thrown(() => handle.commit()));
      },
    });
    expect(messages).toEqual(['Signal notification was re-entered', '']);
    expect(heardB).toEqual([0, 1]);
  });

  it('통지 재진입으로 던진 확정의 값은 지금 도는 통지가 끝난 뒤에 나간다 — 구독자가 get()과 갈린 채 남지 않는다', () => {
    const transaction = Signal.transaction();
    const a = transaction.adopt(Signal.make(0));
    const heard = heardOf(a);
    const handle = transaction.begin();
    a.set(1);
    const late: number[] = [];
    a.subscribe({
      next: value => {
        late.push(value);
        thrown(() => handle.commit());
      },
    });
    expect(a.get()).toBe(1);
    expect(heard).toEqual([0, 1]);
    expect(late).toEqual([0, 1]);
  });

  it('구독자가 던져도 commit은 던지지 않는다 — 그 구독자만 끝나고 다른 구독자는 듣는다', async () => {
    const captured = captureUnhandled();
    try {
      const transaction = Signal.transaction();
      const a = transaction.adopt(Signal.make(0));
      a.subscribe({
        next: value => {
          if (value === 1) throw new Error('subscriber boom');
        },
      });
      const heard = heardOf(a);
      const handle = transaction.begin();
      a.set(1);
      expect(thrown(() => handle.commit())).toBe('');
      await captured.flush();
      expect(heard).toEqual([0, 1]);
      expect(messagesOf(captured.errors)).toEqual(['subscriber boom']);
    } finally {
      captured.restore();
    }
  });
});

describe('Signal.transaction — 한 확정에서 난 오류의 행방', () => {
  it('onCommit만 던지면 값과 통지가 끝난 뒤에 그 set과 commit이 던진다', async () => {
    const captured = captureUnhandled();
    try {
      const transaction = Signal.transaction({
        onCommit: () => {
          throw new Error('hook boom');
        },
      });
      const a = transaction.adopt(Signal.make(0));
      const heard = heardOf(a);
      expect(thrown(() => a.set(1))).toBe('hook boom');
      expect(a.get()).toBe(1);
      expect(heard).toEqual([0, 1]);
      const handle = transaction.begin();
      a.set(2);
      expect(thrown(() => handle.commit())).toBe('hook boom');
      expect(heard).toEqual([0, 1, 2]);
      await captured.flush();
      expect(captured.errors).toEqual([]);
    } finally {
      captured.restore();
    }
  });

  it('한 확정에서 신호 둘의 통지가 던지면 처음 것은 그 commit이 되던지고 둘째는 보고 훅으로 한 건 간다', async () => {
    const captured = captureUnhandled();
    try {
      const transaction = Signal.transaction();
      const a = transaction.adopt(Signal.make(0));
      const b = transaction.adopt(Signal.make(0));
      const heardA = heardOf(a);
      const heardB = heardOf(b);
      const handle = transaction.begin();
      a.set(1);
      b.set(1);
      const messages: string[] = [];
      // a와 b가 모두 첫 배달 중일 때 둘을 쓴 자리를 확정한다 — 두 통지가 저마다 재진입으로 던진다.
      a.subscribe({
        next: value => {
          if (value !== 0) return;
          b.subscribe({
            next: inner => {
              if (inner === 0) {
                messages.push(thrown(() => handle.commit()));
              }
            },
          });
        },
      });
      await captured.flush();
      expect(messages).toEqual(['Signal notification was re-entered']);
      expect(captured.errors.map(headOf)).toEqual([
        'Signal notification was re-entered',
      ]);
      expect(heardA).toEqual([0, 1]);
      expect(heardB).toEqual([0, 1]);
    } finally {
      captured.restore();
    }
  });

  it('통지와 onCommit이 함께 던지면 통지의 오류를 되던지고 onCommit의 오류는 보고 훅으로 간다', async () => {
    const captured = captureUnhandled();
    try {
      const transaction = Signal.transaction({
        onCommit: () => {
          throw new Error('hook boom');
        },
      });
      const a = transaction.adopt(Signal.make(0));
      const heard = heardOf(a);
      const handle = transaction.begin();
      a.set(1);
      // 날것의 sink는 확정의 재진입 오류를 삼키지 않는다 — 그 오류가 첫 배달 밖으로 오른다.
      const sink: Sink<number, never> = signal => {
        if (signal.tag === SinkSignalKind.Push) {
          handle.commit();
        }
      };
      expect(thrown(() => a.run(makeRootEnv(), sink))).toBe(
        'Signal notification was re-entered'
      );
      await captured.flush();
      expect(messagesOf(captured.errors)).toEqual(['hook boom']);
      expect(a.get()).toBe(1);
      expect(heard).toEqual([0, 1]);
    } finally {
      captured.restore();
    }
  });

  it('날것의 sink가 첫 배달에서 던지고 그 배달이 미룬 onCommit도 던지면 배달의 오류가 run 호출부로 가고 onCommit의 오류는 보고 훅으로 간다', async () => {
    const captured = captureUnhandled();
    try {
      const transaction = Signal.transaction({
        onCommit: () => {
          throw new Error('hook boom');
        },
      });
      const a = transaction.adopt(Signal.make(0));
      const b = transaction.adopt(Signal.make(0));
      const heardB = heardOf(b);
      const sink: Sink<number, never> = signal => {
        if (signal.tag !== SinkSignalKind.Push) return;
        b.set(1);
        throw new Error('sink boom');
      };
      expect(thrown(() => a.run(makeRootEnv(), sink))).toBe('sink boom');
      await captured.flush();
      expect(messagesOf(captured.errors)).toEqual(['hook boom']);
      expect(heardB).toEqual([0, 1]);
    } finally {
      captured.restore();
    }
  });

  it('첫 배달이 미룬 onCommit이 던지면 그 구독이 Failure(UnknownError)로 끝난다', async () => {
    const captured = captureUnhandled();
    try {
      let refuse = false;
      const transaction = Signal.transaction({
        onCommit: () => {
          if (refuse) throw new Error('hook boom');
        },
      });
      const a = transaction.adopt(Signal.make(0));
      const b = transaction.adopt(Signal.make(0));
      const ended: string[] = [];
      refuse = true;
      a.subscribe({
        next: () => b.set(1),
        terminate: exit => ended.push(endOf(exit)),
      });
      refuse = false;
      await captured.flush();
      expect(b.get()).toBe(1);
      expect(ended).toEqual(['hook boom']);
      expect(captured.errors).toEqual([]);
    } finally {
      captured.restore();
    }
  });

  it('첫 배달이 미룬 onCommit이 던질 때 하류의 throw가 먼저 올라가는 중이면 onCommit의 오류는 보고 훅으로 간다', async () => {
    const captured = captureUnhandled();
    try {
      const transaction = Signal.transaction({
        onCommit: () => {
          throw new Error('hook boom');
        },
      });
      const a = transaction.adopt(Signal.make(0));
      const b = transaction.adopt(Signal.make(0));
      // 구독자의 throw는 터미널이 보고로 거두므로, 관통하는 throw는 날 sink로 만든다.
      const raw: Sink<number, never> = signal => {
        if (signal.tag !== SinkSignalKind.Push) return;
        b.set(1);
        throw new Error('downstream boom');
      };
      expect(thrown(() => a.run(makeRootEnv(), raw))).toBe('downstream boom');
      await captured.flush();
      expect(b.get()).toBe(1);
      expect(messagesOf(captured.errors)).toEqual(['hook boom']);
    } finally {
      captured.restore();
    }
  });

  it('구독자의 throw는 첫 배달을 관통하지 않는다 — 보고되고, 미룬 onCommit의 throw가 그 구독의 Failure가 된다', async () => {
    const captured = captureUnhandled();
    try {
      let refuse = false;
      const transaction = Signal.transaction({
        onCommit: () => {
          if (refuse) throw new Error('hook boom');
        },
      });
      const a = transaction.adopt(Signal.make(0));
      const b = transaction.adopt(Signal.make(0));
      const ended: string[] = [];
      refuse = true;
      a.subscribe({
        next: () => {
          b.set(1);
          throw new Error('subscriber boom');
        },
        terminate: exit => ended.push(endOf(exit)),
      });
      refuse = false;
      await captured.flush();
      expect(b.get()).toBe(1);
      expect(ended).toEqual(['hook boom']);
      expect(messagesOf(captured.errors)).toEqual(['subscriber boom']);
    } finally {
      captured.restore();
    }
  });
});

describe('Signal.transaction — 트랜잭션 둘', () => {
  it('트랜잭션 둘은 서로의 신호 · 열린 자리 · revision · onCommit에 닿지 않는다', () => {
    const commits = { first: 0, second: 0 };
    const first = Signal.transaction({ onCommit: () => void commits.first++ });
    const second = Signal.transaction({
      onCommit: () => void commits.second++,
    });
    const a = first.adopt(Signal.make(0));
    const b = second.adopt(Signal.make(0));
    const heardA = heardOf(a);
    const heardB = heardOf(b);
    const firstAtOpen = first.revision;
    const secondAtStart = second.revision;

    const handle = first.begin();
    a.set(1);
    expect(second.revision).toBe(secondAtStart);
    b.set(1);
    expect(heardB).toEqual([0, 1]);
    expect(commits).toEqual({ first: 0, second: 1 });
    const secondAfterWrite = second.revision;
    expect(secondAfterWrite === secondAtStart).toBe(false);

    handle.rollback();
    expect([a.get(), b.get()]).toEqual([0, 1]);
    expect(first.revision).toBe(firstAtOpen);
    expect(second.revision).toBe(secondAfterWrite);

    const other = second.begin();
    a.set(2);
    expect(heardA).toEqual([0, 2]);
    other.rollback();
    expect(a.get()).toBe(2);
    expect(commits).toEqual({ first: 1, second: 1 });
  });
});
