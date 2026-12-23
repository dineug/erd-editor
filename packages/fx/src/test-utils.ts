import { Exit, type UnknownError } from '@/core/exit';
import {
  getUnhandledErrorHook,
  setUnhandledErrorHook,
  type UnhandledErrorHook,
} from '@/core/report';
import type { Span } from '@/core/tracer';
import { Stream } from '@/stream';
import { makeSeam } from '@/stream/_deliver';
import { operator } from '@/stream/operator';
import { noopTalkback, push, start, terminate } from '@/stream/sink-signal';
import type { Callbag } from '@/stream/source/callbag';
import type { Subject } from '@/stream/subject';
import type { Sink, Talkback } from '@/stream/types';
import { SinkSignalKind, TalkbackKind } from '@/stream/types';

/**
 * 테스트 전용 동기 수집 헬퍼(배럴 미노출). 동기 소스를 구독해 값 배열과 종료 Exit를 한 번에 반환 — 비동기면 throw.
 *
 * @example
 * ```ts
 * const { exit, values } = collect(Stream.of(1, 2, 3));
 * ```
 */
export function collect<A, E>(
  stream: Stream<A, E, never>
): {
  exit: Exit<void, E | UnknownError>;
  values: A[];
} {
  const values: A[] = [];
  let exit: Exit<void, E | UnknownError> | undefined;
  const dispose = stream.subscribe({
    next: value => values.push(value),
    terminate: e => {
      exit = e;
    },
  });
  if (exit === undefined) {
    // 비동기 스트림 — 살아있는 구독을 dispose 후 throw.
    dispose();
    throw new Error(
      'collect: 동기적으로 종료하지 않는 스트림(비동기) — subscribe를 직접 쓰세요'
    );
  }
  return { exit, values };
}

/**
 * 손수 짠 driver — Start에서 talkback을 잡아 값·Exit를 기록하고 pull/cancel을 노출한다.
 * 수요를 한 걸음씩 먹이며 관찰해야 하는 소스 테스트의 하류 역할. onPush는 값을 적기 전에
 * 불린다 — 던지면 소스의 Pull 루프를 관통한다.
 *
 * @example
 * ```ts
 * const d = drive<number, never>();
 * Stream.of(1, 2).run(makeRootEnv(), d.sink);
 * d.pull();
 * ```
 */
export function drive<A, E>(
  onPush?: (value: A) => void
): {
  sink: Sink<A, E>;
  values: A[];
  exits: Exit<void, E | UnknownError>[];
  pull: () => void;
  cancel: () => void;
} {
  const values: A[] = [];
  const exits: Exit<void, E | UnknownError>[] = [];
  let talkback: Talkback = noopTalkback;
  const sink: Sink<A, E> = signal => {
    if (signal.tag === SinkSignalKind.Start) {
      talkback = signal.talkback;
    } else if (signal.tag === SinkSignalKind.Push) {
      onPush?.(signal.value);
      values.push(signal.value);
    } else {
      exits.push(signal.exit);
    }
  };
  return {
    sink,
    values,
    exits,
    pull: () => talkback(TalkbackKind.Pull),
    cancel: () => talkback(TalkbackKind.Cancel),
  };
}

/**
 * 테스트 전용 callbag 소비자 — greet(0)에서 talkback을 잡고 data(1)·end(2)를 적는다. throwOn을 주면
 * 그 종류를 적은 뒤 message(기본 consumer boom <종류>)로 던진다. greet 전의 pull·terminate는 던진다.
 *
 * @example
 * ```ts
 * const c = callbagConsumer<number>({ throwOn: 1 });
 * Stream.of(1).toCallbag()(0, c.consumer);
 * ```
 */
export function callbagConsumer<A>(
  options: { throwOn?: 1 | 2; message?: string } = {}
): {
  consumer: Callbag<A, unknown>;
  datas: A[];
  ends: Array<{ error: unknown }>;
  pull: () => void;
  terminate: () => void;
} {
  const datas: A[] = [];
  const ends: Array<{ error: unknown }> = [];
  let talkback: ((type: number, data?: unknown) => void) | undefined;
  const send = (type: 1 | 2) => {
    if (talkback === undefined) {
      throw new Error('callbagConsumer: greet 전에는 talkback이 없다');
    }
    talkback(type);
  };
  const consumer = ((type: number, data?: unknown) => {
    if (type === 0) {
      talkback = data as (type: number, data?: unknown) => void;
      return;
    }
    if (type === 1) {
      datas.push(data as A);
    } else {
      ends.push({ error: data });
    }
    if (type === options.throwOn) {
      throw new Error(options.message ?? `consumer boom ${type}`);
    }
  }) as unknown as Callbag<A, unknown>;
  return {
    consumer,
    datas,
    ends,
    pull: () => send(1),
    terminate: () => send(2),
  };
}

