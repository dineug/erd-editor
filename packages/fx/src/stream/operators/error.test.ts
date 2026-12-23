import { describe, expect, it } from 'vite-plus/test';

import { makeRootEnv } from '@/core/env';
import { Exit, type UnknownError } from '@/core/exit';
import { Stream } from '@/stream';
import { operator, type OperatorContext } from '@/stream/operator';
import { push, start, terminate } from '@/stream/sink-signal';
import { Subject } from '@/stream/subject';
import {
  type Sink,
  SinkSignalKind,
  type Talkback,
  TalkbackKind,
} from '@/stream/types';
import { collect, describeExit, drive } from '@/test-utils';

type FooError = { _tag: 'Foo'; foo: string };
type BarError = { _tag: 'Bar'; bar: number };

/** pull 시 throw하는 소스(예상 못한 결함). */
const throwingSource = Stream.make<number, never, never>((_env, sink) => {
  const talkback: Talkback = signal => {
    if (signal === TalkbackKind.Pull) throw new Error('unexpected');
  };
  sink(start(talkback));
});

describe('에러 operator', () => {
  it('catchAll은 모든 Failure를 복구한다', () => {
    const { exit, values } = collect(
      Stream.fail('e').catchAll((error: string | UnknownError) =>
        Stream.of(`recovered:${error}`)
      )
    );
    expect(values).toEqual(['recovered:e']);
    expect(Exit.isSuccess(exit)).toBe(true);
  });

  it('catchAll은 실패 전 값을 보존하고 이후 복구 값을 잇는다', () => {
    const { values } = collect(
      Stream.concat(Stream.of(1, 2), Stream.fail('boom')).catchAll(() =>
        Stream.of(99)
      )
    );
    expect(values).toEqual([1, 2, 99]);
  });

  it('catchTag는 해당 태그만 복구하고 나머지는 통과한다(E narrow)', () => {
    const foo = Stream.fail<FooError | BarError>({ _tag: 'Foo', foo: 'hi' });
    // handler 인자 e가 FooError로 좁혀지지 않으면 e.foo 접근이 컴파일 실패한다.
    const recovered = foo.catchTag('Foo', e => Stream.of(e.foo));
    expect(collect(recovered).values).toEqual(['hi']);

    // 미매치 태그(Bar)는 통과 → 여전히 Failure. 잔여 E는 BarError.
    const bar: Stream<string, BarError, never> = Stream.fail<
      FooError | BarError
    >({
      _tag: 'Bar',
      bar: 1,
    }).catchTag('Foo', e => Stream.of(e.foo));
    const r2 = collect(bar);
    expect(Exit.isFailure(r2.exit) && r2.exit.error).toEqual({
      _tag: 'Bar',
      bar: 1,
    });
  });

  it('catchAll은 전파된 throw를 잡지 못한다 — 터미널 경계의 UnknownError가 된다', () => {
    // 관통 축: throw가 신호가 되지 않고 프레임을 타고 터미널까지 올라간다.
    const { exit, values } = collect(
      throwingSource.catchAll(() => Stream.of(-1))
    );
    expect(values).toEqual([]); // 핸들러 미실행(throw가 경계로 전파)
    expect(Exit.isFailure(exit) && Exit.isUnknownError(exit.error)).toBe(true);
    expect(describeExit(exit)).toBe('Failure:UE(unexpected)');
  });

  it('저자 콜백 축의 UnknownError는 하류 catchAll이 잡는다 — 관통 throw를 catchAll이 못 잡는 규칙의 유일한 예외다', () => {
    // 저자 콜백 축: 정리를 태울 길이 이것뿐이라 throw가 그 구독의 실패 종료 '신호'가 된다.
    // 그래서 선언된 E(여기서는 never)에 없는 값이 핸들러 인자로 도달한다 — 계약은 fx AGENTS.md.
    const seen: unknown[] = [];
    const throwingOperator = operator<number, number>(ctx => {
      ctx.subscribe({
        mode: 'passthrough',
        next: () => {
          throw new Error('저자 boom');
        },
      });
    });
    const { exit, values } = collect(
      Stream.of(1, 2, 3)
        .pipe(throwingOperator)
        .catchAll(error => {
          seen.push(error);
          return Stream.of(-1);
        })
    );

    expect(values).toEqual([-1]);
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(seen).toHaveLength(1);
    expect(Exit.isUnknownError(seen[0])).toBe(true);
  });

  it('mapError는 Failure error만 매핑한다', () => {
    const { exit } = collect(
      Stream.fail(1).mapError(
        (n: number | UnknownError) => `mapped-${String(n)}`
      )
    );
    expect(Exit.isFailure(exit) && exit.error).toBe('mapped-1');
  });
});

