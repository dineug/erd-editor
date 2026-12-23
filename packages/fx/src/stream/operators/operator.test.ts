import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { makeRootEnv } from '@/core/env';
import { Exit, type UnknownError } from '@/core/exit';
import { Stream } from '@/stream';
import { operator } from '@/stream/operator';
import { noopTalkback, push, start } from '@/stream/sink-signal';
import type { Callbag } from '@/stream/source/callbag';
import { Subject } from '@/stream/subject';
import {
  SinkSignalKind,
  type Source,
  type Talkback,
  TalkbackKind,
} from '@/stream/types';
import {
  burstThen,
  cancelThrowingMember,
  captureUnhandled,
  collect,
  describeExit,
  drive,
  messagesOf,
  naturals,
} from '@/test-utils';

/**
 * raw sink로 붙여 값·종료·talkback을 잡는 프로브. 자동 Pull이 없어야 지연-drain 창처럼
 * 증분 수요로만 열리는 상태를 관측할 수 있다(터미널을 끼우면 창이 열리기 전에 정산된다).
 */
const probe = <A, E>(stream: Stream<A, E, never>) => {
  const values: A[] = [];
  const exits: Array<Exit<void, E | UnknownError>> = [];
  let talkback: Talkback = noopTalkback;
  stream.run(makeRootEnv(), signal => {
    if (signal.tag === SinkSignalKind.Start) {
      talkback = signal.talkback;
    } else if (signal.tag === SinkSignalKind.Push) {
      values.push(signal.value);
    } else {
      exits.push(signal.exit);
    }
  });
  return {
    values,
    exits,
    pull: () => talkback(TalkbackKind.Pull),
    cancel: () => talkback(TalkbackKind.Cancel),
  };
};