/**
 * pull마다 다음 값을 push하는 손수 짠 멤버(Cancel 이후는 무응답). 값이 떨어지면 exhaust가 정한다 —
 * 'complete'는 Success로 끝내고 'hang'은 살아있는 채로 대기한다(끝나지 않음). onRelease를 주면
 * 멤버 scope에 finalizer로 달아 그 scope가 어떤 Exit으로 닫히는지 관찰한다.
 *
 * @example
 * ```ts
 * const member = scriptedMember([1, 2], { exhaust: 'complete' });
 * ```
 */
export function scriptedMember<A>(
  values: A[],
  options: {
    exhaust: 'complete' | 'hang';
    onRelease?: (exit: Exit<unknown, unknown>) => void;
  }
): Stream<A, never, never> {
  return Stream.make<A, never, never>((env, sink) => {
    if (options.onRelease) {
      env.scope.addFinalizer(options.onRelease);
    }
    let i = 0;
    let closed = false;
    const talkback: Talkback = signal => {
      if (closed) return;
      if (signal === TalkbackKind.Cancel) {
        closed = true;
        return;
      }
      if (i < values.length) {
        sink(push(values[i++]));
        return;
      }
      if (options.exhaust === 'complete') {
        closed = true;
        sink(terminate(Exit.success));
      }
    };
    sink(start(talkback));
  });
}

/**
 * 테스트 전용 — 전역 미처리 오류 훅을 수집기로 바꾼다. 보고는 마이크로태스크에서 닿으니 단정 전에 flush를 기다리고
 * 끝나면 restore한다(멱등). 중첩은 나중에 연 것부터 restore해야 하고 어긋나면 restore가 던진다.
 *
 * @example
 * ```ts
 * const captured = captureUnhandled();
 * Stream.fail('lost').subscribe({});
 * await captured.flush();
 * expect(captured.errors).toEqual(['lost']);
 * captured.restore();
 * ```
 */
export function captureUnhandled(): {
  readonly errors: unknown[];
  flush(): Promise<void>;
  restore(): void;
} {
  const errors: unknown[] = [];
  const collector: UnhandledErrorHook = error => {
    errors.push(error);
  };
  const restoreHook = setUnhandledErrorHook(collector);
  let restored = false;
  return {
    errors,
    async flush() {
      // 보고 job은 report 호출 시점에 큐잉된다 — 두 턴이면 then 두 겹 안에서 부른 보고까지 닿는다.
      await Promise.resolve();
      await Promise.resolve();
    },
    restore() {
      if (restored) return;
      if (getUnhandledErrorHook() !== collector) {
        throw new Error(
          'captureUnhandled: LIFO가 아닌 restore — 나중에 연 캡처나 훅을 먼저 되돌린다'
        );
      }
      restored = true;
      restoreHook();
    },
  };
}

/**
 * 테스트 전용 — Node의 unhandledRejection 이유를 모은다. 처리자 없는 거절은 매크로태스크 경계 뒤에
 * 판정되므로 setTimeout 0을 한 번 기다린 뒤 단정하고, 끝나면 restore로 리스너를 뗀다(멱등).
 *
 * @example
 * ```ts
 * const unhandled = captureRejections();
 * await new Promise(resolve => setTimeout(resolve, 0));
 * expect(unhandled.rejections).toEqual([]);
 * unhandled.restore();
 * ```
 */
export function captureRejections(): {
  readonly rejections: unknown[];
  restore(): void;
} {
  const rejections: unknown[] = [];
  const listener = (reason: unknown) => {
    rejections.push(reason);
  };
  process.on('unhandledRejection', listener);
  let restored = false;
  return {
    rejections,
    restore() {
      if (restored) return;
      restored = true;
      process.off('unhandledRejection', listener);
    },
  };
}

/**
 * 테스트 전용 — 오류 하나를 비교용 표기로 접는다. Error는 message로, 그 밖의 값은 그대로 둔다.
 *
 * @example
 * ```ts
 * expect(messageOf(new Error('boom'))).toBe('boom');
 * ```
 */