describe('catch 계열 — 전환 시 미결 수요 회계', () => {
  /** Start 직후 Pull 없이 Failure로 끝나는 hot 상류. */
  const hotFail = Stream.make<number, string, never>((_env, sink) => {
    sink(start(() => {}));
    sink(terminate(Exit.fail('boom')));
  });

  it('수요 0에서 전환하면 요청 없는 값이 나가지 않는다', () => {
    const log: string[] = [];
    hotFail
      .catchAll(() => Stream.of(1, 2, 3))
      .run(makeRootEnv(), signal => {
        if (signal.tag === SinkSignalKind.Start) {
          log.push('start');
        } else if (signal.tag === SinkSignalKind.Push) {
          log.push(`push:${signal.value}`);
        } else {
          log.push(`T:${signal.exit._tag}`);
        }
      });

    // 「미결 1건 가정」이면 여기에 push:1이 끼어 Pull마다 1값 계약이 깨진다.
    expect(log).toEqual(['start']);
  });

  it('미결 수요 2는 handler에 2로 옮겨진다(창 축소 없음)', () => {
    // 값 하나를 낸 뒤 미결 Pull을 소비하지 않고 자발 종료하는 상류(hot의 정상 형태).
    let announceFailure = () => {};
    const spontaneousFail = Stream.make<string, string, never>((_env, sink) => {
      let pulled = 0;
      announceFailure = () => sink(terminate(Exit.fail('boom')));
      sink(
        start((signal: TalkbackKind) => {
          if (signal !== TalkbackKind.Pull) return;
          pulled += 1;
          if (pulled === 1) {
            sink(push('a'));
          }
        })
      );
    });
    let handlerPulls = 0;
    const handler = Stream.make<number, never, never>((_env, sink) => {
      sink(
        start((signal: TalkbackKind) => {
          if (signal !== TalkbackKind.Pull) return;
          handlerPulls += 1;
        })
      );
    });

    const d = drive<string | number, never>();
    spontaneousFail.catchAll(() => handler).run(makeRootEnv(), d.sink);
    d.pull();
    d.pull(); // 미결 2 — 상류는 하나만 값으로 갚는다
    expect(d.values).toEqual(['a']);
    d.pull(); // 갚힌 자리를 다시 채운다 → 미결 2

    announceFailure();

    // 1로 접으면 outstanding 창이 2에서 1로 영구히 줄어든다.
    expect(handlerPulls).toBe(2);
  });
});

describe('catch 계열 — handler의 throw', () => {
  it('비동기 상류 Failure에서 handler가 던져도 호스트로 새지 않고 Failure(UnknownError)로 끝난다', () => {
    const subj = Subject.make<number, string>();
    const exits: Array<Exit<void, unknown>> = [];
    const dispose = subj
      .asStream()
      .catchAll((): Stream<number, never, never> => {
        throw new Error('handler boom');
      })
      .subscribe({ terminate: e => exits.push(e) });

    // 접지 않으면 Subject 종료 라운드가 그 throw를 훅으로 보고하고 이 구독은 종료를 못 받는다.
    expect(() => subj.terminate(Exit.fail('e'))).not.toThrow();
    expect(exits).toHaveLength(1);
    expect(
      Exit.isFailure(exits[0]) && Exit.isUnknownError(exits[0].error)
    ).toBe(true);
    expect(describeExit(exits[0])).toBe('Failure:UE(handler boom)');
    dispose();
  });

  it('동기 상류 Failure에서 던지는 handler도 같은 Failure(UnknownError)로 수렴한다', () => {
    const { exit, values } = collect(
      Stream.fail('e').catchAll((): Stream<number, never, never> => {
        throw new Error('handler boom');
      })
    );
    expect(values).toEqual([]);
    expect(Exit.isFailure(exit) && Exit.isUnknownError(exit.error)).toBe(true);
    expect(describeExit(exit)).toBe('Failure:UE(handler boom)');
  });
});