describe('상태 operator', () => {
  it('map은 값을 변환한다', () => {
    const { values } = collect(Stream.of(1, 2, 3).map((x: number) => x * 2));
    expect(values).toEqual([2, 4, 6]);
  });

  it('filter는 통과한 값만 내보내고 나머지는 pull-more', () => {
    const { values } = collect(
      Stream.of(1, 2, 3, 4, 5, 6).filter((x: number) => x % 2 === 0)
    );
    expect(values).toEqual([2, 4, 6]);
  });

  it('filter refinement는 타입을 좁힌다', () => {
    const mixed = Stream.of<number | string>(1, 'a', 2, 'b', 3);
    const { values } = collect(
      mixed.filter((x: number | string): x is number => typeof x === 'number')
    );
    const sum = values.reduce((a, b) => a + b, 0); // values: number[]
    expect(sum).toBe(6);
  });

  it('take(n)은 n개만 내보내고 완료하며 무한 소스를 취소한다', () => {
    const onCancel = vi.fn();
    const { exit, values } = collect(naturals(onCancel).take(3));
    expect(values).toEqual([0, 1, 2]);
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('take(0)은 상류를 열지 않고 즉시 완료한다', () => {
    const onCancel = vi.fn();
    const { exit, values } = collect(naturals(onCancel).take(0));
    expect(values).toEqual([]);
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(onCancel).not.toHaveBeenCalled(); // 열었다면 끊었을 것이다
  });

  it('scan은 각 입력마다 누적값을 emit한다(seed 미emit)', () => {
    const { values } = collect(
      Stream.of(1, 2, 3, 4).scan((acc: number, x: number) => acc + x, 0)
    );
    expect(values).toEqual([1, 3, 6, 10]);
  });

  it('Cold 규칙 1: 같은 스트림을 재구독해도 상태(scan 누적·take 카운터)가 공유되지 않는다', () => {
    const scanStream = Stream.of(1, 2, 3).scan(
      (acc: number, x: number) => acc + x,
      0
    );
    const first = collect(scanStream);
    const second = collect(scanStream);
    expect(first.values).toEqual([1, 3, 6]);
    expect(second.values).toEqual([1, 3, 6]); // 4,6,9 가 아님

    const takeStream = naturals().take(2);
    expect(collect(takeStream).values).toEqual([0, 1]);
    expect(collect(takeStream).values).toEqual([0, 1]); // 카운터 리셋
  });

  it('operator 체인 합성', () => {
    const { values } = collect(
      Stream.of(1, 2, 3, 4, 5, 6)
        .map((x: number) => x + 1)
        .filter((x: number) => x % 2 === 0)
        .take(2)
    );
    expect(values).toEqual([2, 4]);
  });
});

describe('ctx.observe 보조 구독', () => {
  /** 주류 — 한 번 Pull하면 값 1 + Success를 동기로 방출한다(demand 초과 버퍼를 만든다). */
  const burst = burstThen([1], Exit.success);

  it('lockstep 지연-drain 창의 보조 Failure는 남은 값 뒤에 실린다', () => {
    // 값당 2개 push → Success 완료 시 잔여 버퍼가 남아 지연-drain 창(inputDone && !settled)이 열린다.
    const notif = Subject.make<void, string>();
    const src = burst.pipe(
      operator<number, number, string>(ctx => {
        ctx.observe(notif.asStream(), {}); // 기본 종료 — Failure만 ctx.terminate 전파
        ctx.subscribe({
          mode: 'lockstep',
          next: v => {
            ctx.push(v);
            ctx.push(v * 10);
          },
        });
      })
    );

    // 수동 하류 — 증분 Pull로 지연-drain 창을 연다(auto-pull이면 창이 열리기 전에 정산됨).
    const down = probe(src);

    down.pull(); // 1 배달, 10은 버퍼에 남고 inputDone=true·settled=false
    expect(down.values).toEqual([1]);
    expect(down.exits).toEqual([]); // 창이 열렸다

    notif.terminate(Exit.fail('boom')); // 살아있는 보조 Failure — 삼키면 안 된다
    expect(down.exits).toEqual([]); // 남은 값이 먼저다 — 창은 닫히지 않는다
    down.pull();
    expect(down.values).toEqual([1, 10]);
    expect(down.exits.map(describeExit)).toEqual(['Failure:boom']);
  });

  it('lockstep 지연-drain 창의 보조 Success/Interrupt는 기존 pendingExit를 덮지 않는다', () => {
    const notif = Subject.make<void>();
    const src = burst.pipe(
      operator<number, number>(ctx => {
        ctx.observe(notif.asStream(), {}); // Success/Interrupt는 기본 무시
        ctx.subscribe({
          mode: 'lockstep',
          next: v => {
            ctx.push(v);
            ctx.push(v * 10);
          },
        });
      })
    );
    const down = probe(src);
    down.pull();
    expect(down.exits).toEqual([]);
    notif.terminate(Exit.success); // 기본 무시 — 창을 단락하지 않는다
    expect(down.exits).toEqual([]);
    down.pull(); // 잔여 drain → 원래 Success로 정산
    expect(down.values).toEqual([1, 10]);
    expect(down.exits).toHaveLength(1);
    expect(Exit.isSuccess(down.exits[0])).toBe(true);
  });

  it('보조 next의 throw는 실패 종료로 흡수된다 — notifier 프레임으로 안 샌다', () => {
    const notif = Subject.make<number>();
    const cleanups: string[] = [];
    const src = naturals().pipe(
      operator<number, number>(ctx => {
        ctx.observe(notif.asStream(), {
          next: () => {
            throw new Error('보조 boom');
          },
        });
        ctx.subscribe({ mode: 'passthrough', next: v => ctx.push(v) });
        return () => cleanups.push('cleanup');
      })
    );
    const down = probe(src);
    down.pull();
    expect(down.values).toEqual([0]);

    // 무가드면 여기서 throw가 생산자에게 역류하고 아래 셋이 통째로 안 선다.
    expect(() => notif.push(1)).not.toThrow();
    expect(cleanups).toEqual(['cleanup']);
    expect(down.exits).toHaveLength(1);
    const [exit] = down.exits;
    expect(describeExit(exit)).toBe('Failure:UE(보조 boom)');
  });

  it('보조 terminate 훅의 throw도 같은 답을 낸다', () => {
    const notif = Subject.make<number>();
    const cleanups: string[] = [];
    const src = naturals().pipe(
      operator<number, number>(ctx => {
        ctx.observe(notif.asStream(), {
          terminate: () => {
            throw new Error('보조 종료 boom');
          },
        });
        ctx.subscribe({ mode: 'passthrough', next: v => ctx.push(v) });
        return () => cleanups.push('cleanup');
      })
    );
    const down = probe(src);
    down.pull();

    expect(() => notif.terminate(Exit.success)).not.toThrow();
    expect(cleanups).toEqual(['cleanup']);
    expect(down.exits).toHaveLength(1);
    expect(Exit.isFailure(down.exits[0])).toBe(true);
  });
});

describe('보조 취소 정리 경계(Cancel throw)', () => {
  /** 주류는 아무 것도 안 내는 소스 — 관측 대상은 정리 시퀀스뿐이다. Cancel만 기록한다. */
  const idle = (onCancel?: () => void) =>
    Stream.make<number, never, never>((_env, sink) => {
      sink(
        start((signal: TalkbackKind) => {
          if (signal !== TalkbackKind.Cancel) return;
          onCancel?.();
        })
      );
    });

  it('보조 하나의 Cancel이 던져도 형제 전원이 취소되고 전원 해제된다', async () => {
    const seen = { cancelled: [] as number[], released: [] as number[] };
    const src = idle().pipe(
      operator<number, number>(ctx => {
        ctx.observe(cancelThrowingMember(1, seen, 1), {});
        ctx.observe(cancelThrowingMember(2, seen, 1), {});
        ctx.observe(cancelThrowingMember(3, seen, 1), {});
        ctx.subscribe({ mode: 'lockstep', next: v => ctx.push(v) });
      })
    );

    // root scope를 아무도 안 닫는다 — 해제의 출처가 보조 정리뿐이다.
    const down = probe(src);
    const captured = captureUnhandled();
    try {
      // 하류 Cancel 분기는 뒤에 보낼 신호가 없다 — 정리 throw는 호출부로 안 가고 보고된다.
      expect(() => down.cancel()).not.toThrow();
      expect(seen.cancelled).toEqual([1, 2, 3]); // 던진 형제 뒤도 전원 취소
      expect(seen.released).toEqual([1, 2, 3]); // 무가드 루프면 [1]에서 끊긴다
      await captured.flush();
      expect(messagesOf(captured.errors)).toEqual(['cancel boom']);
    } finally {
      captured.restore();
    }
  });

  it('보조 취소가 던져도 상류 취소·보조 해제·cleanup 셋이 전부 돈다', async () => {
    const seen = { cancelled: [] as number[], released: [] as number[] };
    const upstreamCancelled = vi.fn();
    const cleaned: string[] = [];
    const src = idle(upstreamCancelled).pipe(
      operator<number, number>(ctx => {
        ctx.observe(cancelThrowingMember(1, seen, 1), {});
        ctx.subscribe({ mode: 'lockstep', next: v => ctx.push(v) });
        return () => cleaned.push('cleanup');
      })
    );

    const down = probe(src);
    const captured = captureUnhandled();
    try {
      expect(() => down.cancel()).not.toThrow();
      expect(upstreamCancelled).toHaveBeenCalledTimes(1); // 던지는 보조보다 앞이라 무관
      expect(seen.released).toEqual([1]);
      expect(cleaned).toEqual(['cleanup']); // 나열이면 보조 throw에 여기가 통째로 스킵된다
      await captured.flush();
      expect(messagesOf(captured.errors)).toEqual(['cancel boom']);
    } finally {
      captured.restore();
    }
  });

  it('상류 Cancel이 던져도 보조 해제·cleanup이 이어받는다', async () => {
    const seen = { cancelled: [] as number[], released: [] as number[] };
    const cleaned: string[] = [];
    const src = idle(() => {
      throw new Error('upstream boom');
    }).pipe(
      operator<number, number>(ctx => {
        ctx.observe(cancelThrowingMember(1, seen, 0), {}); // 보조는 안 던진다
        ctx.subscribe({ mode: 'lockstep', next: v => ctx.push(v) });
        return () => cleaned.push('cleanup');
      })
    );

    const down = probe(src);
    const captured = captureUnhandled();
    try {
      expect(() => down.cancel()).not.toThrow();
      expect(seen.cancelled).toEqual([1]); // 첫 단계가 던져도 둘째가 돈다
      expect(seen.released).toEqual([1]);
      expect(cleaned).toEqual(['cleanup']);
      await captured.flush();
      expect(messagesOf(captured.errors)).toEqual(['upstream boom']);
    } finally {
      captured.restore();
    }
  });

  /** Cancel마다 자기 이름으로 던지는 보조. */
  const throwingSecondary = (name: string) =>
    Stream.make<number, never, never>((_env, sink) => {
      sink(
        start((signal: TalkbackKind) => {
          if (signal === TalkbackKind.Cancel) throw new Error(name);
        })
      );
    });

  const twoThrowingSecondaries = (cleaned: string[]) =>
    operator<number, number>(ctx => {
      ctx.observe(throwingSecondary('first'), {});
      ctx.observe(throwingSecondary('second'), {});
      ctx.subscribe({ mode: 'lockstep', next: v => ctx.push(v) });
      return () => cleaned.push('cleanup');
    });

  it('settle에서 보조 둘이 던지면 첫째는 배달·cleanup 뒤 되던지고 둘째는 보고한다', async () => {
    const cleaned: string[] = [];
    const exits: Array<Exit<void, unknown>> = [];
    const src = Stream.fail('boom').pipe(twoThrowingSecondaries(cleaned));

    const captured = captureUnhandled();
    try {
      expect(() =>
        src.run(makeRootEnv(), signal => {
          if (signal.tag === SinkSignalKind.Terminate) {
            exits.push(signal.exit);
          }
        })
      ).toThrow('first');
      expect(exits).toHaveLength(1);
      const [exit] = exits;
      expect(exit && Exit.isFailure(exit) && exit.error).toBe('boom');
      expect(cleaned).toEqual(['cleanup']);
      // 둘째 throw는 받을 호출부가 첫째에 이미 쓰였다 — 버리면 흔적이 없다.
      await captured.flush();
      expect(messagesOf(captured.errors)).toEqual(['second']);
    } finally {
      captured.restore();
    }
  });

  it('settle에서 보조 Cancel과 종료 배달이 함께 던지면 배달 쪽을 되던지고 보조 쪽은 보고한다', async () => {
    const seen = { cancelled: [] as number[], released: [] as number[] };
    const cleaned: string[] = [];
    const src = Stream.fail('boom').pipe(
      operator<number, number>(ctx => {
        ctx.observe(cancelThrowingMember(1, seen, 1), {});
        ctx.subscribe({ mode: 'lockstep', next: v => ctx.push(v) });
        return () => cleaned.push('cleanup');
      })
    );

    const captured = captureUnhandled();
    try {
      expect(() =>
        src.run(makeRootEnv(), signal => {
          if (signal.tag === SinkSignalKind.Terminate) {
            throw new Error('terminate boom');
          }
        })
      ).toThrow('terminate boom');
      expect(seen.released).toEqual([1]);
      expect(cleaned).toEqual(['cleanup']); // 배달이 던져도 cleanup은 돈다
      await captured.flush();
      expect(messagesOf(captured.errors)).toEqual(['cancel boom']);
    } finally {
      captured.restore();
    }
  });

  it('하류 Cancel에서 보조 둘이 던지면 둘 다 보고한다', async () => {
    const cleaned: string[] = [];
    const down = probe(idle().pipe(twoThrowingSecondaries(cleaned)));

    const captured = captureUnhandled();
    try {
      expect(() => down.cancel()).not.toThrow();
      expect(cleaned).toEqual(['cleanup']);
      await captured.flush();
      expect(messagesOf(captured.errors).sort()).toEqual(['first', 'second']);
    } finally {
      captured.restore();
    }
  });

  it('주류 종료로 도는 settle에서 보조 Cancel이 던져도 종료가 원인 그대로 배달되고 cleanup이 돈다', () => {
    const seen = { cancelled: [] as number[], released: [] as number[] };
    const cleaned: string[] = [];
    const exits: Array<Exit<void, string | UnknownError>> = [];
    const src = Stream.fail('boom').pipe(
      operator<number, number>(ctx => {
        ctx.observe(cancelThrowingMember(1, seen, 1), {});
        ctx.subscribe({ mode: 'lockstep', next: v => ctx.push(v) });
        return () => cleaned.push('cleanup');
      })
    );

    // settle은 뒤에 보낼 신호가 남은 자리다 — 배달은 finally가 지고 정리 throw는 전파한다.
    // 하류 Cancel 축의 not.toThrow()와 정반대인 것이 이 계열의 갈림이다.
    expect(() =>
      src.run(makeRootEnv(), signal => {
        if (signal.tag === SinkSignalKind.Terminate) {
          exits.push(signal.exit);
        }
      })
    ).toThrow('cancel boom');

    expect(seen.cancelled).toEqual([1]);
    expect(seen.released).toEqual([1]);
    expect(exits).toHaveLength(1); // 나열이면 배달이 통째로 스킵된다
    const [exit] = exits;
    expect(exit && Exit.isFailure(exit) && exit.error).toBe('boom'); // 원인 무변
    expect(cleaned).toEqual(['cleanup']);
  });

  it('실터미널에서도 보조 Cancel throw가 종료 원인을 갈아치우지 않는다', async () => {
    const seen = { cancelled: [] as number[], released: [] as number[] };
    const exits: Array<Exit<void, unknown>> = [];
    const src = Stream.fail('boom').pipe(
      operator<number, number>(ctx => {
        ctx.observe(cancelThrowingMember(1, seen, 1), {});
        ctx.subscribe({ mode: 'lockstep', next: v => ctx.push(v) });
      })
    );

    const captured = captureUnhandled();
    try {
      // 터미널은 관통 throw를 주워 자기 정책(UnknownError)으로 종료한다 — 그래서 횟수만 세면
      // 나열 변이도 1회로 초록이다. 원인까지 단정해야 변이를 문다.
      src.subscribe({ terminate: exit => exits.push(exit) });

      expect(exits).toHaveLength(1);
      const [exit] = exits;
      expect(exit && Exit.isFailure(exit) && exit.error).toBe('boom');
      expect(seen.released).toEqual([1]);
      // 종료 배달 뒤 되던진 보조 Cancel throw는 이미 정산한 터미널에 도착한다 — 받을 곳이 없어 보고된다.
      await captured.flush();
      expect(messagesOf(captured.errors)).toEqual(['cancel boom']);
    } finally {
      captured.restore();
    }
  });

  it('저자 콜백 throw의 상류 Cancel이 던져도 종료 배달·보조 해제·cleanup이 돈다', () => {
    const seen = { cancelled: [] as number[], released: [] as number[] };
    const cleaned: string[] = [];
    const exits: Array<Exit<void, unknown>> = [];
    // 상류는 Pull마다 값을 내고 Cancel에서 던진다 — failFromCallback의 취소가 그 자리를 지난다.
    const src = naturals(() => {
      throw new Error('upstream boom');
    }).pipe(
      operator<number, number>(ctx => {
        ctx.observe(cancelThrowingMember(1, seen, 0), {}); // 보조는 안 던진다
        ctx.subscribe({
          mode: 'lockstep',
          next: () => {
            throw new Error('next boom');
          },
        });
        return () => cleaned.push('cleanup');
      })
    );

    // root scope를 아무도 안 닫는다 — 배달·해제·cleanup의 출처가 settle뿐이다.
    let up: Talkback | undefined;
    src.run(makeRootEnv(), signal => {
      if (signal.tag === SinkSignalKind.Start) {
        up = signal.talkback;
        return;
      }
      if (signal.tag === SinkSignalKind.Terminate) {
        exits.push(signal.exit);
      }
    });

    // 뒤에 보낼 신호가 남은 자리다 — 배달은 finally가 지고 정리 throw는 전파한다.
    expect(() => up!(TalkbackKind.Pull)).toThrow('upstream boom');
    expect(exits).toHaveLength(1); // 나열이면 배달이 통째로 스킵된다
    const [exit] = exits;
    const error = Exit.isFailure(exit) ? exit.error : undefined;
    expect(Exit.isUnknownError(error) && (error.defect as Error).message).toBe(
      'next boom'
    ); // 정리 throw가 원인을 갈아치우지 않는다
    expect(seen.released).toEqual([1]);
    expect(cleaned).toEqual(['cleanup']);
  });

  it('보조 Failure 종료의 상류 취소가 던져도 정산이 이어받는다', async () => {
    const cleaned: string[] = [];
    const notif = Subject.make<void, string>();
    const src = idle(() => {
      throw new Error('upstream boom');
    }).pipe(
      operator<number, number, string>(ctx => {
        ctx.observe(notif.asStream(), {}); // 기본 종료 — Failure만 ctx.terminate 전파
        ctx.subscribe({ mode: 'lockstep', next: v => ctx.push(v) });
        return () => cleaned.push('cleanup');
      })
    );

    const down = probe(src);
    const captured = captureUnhandled();
    try {
      // ctx.terminate → 상류 취소가 던진다. 연산자는 정산을 마친 뒤 되던지고, 그 throw를 받는
      // Subject 종료 라운드는 생산자에게 돌려주지 않고 보고한다.
      expect(() => notif.terminate(Exit.fail('boom'))).not.toThrow();
      expect(down.exits).toHaveLength(1); // 나열이면 종료가 아예 안 나간다
      const [exit] = down.exits;
      expect(exit && Exit.isFailure(exit) && exit.error).toBe('boom'); // 원인 무변
      expect(cleaned).toEqual(['cleanup']);
      await captured.flush();
      expect(messagesOf(captured.errors)).toEqual(['upstream boom']);
    } finally {
      captured.restore();
    }
  });

  it('저자 콜백의 ctx.terminate가 만난 상류 Cancel throw는 Success 정산을 마친 뒤 Pull 호출부로 되던진다', async () => {
    const cleaned: string[] = [];
    const src = naturals(() => {
      throw new Error('upstream boom');
    }).pipe(
      operator<number, number>(ctx => {
        ctx.subscribe({ mode: 'lockstep', next: () => ctx.terminate() });
        return () => cleaned.push('cleanup');
      })
    );

    const down = probe(src);
    const captured = captureUnhandled();
    try {
      // 위의 Subject 종료 라운드와 달리 이 throw에는 받을 호출부(Pull)가 있다 — 보고로 돌리지 않는다.
      expect(() => down.pull()).toThrow('upstream boom');
      expect(down.exits).toHaveLength(1);
      const [exit] = down.exits;
      expect(exit && Exit.isSuccess(exit)).toBe(true);
      expect(cleaned).toEqual(['cleanup']);
      await captured.flush();
      expect(captured.errors).toEqual([]);
    } finally {
      captured.restore();
    }
  });
});

/** toCallbag 소비자 — throwOn 갈래에서 한 번 던진다. */
const callbagConsumer = <A>(
  stream: Stream<A, unknown, never>,
  throwOn: 'data' | 'end'
) => {
  const seen: A[] = [];
  const ends: string[] = [];
  let talkback: (t: number) => void = () => {};
  const subscribe = () =>
    stream.toCallbag()(0, ((type: number, data?: unknown) => {
      if (type === 0) {
        talkback = data as (t: number) => void;
        return;
      }
      if (type === 1) {
        seen.push(data as A);
        if (throwOn === 'data') throw new Error('consumer boom');
        return;
      }
      ends.push(data === undefined ? 'end' : 'end(error)');
      if (throwOn === 'end') throw new Error('end boom');
    }) as unknown as Callbag<A, unknown>);
  return { seen, ends, subscribe, pull: () => talkback(1) };
};

const thrownBy = (act: () => void): string | null => {
  try {
    act();
    return null;
  } catch (error) {
    return (error as Error).message;
  }
};

let captured: ReturnType<typeof captureUnhandled> | undefined;
afterEach(() => {
  captured?.restore();
  captured = undefined;
  vi.useRealTimers();
});

describe('빌트인 연산자 — 하류 소비자 throw는 연산자를 지나 호출부로 간다', () => {
  const builtins: Array<
    [string, (s: Stream<number, never, never>) => Stream<unknown, never, never>]
  > = [
    ['map', s => s.map(x => x)],
    ['scan', s => s.scan((_, x) => x, 0)],
    ['tap', s => s.tap(() => {})],
    ['takeWhile', s => s.takeWhile(() => true)],
    ['filter', s => s.filter(() => true)],
    ['distinctUntilChanged', s => s.distinctUntilChanged()],
    ['skip', s => s.skip(0)],
    ['take', s => s.take(5)],
    ['slice', s => s.slice(0, 5)],
    ['chunk', s => s.chunk(1)],
    ['flat', s => s.map(x => [x]).flat()],
  ];

  it.each(builtins)(
    '%s — toCallbag data throw가 pull 호출부에 닿는다',
    (_name, apply) => {
      const consumer = callbagConsumer(apply(Stream.of(1, 2, 3)), 'data');
      consumer.subscribe();
      expect(thrownBy(consumer.pull)).toBe('consumer boom');
      expect(consumer.seen).toHaveLength(1);
      expect(consumer.ends).toEqual([]);
    }
  );

  const enders: Array<[string, () => Stream<unknown, unknown, never>]> = [
    ['map 실패 경로', () => Stream.fail('boom').map(x => x)],
    ['chunk 실패 경로', () => Stream.fail('boom').chunk(2)],
    ['take 성공 경로', () => Stream.of(1).take(1)],
    ['chunk 성공 경로', () => Stream.of(1, 2).chunk(5)],
  ];

  it.each(enders)(
    '%s — toCallbag end throw가 호출부에 닿는다',
    (_name, make) => {
      const consumer = callbagConsumer(make(), 'end');
      const thrown = thrownBy(() => {
        consumer.subscribe();
        for (let i = 0; i < 3; i += 1) consumer.pull();
      });
      expect(thrown).toBe('end boom');
      expect(consumer.ends).toHaveLength(1);
    }
  );
});

describe('빌트인 연산자 — 저자 함수 throw', () => {
  const boom = () => {
    throw new Error('f');
  };
  const authored: Array<
    [string, (s: Stream<number, never, never>) => Stream<unknown, never, never>]
  > = [
    ['map', s => s.map(boom)],
    ['filter', s => s.filter(boom)],
    ['scan', s => s.scan(boom, 0)],
    ['tap', s => s.tap(boom)],
    ['takeWhile', s => s.takeWhile(boom)],
    [
      'flat',
      s => s.map((): Iterable<number> => ({ [Symbol.iterator]: boom })).flat(),
    ],
  ];

  it.each(authored)(
    '%s — Failure(UnknownError)로 끝나고 같은 프레임에서 상류를 해제한다',
    (_name, apply) => {
      let released = 0;
      const source = Stream.fromIterable(
        (function* () {
          try {
            yield 1;
            yield 2;
          } finally {
            released += 1;
          }
        })()
      );
      const { values, exit } = collect(apply(source));
      expect(values).toEqual([]);
      expect(describeExit(exit)).toBe('Failure:UE(f)');
      expect(released).toBe(1);
    }
  );

  it.each(authored)('%s — 하류 catchAll이 잡는다', (_name, apply) => {
    const { values, exit } = collect(
      apply(Stream.of(1)).catchAll(() => Stream.of('caught'))
    );
    expect(values).toEqual(['caught']);
    expect(Exit.isSuccess(exit)).toBe(true);
  });
});

describe('share 위 연산자 — 형제 소비자의 throw는 무고한 구독자를 죽이지 않는다', () => {
  const above: Array<
    [string, (s: Stream<number, never, never>) => Stream<number, never, never>]
  > = [
    ['map', s => s.map(x => x)],
    ['tap', s => s.tap(() => {})],
    ['filter', s => s.filter(() => true)],
    ['take', s => s.take(100)],
  ];

  it.each(above)(
    '%s — B가 끝까지 받고 A의 throw는 보고 1건이다',
    async (_name, apply) => {
      vi.useFakeTimers();
      captured = captureUnhandled();
      const shared = apply(Stream.interval(5)).share();
      const bValues: number[] = [];
      const bExits: string[] = [];
      const dispose = shared.subscribe({
        next: v => bValues.push(v),
        terminate: e => bExits.push(describeExit(e)),
      });
      shared.toCallbag()(0, ((type: number, data?: unknown) => {
        if (type === 0) {
          (data as (t: number) => void)(1);
          return;
        }
        if (type === 1) throw new Error('A consumer boom');
      }) as unknown as Callbag<number, unknown>);

      vi.advanceTimersByTime(30);
      dispose();
      vi.useRealTimers();
      await captured.flush();

      expect(bValues).toEqual([0, 1, 2, 3, 4, 5]);
      expect(bExits).toEqual([]);
      expect(messagesOf(captured.errors)).toEqual(['A consumer boom']);
    }
  );
});

describe('보조 축 — 오류 경로', () => {
  it('보조 next 안 ctx.push의 하류 throw는 연산자 Failure가 되지 않고 이음매가 보고한다', async () => {
    vi.useFakeTimers();
    captured = captureUnhandled();
    const consumer = callbagConsumer(
      Stream.interval(2).buffer(Stream.interval(5)),
      'data'
    );
    consumer.subscribe();
    consumer.pull();
    vi.advanceTimersByTime(20);
    vi.useRealTimers();
    await captured.flush();

    expect(consumer.seen).toHaveLength(1);
    expect(consumer.ends).toEqual([]);
    expect(messagesOf(captured.errors)).toEqual(['consumer boom']);
  });

  const idle = () =>
    Stream.make<number, never, never>((_env, sink) => sink(start(() => {})));
  const routes: Array<
    [
      string,
      (n: Subject<number, string>) => Stream<unknown, unknown, never>,
      (n: Subject<number, string>) => void,
    ]
  > = [
    [
      'takeUntil 기본 종료 갈래',
      n => idle().takeUntil(n.asStream()),
      n => n.terminate(Exit.fail('nf')),
    ],
    [
      'buffer 사용자 종료 갈래',
      n => idle().buffer(n.asStream()),
      n => n.terminate(Exit.fail('nf')),
    ],
    [
      'takeUntil next 갈래',
      n => idle().takeUntil(n.asStream()),
      n => n.push(1),
    ],
  ];

  it.each(routes)(
    '%s — 소비자 end throw의 행방이 같다',
    async (_name, make, fire) => {
      captured = captureUnhandled();
      const notifier = Subject.make<number, string>();
      const consumer = callbagConsumer(make(notifier), 'end');
      consumer.subscribe();
      expect(thrownBy(() => fire(notifier))).toBeNull();
      await captured.flush();
      expect(consumer.ends).toHaveLength(1);
      expect(messagesOf(captured.errors)).toEqual(['end boom']);
    }
  );

  /** setup에서 보조를 다는 가장 작은 연산자 — 보조의 run과 재-Pull이 이 구독의 run 프레임에서 돈다. */
  const observing = (notifier: Stream<number, never, never>) => {
    const silent: Source<number, never, never> = (env, sink) =>
      idle().run(env, sink);
    return Stream.make(
      operator<number, number>(ctx => {
        ctx.observe(notifier, { next: () => {} });
        ctx.subscribe({ mode: 'passthrough', next: value => ctx.push(value) });
      })(silent)
    );
  };

  it('보조 재-Pull 관통 throw는 연산자 Failure로 접히지 않고 그 Pull의 호출부로 간다', () => {
    let pulls = 0;
    const notifier = Stream.make<number, never, never>((_env, sink) => {
      sink(
        start(signal => {
          if (signal !== TalkbackKind.Pull) return;
          pulls += 1;
          if (pulls === 2) throw new Error('re-pull boom');
          sink(push(pulls));
        })
      );
    });
    const d = drive<number, never>();
    const thrown = thrownBy(() => {
      observing(notifier).run(makeRootEnv(), d.sink);
      d.pull();
    });
    expect(pulls).toBe(2);
    expect(thrown).toBe('re-pull boom');
    expect(d.exits).toEqual([]);
  });

  it('보조 재-Pull 관통 throw를 터미널은 자기 구독의 Failure(UnknownError)로 접는다', () => {
    let pulls = 0;
    const notifier = Stream.make<number, never, never>((_env, sink) => {
      sink(
        start(signal => {
          if (signal !== TalkbackKind.Pull) return;
          pulls += 1;
          if (pulls === 2) throw new Error('re-pull boom');
          sink(push(pulls));
        })
      );
    });
    const { exit } = collect(observing(notifier));
    expect(pulls).toBe(2);
    expect(describeExit(exit)).toBe('Failure:UE(re-pull boom)');
  });
});

describe('버리거나 묶는 연산자 — 한 프레임에 몰려 온 값 뒤의 Failure', () => {
  // concat은 한 Pull 프레임에 앞 소스를 끝까지 밀고 곧바로 뒤 소스의 Failure를 낸다.
  const burstFail = () =>
    Stream.concat(Stream.of(1, 2, 3, 4), Stream.fail('boom'));

  it.each([
    ['filter', burstFail().filter(() => true), [1, 2, 3, 4], 'Failure:boom'],
    ['take', burstFail().take(10), [1, 2, 3, 4], 'Failure:boom'],
    ['skip', burstFail().skip(1), [2, 3, 4], 'Failure:boom'],
    [
      'distinctUntilChanged',
      burstFail().distinctUntilChanged(),
      [1, 2, 3, 4],
      'Failure:boom',
    ],
    [
      'chunk',
      burstFail().chunk(2),
      [
        [1, 2],
        [3, 4],
      ],
      'Failure:boom',
    ],
    [
      'filter 뒤 take(2) — 실패에 닿기 전에 끝난다',
      burstFail()
        .filter(() => true)
        .take(2),
      [1, 2],
      'Success',
    ],
    [
      'filter 뒤 catchAll — 값 뒤에서 복구한다',
      burstFail()
        .filter(() => true)
        .catchAll(() => Stream.of(99)),
      [1, 2, 3, 4, 99],
      'Success',
    ],
  ] as const)('%s', (_name, stream, values, exit) => {
    const result = collect<unknown, unknown>(stream);
    expect(result.values).toEqual(values);
    expect(describeExit(result.exit)).toBe(exit);
  });
});