export function messageOf(error: unknown): unknown {
  return error instanceof Error ? error.message : error;
}

/**
 * 테스트 전용 — 보고된 값마다 messageOf를 적용한다. 소비자 throw는 매번 새 Error라 동일성 대신 메시지로 단정한다.
 *
 * @example
 * ```ts
 * expect(messagesOf(captured.errors)).toEqual(['cancel boom']);
 * ```
 */
export function messagesOf(errors: readonly unknown[]): unknown[] {
  return errors.map(messageOf);
}

/**
 * 테스트 전용 — Subject에 붙은 구독 수를 세는 뷰. Start로 붙고 Cancel로 떨어진다. env를 쓰지 않아
 * scope 해제로는 끊기지 않으니(Subject와 같다) 구독을 놓는 것은 Cancel뿐이다.
 *
 * @example
 * ```ts
 * const { hub, counter } = countedHub(Subject.make<number>());
 * ```
 */
export function countedHub(subj: Subject<number, never>): {
  hub: Stream<number, never, never>;
  counter: { subscribers: number };
} {
  const counter = { subscribers: 0 };
  const hub = Stream.make<number, never, never>((env, sink) => {
    subj.run(env, signal => {
      if (signal.tag !== SinkSignalKind.Start) {
        sink(signal);
        return;
      }
      counter.subscribers += 1;
      const upstream = signal.talkback;
      sink(
        start(talkback => {
          if (talkback === TalkbackKind.Cancel) {
            counter.subscribers -= 1;
          }
          upstream(talkback);
        })
      );
    });
  });
  return { hub, counter };
}

/**
 * 테스트 전용 — 값 하나를 낸 뒤 Interrupt로 끝나는 저작 operator 파이프라인. 공개 ctx.terminate
 * 표면으로 닿는 스트림 주도 Interrupt의 표본이다. cold라 테스트끼리 같이 써도 구독마다 독립이다.
 *
 * @example
 * ```ts
 * const it = interruptAfterOne.toAsyncIterable();
 * ```
 */
export const interruptAfterOne = Stream.of(1, 2, 3).pipe(
  operator<number, number>(ctx => {
    ctx.subscribe({
      mode: 'passthrough',
      next: value => {
        ctx.push(value);
        ctx.terminate(Exit.interrupt);
      },
    });
  })
);

/**
 * 테스트 전용 — Pull마다 0부터 값 하나를 내고 count개 뒤 Success로 끝나는 상류. delay를 주면 손수 짠
 * setTimeout으로 늦게 내므로 하류 throw가 이음매 없이 타이머를 빠져나간다. failFirstPull이면 첫 Pull만
 * 값 없이 던진다.
 *
 * @example
 * ```ts
 * const src = pullCounter(3, { failFirstPull: true });
 * ```
 */
export function pullCounter(
  count: number,
  options: { failFirstPull?: boolean; delay?: number } = {}
): { stream: Stream<number, never, never>; pulls: () => number } {
  let pulls = 0;
  const stream = Stream.make<number, never, never>((_env, sink) => {
    let next = 0;
    let closed = false;
    const answer = () => {
      if (closed) return;
      if (next < count) {
        sink(push(next++));
        return;
      }
      closed = true;
      sink(terminate(Exit.success));
    };
    sink(
      start(signal => {
        if (closed) return;
        if (signal === TalkbackKind.Cancel) {
          closed = true;
          return;
        }
        pulls += 1;
        if (options.failFirstPull === true && pulls === 1) {
          throw new Error('pull boom');
        }
        if (options.delay === undefined) {
          answer();
          return;
        }
        setTimeout(answer, options.delay);
      })
    );
  });
  return { stream, pulls: () => pulls };
}

/**
 * 테스트 전용 — Failure(UnknownError)에 실린 원래 throw 값을 꺼낸다. 다른 Exit이거나 undefined면
 * undefined다. 원인의 동일성은 toBe로 단정한다.
 *
 * @example
 * ```ts
 * expect(defectOf(d.exits[0])).toBe(boom);
 * ```
 */
export function defectOf(exit: Exit<unknown, unknown> | undefined): unknown {
  return exit !== undefined &&
    Exit.isFailure(exit) &&
    Exit.isUnknownError(exit.error)
    ? exit.error.defect
    : undefined;
}

