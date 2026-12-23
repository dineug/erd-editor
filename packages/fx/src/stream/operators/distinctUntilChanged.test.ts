import { describe, expect, it } from 'vite-plus/test';

import { createContext, Exit, Signal, Stream } from '@/index';
import { push, start, terminate } from '@/stream/sink-signal';
import { SinkSignalKind, TalkbackKind } from '@/stream/types';
import {
  captureUnhandled,
  collect,
  describeExit,
  messagesOf,
} from '@/test-utils';

/** 값을 하나씩 내고 end로 끝나는 상류 — Pull과 Cancel을 센다. */
const counted = <A, E = never>(
  values: readonly A[],
  end: Exit<void, E> = Exit.success
) => {
  const stats = { pulls: 0, cancels: 0 };
  const stream = Stream.make<A, E, never>((_env, sink) => {
    let at = 0;
    let done = false;
    sink(
      start(kind => {
        if (kind === TalkbackKind.Cancel) {
          stats.cancels += 1;
          done = true;
          return;
        }
        stats.pulls += 1;
        if (done) return;
        if (at < values.length) {
          sink(push(values[at++]!));
        } else {
          done = true;
          sink(terminate(end));
        }
      })
    );
  });
  return { stream, stats };
};

/** Signal을 그대로 흘리되 그 구독에 닿는 Cancel을 센다. */
const cancelCounted = (level: Signal<number>) => {
  const stats = { cancels: 0 };
  const stream = Stream.make<number, never, never>((env, sink) =>
    level.run(env, signal => {
      if (signal.tag !== SinkSignalKind.Start) {
        sink(signal);
        return;
      }
      const { talkback } = signal;
      sink(
        start(kind => {
          if (kind === TalkbackKind.Cancel) {
            stats.cancels += 1;
          }
          talkback(kind);
        })
      );
    })
  );
  return { stream, stats };
};

type Equals<X, Y> =
  (<T>() => T extends X ? 1 : 2) extends <T>() => T extends Y ? 1 : 2
    ? true
    : false;

const Config = createContext('distinct-config')<{ id: number }>();

/**
 * 메서드와 pipe 꼴 모두 Stream<A, E, R>을 그대로 돌려주고 equals의 인자는 A다. 이름 distinct는 없다.
 * 실재하지 않는 스트림을 다루니 실행하지 않는다.
 */
function _typeWitnesses(source: Stream<number, 'boom', typeof Config>) {
  const viaMethod = source.distinctUntilChanged((previous, next) => {
    const before: number = previous;
    const after: number = next;
    return before === after;
  });
  const viaPipe = source.pipe(
    Stream.distinctUntilChanged((previous: number, next: number) => {
      return previous === next;
    })
  );
  const bareMethod = source.distinctUntilChanged();
  const barePipe = source.pipe(Stream.distinctUntilChanged());
  const methodKeeps: Equals<
    typeof viaMethod,
    Stream<number, 'boom', typeof Config>
  > = true;
  const pipeKeeps: Equals<
    typeof viaPipe,
    Stream<number, 'boom', typeof Config>
  > = true;
  const bareMethodKeeps: Equals<
    typeof bareMethod,
    Stream<number, 'boom', typeof Config>
  > = true;
  const barePipeKeeps: Equals<
    typeof barePipe,
    Stream<number, 'boom', typeof Config>
  > = true;

  // @ts-expect-error equals의 인자는 A라 string을 받는 함수는 들지 않는다
  source.distinctUntilChanged((previous: string, next: string) => {
    return previous === next;
  });

  // @ts-expect-error 이름 distinct는 Stream의 멤버가 아니다
  source.distinct();

  void methodKeeps;
  void pipeKeeps;
  void bareMethodKeeps;
  void barePipeKeeps;
}
void _typeWitnesses;

