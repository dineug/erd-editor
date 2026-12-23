import * as rx from 'rxjs';
import { describe, expect, it } from 'vite-plus/test';

import {
  boomOn,
  collectRxErrors,
  type Probe,
  runBoth,
  type Trace,
} from '@/conformance/harness';
import { Exit, reportUnhandledFailure, Signal, Stream, Subject } from '@/index';
import { captureUnhandled, messageOf, messagesOf } from '@/test-utils';

const throwing = (message: string) => () => {
  throw new Error(message);
};

/** rxjs의 부분 observer 꼴이다. fx 쪽은 terminate 하나로 옮기고, error가 없으면 실패를 보고로 넘긴다. */
interface Listener {
  readonly next?: (value: any) => void;
  readonly error?: (error: unknown) => void;
  readonly complete?: () => void;
}

/** 한 대본이 두 라이브러리에 한 번씩 쥐는 손잡이다. */
interface Kit {
  readonly log: unknown[];
  /** 돌고 있는 쪽의 소스를 구독 함수로 준다. 구독 함수는 해지 함수를 돌려준다. */
  readonly pick: (
    makeRx: () => rx.Observable<any>,
    makeFx: () => Stream<any, any, never>
  ) => (listener?: Listener | ((value: any) => void)) => () => void;
  readonly subject: () => {
    readonly next: (value: unknown) => void;
    readonly error: (error: unknown) => void;
    readonly complete: () => void;
    readonly subscribe: (listener?: Listener) => () => void;
  };
  /** 부른 자리로 던져진 오류를 기록에 적는다. */
  readonly attempt: (act: () => void) => void;
}

const macrotask = () => new Promise<void>(resolve => setTimeout(resolve, 1));

const listenRx =
  (source: rx.Observable<any>): ReturnType<Kit['pick']> =>
  listener => {
    const subscription = source.subscribe(listener as Listener);
    return () => subscription.unsubscribe();
  };

const listenFx =
  (source: Stream<any, any, never>): ReturnType<Kit['pick']> =>
  listener => {
    if (typeof listener !== 'object') return source.subscribe(listener);
    const next = listener.next && { next: listener.next };
    // terminate는 실패까지 받는다 — error 없는 구독자의 실패는 rxjs처럼 보고로 넘긴다.
    return source.subscribe({
      ...next,
      terminate: exit => {
        if (Exit.isSuccess(exit)) listener.complete?.();
        if (!Exit.isFailure(exit)) return;
        const { error } = exit;
        if (listener.error === undefined) {
          reportUnhandledFailure(error);
          return;
        }
        listener.error(Exit.isUnknownError(error) ? error.defect : error);
      },
    });
  };

/** 구독자의 모든 콜백과 해지·정리의 순서를 한 기록에 적는 대본을 양쪽에 돌린다. */
async function playBoth(
  play: (kit: Kit) => void | Promise<void>
): Promise<{ readonly rxjs: Trace; readonly fx: Trace }> {
  const makeAttempt = (log: unknown[]) => (act: () => void) => {
    try {
      act();
    } catch (error) {
      log.push(
        error instanceof rx.UnsubscriptionError
          ? `thrown: UnsubscriptionError(${messagesOf(error.errors).join()})`
          : `thrown: ${String(messageOf(error))}`
      );
    }
  };

  const rxjs: Trace = { log: [], reported: [] };
  const restoreRx = collectRxErrors(rxjs.reported);
  try {
    await play({
      log: rxjs.log,
      pick: makeRx => listenRx(makeRx()),
      subject: () => {
        const subject = new rx.Subject<unknown>();
        return {
          next: value => subject.next(value),
          error: error => subject.error(error),
          complete: () => subject.complete(),
          subscribe: listenRx(subject),
        };
      },
      attempt: makeAttempt(rxjs.log),
    });
    await macrotask(); // rxjs의 보고는 setTimeout으로 온다
  } finally {
    restoreRx();
  }

  const fxLog: unknown[] = [];
  const captured = captureUnhandled();
  try {
    await play({
      log: fxLog,
      pick: (_makeRx, makeFx) => listenFx(makeFx()),
      subject: () => {
        const subject = Subject.make<unknown, unknown>();
        return {
          next: value => subject.push(value),
          error: error => subject.terminate(Exit.fail(error)),
          complete: () => subject.terminate(Exit.success),
          subscribe: listenFx(subject),
        };
      },
      attempt: makeAttempt(fxLog),
    });
    await macrotask();
  } finally {
    captured.restore();
  }
  return { rxjs, fx: { log: fxLog, reported: messagesOf(captured.errors) } };
}