/**
 * 테스트 전용 — 종료 Exit를 단정용 문자열로 접는다. Success·Interrupt는 태그 그대로, UnknownError는
 * Failure:UE(defect 메시지), 타입드 오류는 Failure:(String 값)이다.
 *
 * @example
 * ```ts
 * expect(describeExit(Exit.fail('domain'))).toBe('Failure:domain');
 * ```
 */
export function describeExit(exit: Exit<unknown, unknown>): string {
  if (!Exit.isFailure(exit)) return exit._tag;
  const error: unknown = exit.error;
  if (!Exit.isUnknownError(error)) return `Failure:${String(error)}`;
  const { defect } = error;
  return `Failure:UE(${defect instanceof Error ? defect.message : String(defect)})`;
}

/**
 * 테스트 전용 — raw 신호를 차례로 적는 sink. log에는 Start·Push:값·Terminate:describeExit를, exits에는 종료 Exit를
 * 남긴다. throwOn 신호에서는 적은 뒤 message로 던지고, hooks의 onStart·onPush는 적은 뒤 불려 배달 안에서 하류의
 * Pull·Cancel·throw를 흉내 낸다.
 *
 * @example
 * ```ts
 * const r = recordSignals<number>('Push');
 * Stream.of(1).run(makeRootEnv(), r.sink);
 * expect(() => r.pull()).toThrow('raw-boom');
 * ```
 */
export function recordSignals<A, E = UnknownError>(
  throwOn?: 'Start' | 'Push',
  message = 'raw-boom',
  hooks: {
    onStart?: (talkback: Talkback) => void;
    onPush?: (value: A, talkback: Talkback) => void;
  } = {}
): {
  sink: Sink<A, E>;
  log: string[];
  exits: Array<Exit<void, E | UnknownError>>;
  pull: () => void;
  cancel: () => void;
} {
  const log: string[] = [];
  const exits: Array<Exit<void, E | UnknownError>> = [];
  let talkback: Talkback = noopTalkback;
  const sink: Sink<A, E> = signal => {
    if (signal.tag === SinkSignalKind.Start) {
      talkback = signal.talkback;
      log.push('Start');
      hooks.onStart?.(talkback);
      if (throwOn === 'Start') throw new Error(message);
      return;
    }
    if (signal.tag === SinkSignalKind.Push) {
      log.push(`Push:${String(signal.value)}`);
      hooks.onPush?.(signal.value, talkback);
      if (throwOn === 'Push') throw new Error(message);
      return;
    }
    exits.push(signal.exit);
    log.push(`Terminate:${describeExit(signal.exit)}`);
  };
  return {
    sink,
    log,
    exits,
    pull: () => talkback(TalkbackKind.Pull),
    cancel: () => talkback(TalkbackKind.Cancel),
  };
}

/**
 * 테스트 전용 — drive와 같되 push 회차 throwAt에서 값을 적은 뒤 한 번 던진다. pull은 관통 throw를
 * 삼키지 않고 thrown에 메시지를 적는다.
 *
 * @example
 * ```ts
 * const d = throwingDrive<number, never>(2);
 * ```
 */
export function throwingDrive<A, E>(
  throwAt: number
): {
  sink: Sink<A, E>;
  values: A[];
  exits: Array<Exit<void, E | UnknownError>>;
  thrown: string[];
  pull: () => void;
} {
  const values: A[] = [];
  const exits: Array<Exit<void, E | UnknownError>> = [];
  const thrown: string[] = [];
  let talkback: Talkback = noopTalkback;
  const sink: Sink<A, E> = signal => {
    if (signal.tag === SinkSignalKind.Start) {
      talkback = signal.talkback;
      return;
    }
    if (signal.tag === SinkSignalKind.Push) {
      values.push(signal.value);
      if (values.length === throwAt) throw new Error('sink boom');
      return;
    }
    exits.push(signal.exit);
  };
  return {
    sink,
    values,
    exits,
    thrown,
    pull: () => {
      try {
        talkback(TalkbackKind.Pull);
      } catch (error) {
        thrown.push((error as Error).message);
      }
    },
  };
}

/**
 * 테스트 전용 — 구독할 때 동기로 던지는 inner. Start 전 run 결함의 표본이다.
 *
 * @example
 * ```ts
 * collect(Stream.of(1).flatMap(() => runBoom(boom)));
 * ```
 */
export const runBoom = (boom: Error): Stream<number, never, never> =>
  Stream.make<number, never, never>(() => {
    throw boom;
  });

/**
 * 테스트 전용 — next()가 던지는 iterable. Start 뒤 Pull 결함의 표본이다.
 *
 * @example
 * ```ts
 * Stream.fromIterable(throwingIterable(boom));
 * ```
 */