describe('distinctUntilChanged operator', () => {
  it('메서드와 pipe 꼴 정적 멤버로 쓴다', () => {
    const viaMethod = collect(Stream.of(1, 1, 2).distinctUntilChanged());
    const viaPipe = collect(
      Stream.of(1, 1, 2).pipe(Stream.distinctUntilChanged())
    );
    expect(viaMethod.values).toEqual([1, 2]);
    expect(viaPipe.values).toEqual([1, 2]);
  });

  it('이름 distinct는 Stream에 없다', () => {
    expect('distinct' in Stream).toBe(false);
    expect('distinct' in Stream.of(1)).toBe(false);
  });

  it('바로 앞에 낸 값과 같은 값을 버린다', () => {
    const { exit, values } = collect(
      Stream.of(1, 1, 2, 2, 2, 3).distinctUntilChanged()
    );
    expect(values).toEqual([1, 2, 3]);
    expect(Exit.isSuccess(exit)).toBe(true);
  });

  it('떨어져 다시 온 같은 값은 낸다 — 1, 1, 2, 2, 1은 1, 2, 1이다', () => {
    const { values } = collect(Stream.of(1, 1, 2, 2, 1).distinctUntilChanged());
    expect(values).toEqual([1, 2, 1]);
  });

  it('처음 값은 undefined여도 equals를 부르지 않고 낸다', () => {
    const calls: Array<[unknown, unknown]> = [];
    const equals = (previous: undefined | number, next: undefined | number) => {
      calls.push([previous, next]);
      return Object.is(previous, next);
    };

    const only = collect(Stream.of(undefined).distinctUntilChanged(equals));
    expect(only.values).toEqual([undefined]);
    expect(calls).toEqual([]);

    const { values } = collect(
      Stream.of<undefined | number>(
        undefined,
        undefined,
        1
      ).distinctUntilChanged(equals)
    );
    expect(values).toEqual([undefined, 1]);
    expect(calls).toEqual([
      [undefined, undefined],
      [undefined, 1],
    ]);
  });

  it('기본 비교는 Object.is다 — NaN은 같고 0과 -0은 다르다', () => {
    const { values } = collect(
      Stream.of(Number.NaN, Number.NaN, 0, -0).distinctUntilChanged()
    );
    expect(values).toHaveLength(3);
    expect(Number.isNaN(values[0])).toBe(true);
    expect(Object.is(values[1], 0)).toBe(true);
    expect(Object.is(values[2], -0)).toBe(true);
  });

  it('equals를 주면 앞의 값과 다음 값을 그 차례로 견준다', () => {
    const seen: string[] = [];
    const { values } = collect(
      Stream.of(
        { id: 1, n: 'a' },
        { id: 1, n: 'b' },
        { id: 2, n: 'c' }
      ).distinctUntilChanged((previous, next) => {
        seen.push(`${previous.n}>${next.n}`);
        return previous.id === next.id;
      })
    );
    expect(values.map(value => value.n)).toEqual(['a', 'c']);
    expect(seen).toEqual(['a>b', 'a>c']);
  });

  it('버린 값의 자리에 다음 값을 당긴다 — 하류의 수요 하나에 낸 값 하나가 온다', () => {
    const { stream, stats } = counted([1, 1, 1, 2, 2, 3]);
    const { values } = collect(stream.distinctUntilChanged().take(2));
    expect(values).toEqual([1, 2]);
    expect(stats.pulls).toBe(4);
    expect(stats.cancels).toBe(1);
  });

  it('견주는 앞의 값은 구독마다 따로 든다 — 다시 구독해도 처음 값을 낸다', () => {
    const stream = Stream.of(1, 2, 1).distinctUntilChanged();
    expect(collect(stream).values).toEqual([1, 2, 1]);
    expect(collect(stream).values).toEqual([1, 2, 1]);
  });

  it('견주는 앞의 값은 구독마다 따로 든다 — 겹쳐 산 두 구독이 서로의 앞 값을 보지 않는다', () => {
    const level = Signal.make(0);
    const chain = level.distinctUntilChanged();
    const first: number[] = [];
    const second: number[] = [];
    const disposeFirst = chain.subscribe({ next: value => first.push(value) });
    level.set(1);
    const disposeSecond = chain.subscribe({
      next: value => second.push(value),
    });
    level.set(2);
    expect(first).toEqual([0, 1, 2]);
    expect(second).toEqual([1, 2]);
    disposeFirst();
    disposeSecond();
  });

  it('상류의 Failure를 그대로 넘긴다', () => {
    const { stream } = counted([1, 1], Exit.fail('boom' as const));
    const { exit, values } = collect(stream.distinctUntilChanged());
    expect(values).toEqual([1]);
    expect(Exit.isFailure(exit) && exit.error).toBe('boom');
  });

  it('equals가 던지면 그 구독이 Failure(UnknownError)로 끝나고 상류에 Cancel이 한 번 간다', () => {
    const { stream, stats } = counted([1, 2, 3]);
    const { exit, values } = collect(
      stream.distinctUntilChanged(() => {
        throw new Error('equals boom');
      })
    );
    expect(values).toEqual([1]);
    expect(
      Exit.isFailure(exit) &&
        Exit.isUnknownError(exit.error) &&
        (exit.error.defect as Error).message
    ).toBe('equals boom');
    expect(stats.cancels).toBe(1);
  });

  it('Signal의 set 프레임에서 equals가 던져도 그 구독만 Failure(UnknownError)로 끝나고 Cancel이 한 번 간다', () => {
    const level = Signal.make(0);
    const { stream, stats } = cancelCounted(level);
    const seen: number[] = [];
    const exits: Array<Exit<void, unknown>> = [];
    stream
      .distinctUntilChanged(() => {
        throw new Error('equals boom');
      })
      .subscribe({
        next: value => seen.push(value),
        terminate: exit => exits.push(exit),
      });

    expect(() => level.set(1)).not.toThrow();
    level.set(2);

    expect(seen).toEqual([0]);
    expect(exits).toHaveLength(1);
    expect(
      Exit.isFailure(exits[0]!) &&
        Exit.isUnknownError(exits[0].error) &&
        (exits[0].error.defect as Error).message
    ).toBe('equals boom');
    expect(stats.cancels).toBe(1);
  });

  it('하류가 끊으면 상류에 Cancel이 한 번 닿고 그 뒤의 값은 오지 않는다', () => {
    const level = Signal.make(0);
    const { stream, stats } = cancelCounted(level);
    const seen: number[] = [];
    const dispose = stream
      .distinctUntilChanged()
      .subscribe({ next: value => seen.push(value) });
    level.set(1);
    dispose();
    level.set(2);
    expect(seen).toEqual([0, 1]);
    expect(stats.cancels).toBe(1);
  });

  it('구독자가 던지면 훅으로 보고하고 그 구독은 다음 값과 종료를 계속 받는다', async () => {
    const captured = captureUnhandled();
    try {
      const { stream, stats } = counted([1, 2]);
      const seen: number[] = [];
      const exits: string[] = [];
      stream.distinctUntilChanged().subscribe({
        next: value => {
          seen.push(value);
          throw new Error(`subscriber boom ${value}`);
        },
        terminate: exit => exits.push(describeExit(exit)),
      });

      const level = Signal.make(0);
      const chain = level.distinctUntilChanged();
      const throwing: number[] = [];
      const healthy: number[] = [];
      const disposeThrowing = chain.subscribe({
        next: value => {
          throwing.push(value);
          if (value === 1) throw new Error('signal subscriber boom');
        },
      });
      const dispose = chain.subscribe({ next: value => healthy.push(value) });
      level.set(1);
      level.set(1); // 던진 값도 앞의 값으로 남아 같은 값은 버린다
      level.set(2);
      disposeThrowing();
      dispose();

      await captured.flush();
      expect(seen).toEqual([1, 2]);
      expect(exits).toEqual(['Success']);
      expect(stats.cancels).toBe(0);
      expect(throwing).toEqual([0, 1, 2]);
      expect(healthy).toEqual([0, 1, 2]);
      expect(messagesOf(captured.errors)).toEqual([
        'subscriber boom 1',
        'subscriber boom 2',
        'signal subscriber boom',
      ]);
    } finally {
      captured.restore();
    }
  });

  it('Signal에서 시작한 사슬은 Signal이 구독에 내는 첫 값을 처음 값으로 내고 고른 결과가 바뀐 때만 낸다', () => {
    const level = Signal.make(0);
    const seen: boolean[] = [];
    const dispose = level
      .map(value => value > 0)
      .distinctUntilChanged()
      .subscribe({ next: value => seen.push(value) });
    level.set(1);
    level.set(2);
    level.set(0);
    level.set(3);
    expect(seen).toEqual([false, true, false, true]);
    dispose();

    level.set(5);
    const late: number[] = [];
    const disposeLate = level
      .distinctUntilChanged()
      .subscribe({ next: value => late.push(value) });
    expect(late).toEqual([5]);
    disposeLate();
  });

  it('트랜잭션에 든 신호에서 시작한 사슬이 트랜잭션이 열린 동안 구독되면 마지막으로 통지된 값을 처음 값으로 낸다', () => {
    const transaction = Signal.transaction();
    const level = transaction.adopt(Signal.make(0));
    const handle = transaction.begin();
    level.set(1);
    const seen: number[] = [];
    const dispose = level
      .distinctUntilChanged()
      .subscribe({ next: value => seen.push(value) });
    expect(seen).toEqual([0]);
    level.set(0);
    handle.commit();
    expect(seen).toEqual([0]);
    const reopened = transaction.begin();
    level.set(2);
    reopened.commit();
    expect(seen).toEqual([0, 2]);
    dispose();
  });
});