describe('mapError — f의 throw', () => {
  const boom = new Error('f boom');
  const throwingF = (): string => {
    throw boom;
  };
  const isBoomFailure = (exit: Exit<unknown, unknown> | undefined) =>
    exit !== undefined &&
    Exit.isFailure(exit) &&
    Exit.isUnknownError(exit.error) &&
    exit.error.defect === boom;

  it('비동기 상류에서 f가 던지면 Failure(UnknownError) 1회로 끝나고 root scope를 그 exit로 닫는다', async () => {
    const released: Array<Exit<unknown, unknown>> = [];
    const exits: Array<Exit<void, unknown>> = [];
    Stream.make<never, string, never>((env, sink) => {
      env.scope.addFinalizer(exit => released.push(exit));
      Stream.fromPromise<never>(() => Promise.reject(new Error('rej')))
        .mapError(() => 'rej')
        .run(env, sink);
    })
      .mapError(throwingF)
      .subscribe({ terminate: exit => exits.push(exit) });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(exits).toHaveLength(1);
    expect(isBoomFailure(exits[0])).toBe(true);
    expect(released).toHaveLength(1);
    expect(isBoomFailure(released[0])).toBe(true);
  });

  it('Subject 프레임에서 f가 던져도 생산자 terminate는 던지지 않고 그 구독만 Failure로 끝난다', () => {
    const subj = Subject.make<number, string>();
    const mapped: Array<Exit<void, unknown>> = [];
    const sibling: Array<Exit<void, unknown>> = [];
    subj
      .asStream()
      .mapError(throwingF)
      .subscribe({ terminate: e => mapped.push(e) });
    subj.asStream().subscribe({ terminate: e => sibling.push(e) });
    expect(() => subj.terminate(Exit.fail('e'))).not.toThrow();
    expect(mapped).toHaveLength(1);
    expect(isBoomFailure(mapped[0])).toBe(true);
    expect(sibling).toEqual([Exit.fail('e')]);
  });

  it('동기 상류에서 f의 throw는 하류 catchAll이 UnknownError로 잡는다', () => {
    const seen: unknown[] = [];
    const { values, exit } = collect(
      Stream.fail('e')
        .mapError(throwingF)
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
});

describe('mapError — 하류 배달 throw', () => {
  /** Start에서 당기고, kind 신호를 받으면 던지는 raw sink. */
  const throwingOn =
    (kind: SinkSignalKind, log: string[]) =>
    (signal: Parameters<Sink<number, unknown>>[0]) => {
      if (signal.tag === SinkSignalKind.Start) {
        signal.talkback(TalkbackKind.Pull);
        return;
      }
      log.push(
        signal.tag === SinkSignalKind.Push
          ? 'push'
          : `terminate:${signal.exit._tag}`
      );
      if (signal.tag === kind) {
        throw new Error('consumer boom');
      }
    };

  it('하류 배달 throw는 mapError의 Failure로 바뀌지 않고 배달한 쪽으로 간다', () => {
    const pushLog: string[] = [];
    expect(() =>
      Stream.of(1, 2)
        .mapError(error => error)
        .run(makeRootEnv(), throwingOn(SinkSignalKind.Push, pushLog))
    ).toThrow('consumer boom');
    expect(pushLog).toEqual(['push']);

    const terminateLog: string[] = [];
    expect(() =>
      Stream.fail('e')
        .mapError(error => `m:${error}`)
        .run(makeRootEnv(), throwingOn(SinkSignalKind.Terminate, terminateLog))
    ).toThrow('consumer boom');
    expect(terminateLog).toEqual(['terminate:Failure']);
  });
});

describe('Interrupt 통과', () => {
  /** 값 없이 Interrupt로 끝나는 상류(스트림이 주도한 중단). */
  const interrupted = Stream.make<number, string, never>((_env, sink) => {
    sink(start(() => {}));
    sink(terminate(Exit.interrupt));
  });

  it('catchAll·catchTag·mapError는 Interrupt를 handler·f 호출 없이 그대로 넘긴다', () => {
    let calls = 0;
    const count = () => {
      calls += 1;
      return Stream.of(0);
    };
    const tagged = interrupted as unknown as Stream<
      number,
      { _tag: 'X' },
      never
    >;
    const exits = [
      collect(interrupted.catchAll(count)).exit,
      collect(tagged.catchTag('X', count)).exit,
      collect(
        interrupted.mapError(error => {
          calls += 1;
          return error;
        })
      ).exit,
    ];
    expect(exits.map(exit => exit._tag)).toEqual([
      'Interrupt',
      'Interrupt',
      'Interrupt',
    ]);
    expect(calls).toBe(0);
  });

  it('mapError는 Success도 f 없이 넘긴다', () => {
    let calls = 0;
    const { values, exit } = collect(
      Stream.of(1, 2).mapError(error => {
        calls += 1;
        return error;
      })
    );
    expect(values).toEqual([1, 2]);
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(calls).toBe(0);
  });

  it('스트림이 주도한 Interrupt는 catchAll·mapError를 지나 toAsyncIterable에서 done이 된다', async () => {
    const iterator = interrupted
      .catchAll(() => Stream.of(-1))
      .mapError(error => error)
      .toAsyncIterable();
    await expect(iterator.next()).resolves.toEqual({
      value: undefined,
      done: true,
    });
  });
});

describe('UnknownError는 handler 인자 타입에 드러난다', () => {
  interface HttpError {
    readonly _tag: 'Http';
    readonly status: number;
  }
  const boom = new Error('boom');
  const throwing = Stream.of(1).map((): number => {
    throw boom;
  });

  // 타입 전용(미실행) — 결함이 도착하는 콜백 인자는 E | UnknownError이고 스트림 E는 넓어지지 않는다.
  function _handlerChannelWitnesses(
    http: Stream<number, HttpError, never>,
    notifier: Stream<never, 'NotifierErr', never>
  ) {
    http.catchAll(e => {
      // @ts-expect-error UnknownError일 수 있어 태그 검사 없이 필드를 못 읽는다
      const status: number = e.status;
      return Stream.of(status);
    });
    throwing.catchAll(e => {
      // @ts-expect-error E=never여도 handler는 UnknownError를 받는다
      const n: never = e;
      return Stream.of(n);
    });
    // @ts-expect-error E에 없는 태그는 받지 않는다
    http.catchTag('Nope', () => Stream.of(0));
    http.mapError(e => {
      // @ts-expect-error mapError의 f도 UnknownError를 받는다
      const status: number = e.status;
      return status;
    });
    operator<number, number, 'NotifierErr'>(ctx => {
      ctx.observe(notifier, {
        terminate: exit => {
          if (!Exit.isFailure(exit)) return;
          // @ts-expect-error 보조 terminate도 UnknownError를 받는다
          const n: 'NotifierErr' = exit.error;
          const ok: 'NotifierErr' | UnknownError = exit.error;
          void [n, ok];
        },
      });
      ctx.subscribe({ mode: 'passthrough', next: v => ctx.push(v) });
    });
    operator<number, number, 'X'>(
      <E>(ctx: OperatorContext<number, number, E | 'X'>) => {
        ctx.subscribe({
          mode: 'passthrough',
          next: v => ctx.push(v),
          terminate: exit => {
            if (!Exit.isFailure(exit)) return;
            // @ts-expect-error 주류 terminate도 UnknownError를 받는다
            const n: E | 'X' = exit.error;
            const ok: E | 'X' | UnknownError = exit.error;
            void [n, ok];
          },
        });
      }
    );
    Stream.fail<'x'>('x').subscribe({
      terminate: exit => {
        if (!Exit.isFailure(exit)) return;
        // @ts-expect-error 터미널 terminate는 E와 UnknownError의 합을 받는다
        const n: 'x' = exit.error;
        const ok: 'x' | UnknownError = exit.error;
        void [n, ok];
      },
    });

    http.catchAll(e => Stream.of(Exit.isUnknownError(e) ? -1 : e.status));
    http.catchAll(e => Stream.of(e._tag === 'UnknownError' ? -1 : e.status));
    throwing.catchAll(e => {
      const u: UnknownError = e;
      return Stream.of(u.defect);
    });
    const recovered: Stream<number, HttpError, never> = http.catchTag(
      'UnknownError',
      e => Stream.of(e.defect === boom ? 0 : 1)
    );
    const narrowed: Stream<number, never, never> = http.catchTag('Http', e =>
      Stream.of(e.status)
    );
    const kept: Stream<number, number | UnknownError, never> = http.mapError(
      e => (Exit.isUnknownError(e) ? e : e.status)
    );
    void [recovered, narrowed, kept];
  }
  void _handlerChannelWitnesses;

  it('E=never 스트림의 catchAll handler가 받는 값은 UnknownError다 — Exit.isUnknownError로 가른다', () => {
    const { values, exit } = collect(
      throwing.catchAll(e =>
        Stream.of(Exit.isUnknownError(e) ? e.defect : 'typed')
      )
    );
    expect(values).toEqual([boom]);
    expect(Exit.isSuccess(exit)).toBe(true);
  });

  it('mapError는 UnknownError도 f에 넘긴다 — 결함 보존은 저자가 가른다', () => {
    const kept = collect(
      throwing.mapError(e => (Exit.isUnknownError(e) ? e : 'wrapped'))
    );
    expect(Exit.isFailure(kept.exit)).toBe(true);
    const error = Exit.isFailure(kept.exit) ? kept.exit.error : undefined;
    expect(Exit.isUnknownError(error)).toBe(true);
    expect(Exit.isUnknownError(error) && error.defect).toBe(boom);

    const wrapped = collect(throwing.mapError(() => 'wrapped'));
    expect(wrapped.exit).toEqual(Exit.fail('wrapped'));
  });
});