export const throwingIterable = (boom: Error): Iterable<number> => ({
  [Symbol.iterator]: () => ({
    next: () => {
      throw boom;
    },
  }),
});

/**
 * 테스트 전용 — 첫 Pull에서 날것으로 던지는 소스. 소스 연산자가 Failure로 접지 않는, Start 뒤 관통 throw의 표본이다.
 *
 * @example
 * ```ts
 * Stream.of(1).flatMap(() => throwOnPull(boom));
 * ```
 */
export const throwOnPull = (boom: Error): Stream<number, never, never> =>
  Stream.make<number, never, never>((_env, sink) => {
    sink(
      start(signal => {
        if (signal === TalkbackKind.Pull) throw boom;
      })
    );
  });

/**
 * 테스트 전용 — 저자 콜백이 돌려준 inner가 Start 전(run)·뒤(Pull)에 던지는 두 갈래의 it.each 표다.
 *
 * @example
 * ```ts
 * it.each(defectiveInners)('%s 결함', (_where, inner) => {});
 * ```
 */
export const defectiveInners = [
  ['run', runBoom],
  ['Pull', throwOnPull],
] as const;

/**
 * 테스트 전용 — subscribe로 값과 종료 Exit를 모으고 dispose를 돌려준다(lockstep auto-pull).
 * 비동기 스트림을 타이머와 함께 관찰할 때 쓴다.
 *
 * @example
 * ```ts
 * const o = observe(m.stream.delay(100));
 * ```
 */
export function observe<A, E>(
  stream: Stream<A, E, never>
): {
  values: A[];
  readonly exit: Exit<void, E> | undefined;
  dispose: () => void;
} {
  const values: A[] = [];
  let exit: Exit<void, E> | undefined;
  const dispose = stream.subscribe({
    next: v => {
      values.push(v);
    },
    terminate: e => {
      exit = e as Exit<void, E>;
    },
  });
  return {
    values,
    get exit() {
      return exit;
    },
    dispose,
  };
}

/**
 * 테스트 전용 — pull은 무시하고 push·end·fail로 직접 구동하는 수동 소스(listenable 흉내). Cancel
 * 뒤에는 스스로 아무것도 보내지 않으며 closed로 그것을 본다.
 *
 * @example
 * ```ts
 * const m = manualSource<number, string>();
 * m.push(1);
 * ```
 */
export function manualSource<A, E = never>(): {
  stream: Stream<A, E, never>;
  push: (value: A) => void;
  end: () => void;
  fail: (error: E) => void;
  readonly closed: boolean;
} {
  let sink: Sink<A, E> = () => {};
  let closed = false;
  const stream = Stream.make<A, E, never>((_env, s) => {
    sink = s;
    s(
      start((signal: TalkbackKind) => {
        if (signal === TalkbackKind.Cancel) {
          closed = true;
        }
      })
    );
  });
  return {
    stream,
    push: (v: A) => {
      if (!closed) {
        sink(push(v));
      }
    },
    end: () => {
      if (!closed) {
        sink(terminate(Exit.success));
      }
    },
    fail: (e: E) => {
      if (!closed) {
        sink(terminate(Exit.fail(e)));
      }
    },
    get closed() {
      return closed;
    },
  };
}

/**
 * 테스트 전용 — Pull마다 0, 1, 2…를 동기로 내는 무한 소스. Cancel 뒤 Pull에는 응답하지 않고,
 * onCancel을 한 번 부른다.
 *
 * @example
 * ```ts
 * collect(naturals().take(3));
 * ```
 */
export const naturals = (onCancel?: () => void): Stream<number, never, never> =>
  Stream.make<number, never, never>((_env, sink) => {
    let i = 0;
    let closed = false;
    const talkback: Talkback = signal => {
      if (closed) return;
      if (signal === TalkbackKind.Cancel) {
        closed = true;
        onCancel?.();
        return;
      }
      sink(push(i++));
    };
    sink(start(talkback));
  });

/**
 * 테스트 전용 — 첫 Pull 한 번에 values를 모두 밀고 곧바로 exit로 끝나는 상류. 수요보다 많이 미는
 * 상류의 표본이다. 둘째 Pull부터는 응답하지 않고 Cancel을 보지 않는다.
 *
 * @example
 * ```ts
 * collect(burstThen([1, 2], Exit.fail('boom')).filter(x => x > 0));
 * ```
 */