/** 받은 것을 모두 적는 구독자. */
const recorder = (log: unknown[], prefix = ''): Listener => ({
  next: value => void log.push(`${prefix}${value}`),
  error: error => void log.push(`${prefix}error: ${String(messageOf(error))}`),
  complete: () => void log.push(`${prefix}complete`),
});

type Setup = (push: (value: unknown) => void) => (() => void) | void;

/** 같은 등록 함수를 new Observable과 fromCallback에 준다. */
const registering = (kit: Kit, setup: Setup, count?: number) =>
  kit.pick(
    () => {
      const source = new rx.Observable<unknown>(s => setup(v => s.next(v)));
      return count === undefined ? source : source.pipe(rx.take(count));
    },
    () => {
      const source = Stream.fromCallback<unknown>(setup);
      return count === undefined ? source : source.take(count);
    }
  );

describe('rxjs 대조 — 구독자 콜백의 throw', () => {
  it('complete가 던지면 보고하고 완료를 부른 자리로 던지지 않으며 형제도 완료를 받는다', async () => {
    const { rxjs, fx } = await playBoth(({ log, subject, attempt }) => {
      const source = subject();
      source.subscribe({
        ...recorder(log, 'a:'),
        complete: throwing('complete boom'),
      });
      source.subscribe(recorder(log, 'b:'));
      attempt(() => source.complete());
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs).toEqual({ log: ['b:complete'], reported: ['complete boom'] });
  });

  it('error 처리자가 던지면 원래 오류가 아니라 그 throw를 보고한다', async () => {
    const { rxjs, fx } = await playBoth(({ log, subject, attempt }) => {
      const source = subject();
      source.subscribe({
        ...recorder(log, 'a:'),
        error: throwing('handler boom'),
      });
      source.subscribe(recorder(log, 'b:'));
      attempt(() => source.error('lost'));
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs).toEqual({
      log: ['b:error: lost'],
      reported: ['handler boom'],
    });
  });

  it('error 없이 complete만 있는 구독의 실패는 보고되고 complete는 불리지 않는다', async () => {
    const { rxjs, fx } = await playBoth(({ log, subject }) => {
      const source = subject();
      source.subscribe({ complete: () => void log.push('complete') });
      source.error('lost');
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs).toEqual({ log: [], reported: ['lost'] });
  });

  it('함수 하나로 구독하면 next로 듣고 그 throw와 실패를 차례로 보고한다', async () => {
    const { rxjs, fx } = await playBoth(({ log, pick }) => {
      pick(
        () =>
          rx.concat(
            rx.of(1, 2),
            rx.throwError(() => 'lost')
          ),
        () => Stream.concat(Stream.of(1, 2), Stream.fail('lost'))
      )(value => {
        log.push(value);
        boomOn(1)(value);
      });
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs).toEqual({ log: [1, 2], reported: ['boom', 'lost'] });
  });

  it('관찰자 없이 구독해도 소스는 돌고 실패는 보고된다', async () => {
    const { rxjs, fx } = await playBoth(({ log, pick }) => {
      pick(
        () => rx.of(1, 2).pipe(rx.tap(v => void log.push(v))),
        () => Stream.of(1, 2).tap(v => void log.push(v))
      )();
      pick(
        () => rx.throwError(() => 'lost'),
        () => Stream.fail('lost')
      )();
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs).toEqual({ log: [1, 2], reported: ['lost'] });
  });

  it('떠난 구독자의 next가 이어서 던져도 보고한다', async () => {
    const { rxjs, fx } = await runBoth({
      rx: a => a,
      fx: a => a,
      onNext: (value, p) => {
        p.unsubscribe();
        boomOn(1)(value);
      },
      script: p => {
        p.next(1);
        p.next(2);
        p.complete();
      },
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs).toEqual({ log: [1], reported: ['boom'] });
  });
});

describe('rxjs 대조 — 등록 함수(new Observable과 fromCallback)', () => {
  it('등록 중에 민 값과 뒤에 민 값을 모두 받고, 해지가 해제를 한 번 부르며 늦은 값은 버린다', async () => {
    const { rxjs, fx } = await playBoth(kit => {
      let push: (value: unknown) => void = () => {};
      const leave = registering(kit, p => {
        push = p;
        p(1);
        kit.log.push('registered');
        return () => void kit.log.push('released');
      })(recorder(kit.log));
      push(2);
      leave();
      push(3);
      leave();
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs).toEqual({
      log: ['1', 'registered', '2', 'released'],
      reported: [],
    });
  });

  it.each<[string, unknown[]]>([
    ['값 전', []],
    ['값 뒤', [1, 2]],
  ])('등록이 %s에 던지면 그 구독의 error다', async (_name, values) => {
    const { rxjs, fx } = await playBoth(kit => {
      kit.attempt(() => {
        registering(kit, push => {
          values.forEach(push);
          throw new Error('setup boom');
        })(recorder(kit.log));
      });
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs).toEqual({
      log: [...values.map(String), 'error: setup boom'],
      reported: [],
    });
  });

  it('등록의 throw는 처리자가 없으면 보고되고, 중간의 복구 연산자가 잡는다', async () => {
    const { rxjs, fx } = await playBoth(kit => {
      const setup = throwing('setup boom');
      registering(kit, setup)({ next: v => void kit.log.push(v) });
      kit.pick(
        () =>
          new rx.Observable(setup).pipe(
            rx.catchError(error => rx.of(`caught ${error.message}`))
          ),
        () =>
          Stream.fromCallback(setup).catchAll(error =>
            Stream.of(`caught ${messageOf(error.defect)}`)
          )
      )(recorder(kit.log));
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs).toEqual({
      log: ['caught setup boom', 'complete'],
      reported: ['setup boom'],
    });
  });

  it('등록 중에 구독자의 next가 던져도 등록은 끝까지 돌고 구독이 이어진다', async () => {
    const { rxjs, fx } = await playBoth(kit => {
      const leave = registering(kit, push => {
        push(1);
        push(2);
        kit.log.push('registered');
        return () => void kit.log.push('released');
      })({
        next: value => {
          kit.log.push(value);
          boomOn(1)(value);
        },
      });
      kit.log.push('alive');
      leave();
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs).toEqual({
      log: [1, 2, 'registered', 'alive', 'released'],
      reported: ['boom'],
    });
  });

  it('등록 중에 하류가 떠나면 남은 값을 버리고, 받은 해제를 등록이 끝난 뒤 부른다', async () => {
    const { rxjs, fx } = await playBoth(kit => {
      registering(
        kit,
        push => {
          push(1);
          push(2);
          kit.log.push('registered');
          return () => void kit.log.push('released');
        },
        1
      )(recorder(kit.log));
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs).toEqual({
      log: ['1', 'complete', 'registered', 'released'],
      reported: [],
    });
  });

  it('해지에서 해제가 던지면 해지한 호출자에게 간다 — rxjs는 UnsubscriptionError로 싸고 fx는 그대로 던진다', async () => {
    const { rxjs, fx } = await playBoth(kit => {
      const leave = registering(kit, () => throwing('release boom'))(
        recorder(kit.log)
      );
      kit.attempt(leave);
      kit.attempt(leave); // 멱등
    });
    expect(rxjs).toEqual({
      log: ['thrown: UnsubscriptionError(release boom)'],
      reported: [],
    });
    expect(fx).toEqual({ log: ['thrown: release boom'], reported: [] });
  });

  // 아래 셋은 의도한 차이다 — rxjs는 정산 뒤의 throw를 버리거나 무관한 프레임으로 던지고, fx는 보고한다.
  it('하류가 떠난 뒤 등록이 던지면 rxjs는 버리고 fx는 보고한다', async () => {
    const { rxjs, fx } = await playBoth(kit => {
      registering(
        kit,
        push => {
          push(1);
          throw new Error('late setup boom');
        },
        1
      )(recorder(kit.log));
    });
    expect(rxjs).toEqual({ log: ['1', 'complete'], reported: [] });
    expect(fx).toEqual({ log: rxjs.log, reported: ['late setup boom'] });
  });

  it('하류가 스스로 끝나며 부른 해제가 던지면 rxjs는 버리고 fx는 보고한다', async () => {
    const { rxjs, fx } = await playBoth(kit => {
      let push: (value: unknown) => void = () => {};
      registering(
        kit,
        p => {
          push = p;
          return throwing('release boom');
        },
        1
      )(recorder(kit.log));
      kit.attempt(() => push(1));
    });
    expect(rxjs).toEqual({ log: ['1', 'complete'], reported: [] });
    expect(fx).toEqual({ log: rxjs.log, reported: ['release boom'] });
  });

  it('등록 중에 떠난 뒤 늦게 받은 해제가 던져도 다음 소스는 이어진다', async () => {
    const { rxjs, fx } = await playBoth(kit => {
      const setup: Setup = push => {
        push(1);
        return throwing('release boom');
      };
      kit.attempt(() => {
        kit.pick(
          () =>
            rx.concat(
              new rx.Observable(s => setup(v => s.next(v))).pipe(rx.take(1)),
              rx.of(2)
            ),
          () => Stream.concat(Stream.fromCallback(setup).take(1), Stream.of(2))
        )(recorder(kit.log));
      });
    });
    expect(rxjs).toEqual({ log: ['1', '2', 'complete'], reported: [] });
    expect(fx).toEqual({ log: rxjs.log, reported: ['release boom'] });
  });

  it('완료와 해제의 순서 — 사슬 끝의 finalize는 종료를 알린 뒤에 돈다', async () => {
    const { rxjs, fx } = await playBoth(({ log, pick, attempt }) => {
      const rxSource = new rx.Subject<unknown>();
      const fxSource = Subject.make<unknown>();
      const release = () => void log.push('released');
      pick(
        () => rxSource.pipe(rx.finalize(release)),
        () => fxSource.finalize(release)
      )(recorder(log));
      attempt(() => {
        rxSource.complete();
        fxSource.terminate(Exit.success);
      });
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs.log).toEqual(['complete', 'released']);
  });

  it('완료와 해제의 순서 — take가 끊은 상류는 rxjs가 complete 뒤에, fx가 complete 앞에 해제한다', async () => {
    const { rxjs, fx } = await playBoth(kit => {
      let push: (value: unknown) => void = () => {};
      registering(
        kit,
        p => {
          push = p;
          return () => void kit.log.push('released');
        },
        1
      )(recorder(kit.log));
      push(1);
    });
    // 의도한 차이 — 상류를 스스로 끊는 연산자는 종료를 배달하기 전에 상류를 놓는다.
    expect(rxjs.log).toEqual(['1', 'complete', 'released']);
    expect(fx.log).toEqual(['1', 'released', 'complete']);
  });
});

describe('rxjs 대조 — Subject', () => {
  it('완료한 뒤의 값·종료는 버리고 늦은 구독자는 완료만 받는다', async () => {
    const { rxjs, fx } = await runBoth({
      rx: a => a,
      fx: a => a,
      script: p => {
        p.next(1);
        p.complete();
        p.next(2);
        p.complete();
        p.error(new Error('late'));
        p.subscribeAgain('b:');
      },
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs).toEqual({ log: [1, 'complete', 'b:complete'], reported: [] });
  });

  it('실패한 뒤의 늦은 구독자마다 같은 오류를 받고, 처리자가 없으면 구독마다 보고한다', async () => {
    const script = (p: Probe) => {
      p.error(new Error('failed'));
      p.next(1);
      p.subscribeAgain('b:');
      p.subscribeAgain('c:');
    };
    const handled = await runBoth({ rx: a => a, fx: a => a, script });
    expect(handled.fx).toEqual(handled.rxjs);
    expect(handled.rxjs).toEqual({
      log: ['error: failed', 'b:error: failed', 'c:error: failed'],
      reported: [],
    });

    const lost = await runBoth({
      rx: a => a,
      fx: a => a,
      handlesError: false,
      script,
    });
    expect(lost.fx).toEqual(lost.rxjs);
    expect(lost.rxjs).toEqual({
      log: [],
      reported: ['failed', 'failed', 'failed'],
    });
  });

  it('배달 라운드 중에 구독하면 그 값은 받지 않고 다음 값부터 받는다', async () => {
    const { rxjs, fx } = await runBoth({
      rx: a => a,
      fx: a => a,
      onNext: (value, p) => {
        if (value === 1) p.subscribeAgain('b');
      },
      script: p => {
        p.next(1);
        p.mark('round');
        p.next(2);
      },
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs.log).toEqual([1, '-- round', 2, ['b', 2]]);
  });

  it('배달 라운드 중에 해지한 자신과 형제는 그 뒤로 받지 않는다', async () => {
    const { rxjs, fx } = await playBoth(({ log, subject }) => {
      const source = subject();
      const leaves: Array<() => void> = [];
      leaves.push(
        source.subscribe({
          next: value => {
            log.push(`a:${value}`);
            leaves.forEach(leave => leave());
          },
        }),
        source.subscribe(recorder(log, 'b:'))
      );
      source.subscribe(recorder(log, 'c:'));
      source.next(1);
      source.next(2);
      source.complete();
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs.log).toEqual(['a:1', 'c:1', 'c:2', 'c:complete']);
  });

  it.each(['complete', 'error'] as const)(
    'next 안에서 %s를 부르면 뒤 형제는 그 값 대신 종료를 받는다',
    async kind => {
      const { rxjs, fx } = await playBoth(({ log, subject }) => {
        const source = subject();
        source.subscribe({
          ...recorder(log, 'a:'),
          next: value => {
            log.push(`a:${value}`);
            if (kind === 'complete') source.complete();
            else source.error('failed');
            log.push('a:end');
          },
        });
        source.subscribe(recorder(log, 'b:'));
        source.next(1);
      });
      const last = kind === 'complete' ? 'complete' : 'error: failed';
      expect(fx).toEqual(rxjs);
      expect(rxjs).toEqual({
        log: ['a:1', `a:${last}`, `b:${last}`, 'a:end'],
        reported: [],
      });
    }
  );

  it('종료 라운드 안의 재구독은 바로 종료를 받고, 해지된 형제는 종료를 받지 않는다', async () => {
    const { rxjs, fx } = await playBoth(({ log, subject }) => {
      const source = subject();
      const leaves: Array<() => void> = [];
      source.subscribe({
        complete: () => {
          log.push('a:complete');
          leaves.forEach(leave => leave());
          source.next('ignored');
          source.subscribe(recorder(log, 'late:'));
        },
      });
      leaves.push(source.subscribe(recorder(log, 'b:')));
      source.subscribe(recorder(log, 'c:'));
      source.complete();
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs.log).toEqual(['a:complete', 'late:complete', 'c:complete']);
  });

  it('한 형제의 정리가 던지면 rxjs는 완료를 부른 자리로 던져 뒤 형제가 완료를 잃고, fx는 보고하고 뒤 형제를 끝낸다', async () => {
    const { rxjs, fx } = await playBoth(({ log, pick, attempt }) => {
      const rxSource = new rx.Subject<unknown>();
      const fxSource = Subject.make<unknown>();
      pick(
        () => rxSource.pipe(rx.finalize(throwing('release boom'))),
        () => fxSource.finalize(throwing('release boom'))
      )(recorder(log, 'a:'));
      pick(
        () => rxSource,
        () => fxSource
      )(recorder(log, 'b:'));
      attempt(() => {
        rxSource.complete();
        fxSource.terminate(Exit.success);
      });
    });
    // 의도한 차이 — 한 구독의 결함이 생산자와 형제에 닿지 않는다.
    expect(rxjs).toEqual({
      log: ['a:complete', 'thrown: UnsubscriptionError(release boom)'],
      reported: [],
    });
    expect(fx).toEqual({
      log: ['a:complete', 'b:complete'],
      reported: ['release boom'],
    });
  });

  it('상태 관리자의 Proxy 안에 둔 Subject는 싸이지 않고 그대로 동작한다', () => {
    // 동결한 객체를 건너뛰는 깊은 Proxy — 싸이면 원본과 신원이 달라진다.
    const observable = <T extends object>(raw: T): T =>
      new Proxy(raw, {
        get(target, key, receiver) {
          const value = Reflect.get(target, key, receiver);
          return typeof value === 'object' &&
            value !== null &&
            !Object.isFrozen(value)
            ? observable(value)
            : value;
        },
      });
    const subject = Subject.make<number>();
    const state = observable({
      nested: { subject, stream: subject.map(v => v * 10) },
    });
    const seen: number[] = [];
    expect(state.nested.subject).toBe(subject);
    const leave = state.nested.subject.subscribe(v => seen.push(v));
    state.nested.stream.subscribe(v => seen.push(v));
    state.nested.subject.push(1);
    leave();
    state.nested.subject.push(2);
    state.nested.subject.terminate(Exit.success);
    expect(seen).toEqual([1, 10, 20]);
    expect(subject.observed).toBe(false);
  });
});

describe('rxjs 대조 — BehaviorSubject와 Signal', () => {
  /** 현재값을 쥔 셀 하나 — 돌고 있는 쪽의 것만 구독된다. */
  const cell = ({ pick }: Kit, initial: number) => {
    const behavior = new rx.BehaviorSubject(initial);
    const signal = Signal.make(initial);
    return {
      subscribe: pick(
        () => behavior,
        () => signal
      ),
      write: (value: number) => {
        behavior.next(value);
        signal.set(value);
      },
    };
  };

  it('구독하면 지금 값을 먼저 받고, 라운드 중에 온 구독자는 새 값을 한 번만 받는다', async () => {
    const { rxjs, fx } = await playBoth(kit => {
      const { log } = kit;
      const { subscribe, write } = cell(kit, 0);
      subscribe({
        next: value => {
          log.push(`a:${value}`);
          if (value === 1) subscribe(recorder(log, 'late:'));
        },
      });
      write(1);
      write(2);
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs).toEqual({
      log: ['a:0', 'a:1', 'late:1', 'a:2', 'late:2'],
      reported: [],
    });
  });

  it('첫 값에서 던진 구독자도 보고되고 다음 값을 받는다', async () => {
    const { rxjs, fx } = await playBoth(kit => {
      const { subscribe, write } = cell(kit, 0);
      kit.attempt(() => {
        subscribe({
          next: value => {
            kit.log.push(value);
            boomOn(0)(value);
          },
        });
      });
      write(1);
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs).toEqual({ log: [0, 1], reported: ['boom'] });
  });

  it('의도한 차이 — Signal은 같은 값을 다시 내지 않고, 통지 중인 자신을 쓰는 구독자에게 던진다', async () => {
    const { rxjs, fx } = await playBoth(({ log, pick }) => {
      const behavior = new rx.BehaviorSubject(0);
      const signal = Signal.make(0);
      let write: (value: number) => void = () => {};
      pick(
        () => {
          write = value => behavior.next(value);
          return behavior;
        },
        () => {
          write = value => signal.set(value);
          return signal;
        }
      )({
        next: value => {
          log.push(value);
          if (value === 1) write(2);
        },
      });
      write(0);
      write(1);
      write(3);
    });
    expect(rxjs).toEqual({ log: [0, 0, 1, 2, 3], reported: [] });
    expect(fx.log).toEqual([0, 1, 3]);
    expect(fx.reported).toHaveLength(1);
    expect(fx.reported[0]).toMatch('Signal.set was re-entered');
  });
});

describe('rxjs 대조 — iterable과 promise', () => {
  const boomAt = (at: number, log: unknown[]) =>
    function* () {
      try {
        for (let i = 1; ; i++) {
          if (i === at) throw new Error('iter boom');
          yield i;
        }
      } finally {
        log.push('returned');
      }
    };

  it('본문이 던지면 그 구독의 error이고 중간의 복구 연산자가 잡는다', async () => {
    const { rxjs, fx } = await playBoth(({ log, pick }) => {
      const make = boomAt(3, log);
      pick(
        () => rx.from(make()),
        () => Stream.fromIterable(make())
      )(recorder(log, 'a:'));
      pick(
        () => rx.from(make()).pipe(rx.catchError(() => rx.of('caught'))),
        () => Stream.fromIterable(make()).catchAll(() => Stream.of('caught'))
      )(recorder(log, 'b:'));
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs).toEqual({
      log: [
        ...['a:1', 'a:2', 'returned', 'a:error: iter boom'],
        ...['b:1', 'b:2', 'returned', 'b:caught', 'b:complete'],
      ],
      reported: [],
    });
  });

  it('접근자가 던져도 구독의 error다', async () => {
    const { rxjs, fx } = await playBoth(({ log, pick, attempt }) => {
      const bad: Iterable<number> = {
        [Symbol.iterator]: throwing('accessor boom') as never,
      };
      const open = pick(
        () => rx.from(bad),
        () => Stream.from(bad)
      );
      attempt(() => open(recorder(log)));
      attempt(() => open({ next: () => {} }));
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs).toEqual({
      log: ['error: accessor boom'],
      reported: ['accessor boom'],
    });
  });

  it('하류가 떠나면 iterator를 정리하고, 구독자의 throw로는 정리하지 않는다', async () => {
    const { rxjs, fx } = await playBoth(({ log, pick }) => {
      const make = boomAt(9, log);
      pick(
        () => rx.from(make()).pipe(rx.take(3)),
        () => Stream.fromIterable(make()).take(3)
      )({
        next: value => {
          log.push(value);
          boomOn(1)(value);
        },
      });
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs).toEqual({ log: [1, 2, 3, 'returned'], reported: ['boom'] });
  });

  it('promise의 이행·거절·해지 뒤 정산과 구독자의 throw', async () => {
    const { rxjs, fx } = await playBoth(async ({ log, pick }) => {
      const open = (make: () => Promise<unknown>) =>
        pick(
          () => rx.from(make()),
          () => Stream.fromPromise(make)
        );
      open(() => Promise.resolve(1))({
        ...recorder(log, 'a:'),
        next: throwing('next boom'),
      });
      open(() => Promise.reject(new Error('rejected')))(recorder(log, 'b:'));
      open(() => Promise.reject(new Error('unhandled')))({});
      open(() => Promise.resolve(1))(recorder(log, 'c:'))();
      open(() => Promise.reject(new Error('late')))(recorder(log, 'd:'))();
      log.push('sync');
      await macrotask();
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs).toEqual({
      log: ['sync', 'a:complete', 'b:error: rejected'],
      reported: ['next boom', 'unhandled'],
    });
  });
});

describe('rxjs 대조 — fromEvent', () => {
  const countingTarget = (log: unknown[]) => {
    const target = new EventTarget();
    const add = target.addEventListener.bind(target);
    const remove = target.removeEventListener.bind(target);
    target.addEventListener = (type, listener, options) => {
      log.push(`add ${type} ${JSON.stringify(options)}`);
      add(type, listener, options);
    };
    target.removeEventListener = (type, listener, options) => {
      log.push(`remove ${type} ${JSON.stringify(options)}`);
      remove(type, listener, options);
    };
    return target;
  };

  it('구독자가 던져도 리스너는 남고, 해지가 같은 options로 한 번 뗀다', async () => {
    const { rxjs, fx } = await playBoth(({ log, pick }) => {
      const target = countingTarget(log);
      const options = { capture: true };
      const leave = pick(
        () => rx.fromEvent(target, 'ping', options),
        () => Stream.fromEvent(target, 'ping', options)
      )({
        next: event => {
          log.push(event.type);
          throw new Error('listener boom');
        },
      });
      target.dispatchEvent(new Event('ping'));
      target.dispatchEvent(new Event('ping'));
      leave();
      target.dispatchEvent(new Event('ping'));
      leave();
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs).toEqual({
      log: [
        'add ping {"capture":true}',
        'ping',
        'ping',
        'remove ping {"capture":true}',
      ],
      reported: ['listener boom', 'listener boom'],
    });
  });

  it('리스너 안에서 떠나면 같은 dispatch의 뒤 값은 받지 않는다', async () => {
    const { rxjs, fx } = await playBoth(({ log, pick }) => {
      const target = countingTarget(log);
      pick(
        () => rx.fromEvent(target, 'ping').pipe(rx.take(1)),
        () => Stream.fromEvent(target, 'ping').take(1)
      )({
        next: event => {
          log.push(event.type);
          target.dispatchEvent(new Event('ping'));
        },
      });
      target.dispatchEvent(new Event('ping'));
    });
    expect(fx.log).toEqual(rxjs.log);
    expect(rxjs).toEqual({
      log: ['add ping undefined', 'ping', 'remove ping undefined'],
      reported: [],
    });
  });

  it('등록이 던지면 구독의 error다', async () => {
    const { rxjs, fx } = await playBoth(({ log, pick, attempt }) => {
      const target = new EventTarget();
      target.addEventListener = throwing('add boom');
      const open = pick(
        () => rx.fromEvent(target, 'ping'),
        () => Stream.fromEvent(target, 'ping')
      );
      attempt(() => open(recorder(log)));
    });
    expect(fx).toEqual(rxjs);
    expect(rxjs).toEqual({ log: ['error: add boom'], reported: [] });
  });
});

/** 외부 출구 셋이 같은 throw를 어디로 보내는가 — 기준은 subscribe다. */
describe('터미널의 throw 행방', () => {
  const drain = async (
    source: Stream<number, unknown, never>,
    onValue: (value: number) => void
  ) => {
    for await (const value of source.toAsyncIterable()) onValue(value);
  };

  it('toObservable은 subscribe와 같다 — 구독자의 throw를 보고하고 다음 값을 준다', async () => {
    const captured = captureUnhandled();
    try {
      const logs: unknown[][] = [];
      const listener = () => {
        const log: unknown[] = [];
        logs.push(log);
        return {
          next: (value: number) => {
            log.push(value);
            boomOn(2)(value);
          },
          complete: () => void log.push('complete'),
        };
      };
      const source = Stream.of(1, 2, 3);
      const { next, complete } = listener();
      source.subscribe({ next, terminate: complete });
      source.toObservable().subscribe(listener());
      Stream.fail('lost').toObservable().subscribe(listener());
      expect(logs).toEqual([[1, 2, 3, 'complete'], [1, 2, 3, 'complete'], []]);
      await captured.flush();
      expect(messagesOf(captured.errors)).toEqual(['boom', 'boom', 'lost']);
    } finally {
      captured.restore();
    }
  });

  it('toAsyncIterable은 소비자가 당기는 쪽이라 throw가 소비자에게 남고 상류가 끊긴다', async () => {
    const captured = captureUnhandled();
    try {
      const released: string[] = [];
      const seen: number[] = [];
      const source = Stream.fromCallback<number>(push => {
        [1, 2, 3].forEach(push);
        return () => void released.push('released');
      });
      await expect(
        drain(source, value => {
          seen.push(value);
          boomOn(2)(value);
        })
      ).rejects.toThrow('boom');
      expect(seen).toEqual([1, 2]);
      expect(released).toEqual(['released']);
      await captured.flush();
      expect(captured.errors).toEqual([]);
    } finally {
      captured.restore();
    }
  });

  it('toCallbag만 소비자의 throw로 구독을 끝내고 배달한 자리로 되던진다', async () => {
    const captured = captureUnhandled();
    try {
      const released: string[] = [];
      const seen: unknown[] = [];
      let push: (value: number) => void = () => {};
      Stream.fromCallback<number>(p => {
        push = p;
        return () => void released.push('released');
      }).toCallbag()(0, ((type: number, value: unknown) => {
        if (type === 0) return;
        seen.push([type, value]);
        throw new Error('sink boom');
      }) as never);
      expect(() => push(1)).not.toThrow(); // 콜백 소스의 이음매가 되던진 것을 거둔다
      push(2);
      expect(seen).toEqual([[1, 1]]); // 종료 신호(2)도 받지 못한다
      expect(released).toEqual(['released']);
      await captured.flush();
      expect(messagesOf(captured.errors)).toEqual(['sink boom']);
    } finally {
      captured.restore();
    }
  });
});