export const burstThen = <A, E = never>(
  values: readonly A[],
  exit: Exit<void, E>
): Stream<A, E, never> =>
  Stream.make<A, E, never>((_env, sink) => {
    let pulled = false;
    sink(
      start(signal => {
        if (signal !== TalkbackKind.Pull || pulled) return;
        pulled = true;
        for (const value of values) {
          sink(push(value));
        }
        sink(terminate(exit));
      })
    );
  });

/**
 * 테스트 전용 — run에 받은 scope가 닫힐 때 그 Exit 태그를 released에 적는다. 정산이 터미널까지
 * 닿았는지 본다.
 *
 * @example
 * ```ts
 * const released: string[] = [];
 * collect(watchRelease(Stream.of(1), released));
 * ```
 */
export const watchRelease = <A, E>(
  stream: Stream<A, E, never>,
  released: string[]
): Stream<A, E, never> =>
  Stream.make<A, E, never>((env, sink) => {
    env.scope.addFinalizer(exit => {
      released.push(exit._tag);
    });
    stream.run(env, sink);
  });

/**
 * 테스트 전용 — act를 돌려 던진 값을 그대로 돌려준다. 던지지 않으면 표식 문자열 'did not throw'를
 * 돌려준다. Error가 아닌 값을 던지는 자리도 재도록 던진 값의 동일성을 toBe로 잰다.
 *
 * @example
 * ```ts
 * expect(thrownBy(() => Runtime.make(badLayer))).toBe('typed-error');
 * ```
 */
export function thrownBy(act: () => unknown): unknown {
  try {
    act();
  } catch (error) {
    return error;
  }
  return 'did not throw';
}

/**
 * Span 필수 표면의 기본값 — 테스트 tracer는 자기가 관측할 훅(end·addPush)만 덧댄다.
 * traceId는 부모에서 물려받고(트리 한 그루), 없으면 id로 새 트레이스를 연다.
 */
export const fakeSpan = (
  name: string,
  parent: Span | undefined,
  id: number
): Span => ({
  name,
  traceId: parent ? parent.traceId : `trace-${id}`,
  spanId: `span-${id}`,
  parent,
  kind: 'internal',
  status: { _tag: 'Started', startTime: 0 },
  attributes: new Map(),
  links: [],
  events: [],
  setAttribute() {},
  addLink() {},
  addEvent() {},
  end() {},
});

/**
 * 테스트 전용 — finalizer를 등록하고 스스로는 끝나지 않는 멤버. Cancel을 seen.cancelled에, 해제를
 * seen.released에 적고 x가 throwOn이면 Cancel에서 'cancel boom'을 던진다.
 *
 * @example
 * ```ts
 * const seen = { cancelled: [] as number[], released: [] as number[] };
 * Stream.combine(cancelThrowingMember(1, seen, 1), cancelThrowingMember(2, seen, 1));
 * ```
 */
export function cancelThrowingMember(
  x: number,
  seen: { cancelled: number[]; released: number[] },
  throwOn: number
): Stream<number, never, never> {
  return Stream.make<number, never, never>((env, sink) => {
    env.scope.addFinalizer(() => seen.released.push(x));
    sink(
      start((signal: TalkbackKind) => {
        if (signal !== TalkbackKind.Cancel) return;
        seen.cancelled.push(x);
        if (x === throwOn) throw new Error('cancel boom');
      })
    );
  });
}

/**
 * 테스트 전용 — target의 type 이벤트를 도착 즉시 내는 listenable 소스. run에 리스너를 달고 Cancel·scope
 * 해제에 떼며, 이미 닫힌 scope면 달지 않는다. EventTarget·Event만 쓴다.
 *
 * @example
 * ```ts
 * listenerSource(target, 'x').map(() => 0);
 * ```
 */
export function listenerSource(
  target: EventTarget,
  type: string
): Stream<Event, never, never> {
  return Stream.make<Event, never, never>((env, sink) => {
    const seam = makeSeam<Event, never>(sink);
    const onEvent = (event: Event) => seam.push(event);
    const release = () => {
      seam.close();
      target.removeEventListener(type, onEvent);
    };
    sink(
      start((signal: TalkbackKind) => {
        if (signal === TalkbackKind.Cancel) {
          release();
        }
      })
    );
    if (seam.closed) return;
    env.scope.addFinalizer(release);
    if (seam.closed) return;
    target.addEventListener(type, onEvent);
  });
}
