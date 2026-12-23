import { afterEach, describe, expect, it } from 'vite-plus/test';

import { createContext, createReference } from '@/core/context';
import { makeRootEnv } from '@/core/env';
import { Exit } from '@/core/exit';
import { noOpSpan, type Span, type Tracer, TracerRef } from '@/core/tracer';
import { Effect } from '@/effect';
import { Layer } from '@/layer';
import { Stream } from '@/stream';
import { push, start, terminate } from '@/stream/sink-signal';
import { Subject } from '@/stream/subject';
import {
  type Sink,
  type Source,
  type Talkback,
  TalkbackKind,
} from '@/stream/types';
import {
  captureUnhandled,
  collect,
  describeExit,
  fakeSpan,
  messagesOf,
  throwingDrive,
} from '@/test-utils';

const captured: Array<ReturnType<typeof captureUnhandled>> = [];
const capture = () => {
  const c = captureUnhandled();
  captured.push(c);
  return c;
};
afterEach(() => {
  for (const c of captured.splice(0).reverse()) c.restore();
});

interface RecSpan extends Span {
  readonly children: RecSpan[];
  ended: boolean;
  endExit?: Exit<unknown, unknown>;
}

const makeRecordingTracer = () => {
  const roots: RecSpan[] = [];
  let n = 0;
  const tracer: Tracer = {
    startSpan(name, parent, options) {
      const span: RecSpan = {
        ...fakeSpan(name, parent, ++n),
        kind: options?.kind ?? 'internal',
        children: [],
        ended: false,
        end(exit) {
          span.ended = true;
          span.endExit = exit;
        },
      };
      if (parent) {
        (parent as RecSpan).children.push(span);
      } else {
        roots.push(span);
      }
      return span;
    },
  };
  return { tracer, roots };
};

describe('관찰성', () => {
  it('withSpan은 타입·값을 바꾸지 않는다(투명)', () => {
    const stream: Stream<number, never, never> = Stream.of(1, 2, 3).withSpan(
      'x'
    );
    const { values, exit } = collect(stream);
    expect(values).toEqual([1, 2, 3]);
    expect(Exit.isSuccess(exit)).toBe(true);
  });

  it('중첩 withSpan은 per-subscription span tree를 만든다', () => {
    const { tracer, roots } = makeRecordingTracer();
    const program = Stream.of(1, 2, 3)
      .map((x: number) => x * 2)
      .withSpan('inner')
      .withSpan('outer');
    program.pipe(TracerRef.provide(tracer)).subscribe({});

    expect(roots.map(s => s.name)).toEqual(['outer']);
    expect(roots[0].children.map(s => s.name)).toEqual(['inner']);
    expect(roots[0].ended).toBe(true);
    expect(Exit.isSuccess(roots[0].endExit as Exit<unknown, unknown>)).toBe(
      true
    );
    expect(roots[0].children[0].ended).toBe(true);
  });

  it('noOpTracer(기본)에서도 정상 동작한다(zero-cost)', () => {
    const { values } = collect(Stream.of(1).withSpan('a').withSpan('b'));
    expect(values).toEqual([1]);
  });

  it('TracerRef.provide는 A/E/R을 바꾸지 않는다(투명)', () => {
    const { tracer, roots } = makeRecordingTracer();
    const base: Stream<number, never, never> = Stream.of(1, 2, 3).withSpan('x');
    // 타입 투명: provide 전후 동일 타입(R=never 유지)으로 대입된다.
    const provided: Stream<number, never, never> = base.pipe(
      TracerRef.provide(tracer)
    );
    provided.subscribe({});
    provided.subscribe({});
    // 두 구독 모두 주입한 tracer로 'x' span을 기록한다(기본 noOp 아님).
    expect(roots.map(s => s.name)).toEqual(['x', 'x']);
  });

  it('Effect 체인 메서드(.withSpan)가 Stream처럼 동작한다', () => {
    const { tracer, roots } = makeRecordingTracer();
    // Stream과 동형의 메서드 체인 — .pipe(Effect.withSpan(...)) 없이 바로 호출.
    const leaf = Effect.succeed(1).withSpan('leaf');
    const root = Effect.gen(function* () {
      return yield* leaf;
    }).withSpan('root');
    const exit = Effect.run(root.pipe(TracerRef.provide(tracer)));

    expect(Exit.isSuccess(exit)).toBe(true);
    expect(roots.map(s => s.name)).toEqual(['root']);
    expect((roots[0] as RecSpan).children.map(s => s.name)).toEqual(['leaf']);
  });

  it('co/Effect에도 withSpan이 .pipe로 적용된다(span tree, 타입 투명)', () => {
    const { tracer, roots } = makeRecordingTracer();
    const program = Effect.gen(function* () {
      const a = yield* Effect.succeed(20);
      return a + 1;
    }).withSpan('effect');
    const exit = Effect.run(program.pipe(TracerRef.provide(tracer)));
    expect(Exit.isSuccess(exit)).toBe(true);
    if (Exit.isSuccess(exit)) {
      expect(exit.value).toBe(21);
    }
    expect(roots.map(s => s.name)).toEqual(['effect']);
    expect(roots[0].ended).toBe(true);
  });
});

describe('관찰성 — withSpan 값 흐름 탭(addPush)', () => {
  // addPush를 구현해 하향 Push 값을 (span 이름과 함께) 기록하는 tracer.
  const makePushRecordingTracer = () => {
    const pushes: Array<{ name: string; value: unknown }> = [];
    let n = 0;
    const tracer: Tracer = {
      startSpan(name, parent) {
        return {
          ...fakeSpan(name, parent, ++n),
          addPush(value) {
            pushes.push({ name, value });
          },
        };
      },
    };
    return { tracer, pushes };
  };

  it('하향 Push 값마다 span.addPush를 호출한다', () => {
    const { tracer, pushes } = makePushRecordingTracer();
    Stream.of(1, 2, 3)
      .withSpan('s')
      .pipe(TracerRef.provide(tracer))
      .subscribe({});
    expect(pushes).toEqual([
      { name: 's', value: 1 },
      { name: 's', value: 2 },
      { name: 's', value: 3 },
    ]);
  });

  it('중첩 withSpan은 각 레이어에서 (변환 전/후) 값을 탭한다', () => {
    const { tracer, pushes } = makePushRecordingTracer();
    // inner(소스 근접)는 원본 값, outer(바깥)는 map 변환 후 값을 본다.
    const program = Stream.of(1, 2)
      .withSpan('inner')
      .map((x: number) => x * 10)
      .withSpan('outer');
    program.pipe(TracerRef.provide(tracer)).subscribe({});
    expect(pushes.filter(p => p.name === 'inner').map(p => p.value)).toEqual([
      1, 2,
    ]);
    expect(pushes.filter(p => p.name === 'outer').map(p => p.value)).toEqual([
      10, 20,
    ]);
  });

  it('addPush 미구현 span(기본 noOp)은 값을 그대로 흘린다(값 투명)', () => {
    const { values, exit } = collect(Stream.of(1, 2, 3).withSpan('a'));
    expect(values).toEqual([1, 2, 3]);
    expect(Exit.isSuccess(exit)).toBe(true);
  });

  it('addPush가 던져도 값 흐름은 살아 있고 결함은 값마다 훅으로 보고된다', async () => {
    const reported = capture();
    const tracer: Tracer = {
      startSpan(name, parent) {
        return {
          ...fakeSpan(name, parent, 1),
          addPush() {
            throw new Error('tracer-bug');
          },
        };
      },
    };
    const { values, exit } = collect(
      Stream.of(1, 2, 3).withSpan('x').pipe(TracerRef.provide(tracer))
    );

    // 무방비면 값 0개에 Failure(UnknownError: tracer-bug)로 끝난다.
    expect(values).toEqual([1, 2, 3]);
    expect(Exit.isSuccess(exit)).toBe(true);
    await reported.flush();
    expect(reported.errors.map(e => (e as Error).message)).toEqual([
      'tracer-bug',
      'tracer-bug',
      'tracer-bug',
    ]);
  });

  it('Effect 축의 end가 던져도 답은 안 바뀐다 — Stream 축(scope 격리)과 대칭이고 둘 다 보고한다', async () => {
    const reported = capture();
    const tracer: Tracer = {
      startSpan(name, parent) {
        return {
          ...fakeSpan(name, parent, 1),
          end() {
            throw new Error('tracer-bug');
          },
        };
      },
    };
    const provided = TracerRef.provide(tracer);
    // 성공 축 — 무방비면 성공한 Effect가 Failure(UnknownError)로 뒤집힌다.
    expect(Effect.run(Effect.succeed(1).withSpan('x').pipe(provided))).toEqual({
      _tag: 'Success',
      value: 1,
    });
    // 실패 축 — 무방비면 선언된 Fail(E)이 정리 실패로 갈린다.
    expect(
      Effect.run(Effect.fail('boom').withSpan('x').pipe(provided))
    ).toEqual({ _tag: 'Failure', error: 'boom' });
    // 같은 tracer로 Stream 축도 Success다 — scope runFinalizer가 end의 throw를 격리하고 보고한다.
    expect(
      Exit.isSuccess(collect(Stream.of(1).withSpan('x').pipe(provided)).exit)
    ).toBe(true);
    await reported.flush();
    // Effect 성공·실패 축은 endSpan이, Stream 축은 scope finalizer가 각각 보고한다.
    expect(reported.errors.map(e => (e as Error).message)).toEqual([
      'tracer-bug',
      'tracer-bug',
      'tracer-bug',
    ]);
  });

  it('startSpan이 던져도 두 축의 실행은 그대로다 — 관측만 사라지고 결함은 보고된다', async () => {
    const reported = capture();
    const tracer: Tracer = {
      startSpan() {
        throw new Error('tracer down');
      },
    };
    const provided = TracerRef.provide(tracer);

    // 무방비면 성공할 Effect가 Failure(UnknownError: tracer down)로 뒤집힌다.
    expect(Effect.run(Effect.succeed(1).withSpan('x').pipe(provided))).toEqual({
      _tag: 'Success',
      value: 1,
    });
    const { values, exit } = collect(
      Stream.of(1, 2, 3).withSpan('x').pipe(provided)
    );
    expect(values).toEqual([1, 2, 3]);
    expect(Exit.isSuccess(exit)).toBe(true);

    // 폴백은 withSpan이 늘 시딩한다고 약속한 noOpSpan이라 본문은 ?. 없이 쓴다.
    const seen = Effect.run(
      Effect.gen(function* () {
        return yield* Effect.currentSpan;
      })
        .withSpan('x')
        .pipe(provided)
    );
    expect(Exit.isSuccess(seen) && seen.value).toBe(noOpSpan);
    await reported.flush();
    expect(reported.errors.map(e => (e as Error).message)).toEqual([
      'tracer down',
      'tracer down',
      'tracer down',
    ]);
  });

  it('startSpan이 Span이 아닌 값을 돌려주면 두 축 모두 noOpSpan으로 폴백하고 보고한다', async () => {
    const reported = capture();
    for (const bad of [null, undefined, {}]) {
      const provided = TracerRef.provide({
        startSpan: () => bad as unknown as Span,
      });
      const { values, exit } = collect(
        Stream.of(1, 2).withSpan('x').pipe(provided)
      );
      expect(values).toEqual([1, 2]);
      expect(Exit.isSuccess(exit)).toBe(true);
      const seen = Effect.run(
        Effect.gen(function* () {
          return yield* Effect.currentSpan;
        })
          .withSpan('x')
          .pipe(provided)
      );
      expect(Exit.isSuccess(seen) && seen.value).toBe(noOpSpan);
    }
    await reported.flush();
    expect(reported.errors).toHaveLength(6);
    expect(reported.errors.every(e => e instanceof TypeError)).toBe(true);
  });

  it('반환된 Span의 end 게터가 던져도 두 축의 실행은 그대로이고 폴백한 결함은 보고한다', async () => {
    const reported = capture();
    const provided = TracerRef.provide({
      startSpan(name, parent) {
        return {
          ...fakeSpan(name, parent, 1),
          get end(): (exit?: Exit<unknown, unknown>) => void {
            throw new Error('end getter boom');
          },
        };
      },
    });
    const { values, exit } = collect(
      Stream.of(1, 2).withSpan('x').pipe(provided)
    );
    expect(values).toEqual([1, 2]);
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(Effect.run(Effect.succeed(1).withSpan('x').pipe(provided))).toEqual({
      _tag: 'Success',
      value: 1,
    });
    await reported.flush();
    expect(reported.errors.map(e => (e as Error).message)).toEqual([
      'end getter boom',
      'end getter boom',
    ]);
  });

  it('addPush 접근이 던지면 탭 없이 값을 흘리고 구독마다 한 번 보고한다', async () => {
    const reported = capture();
    const tracer: Tracer = {
      startSpan(name, parent) {
        return {
          ...fakeSpan(name, parent, 1),
          get addPush(): ((value: unknown) => void) | undefined {
            throw new Error('getter boom');
          },
        };
      },
    };
    const { values, exit } = collect(
      Stream.of(1, 2, 3).withSpan('x').pipe(TracerRef.provide(tracer))
    );
    expect(values).toEqual([1, 2, 3]);
    expect(Exit.isSuccess(exit)).toBe(true);
    await reported.flush();
    expect(reported.errors.map(e => (e as Error).message)).toEqual([
      'getter boom',
    ]);
  });

  it('비동기 프레임의 inner withSpan이 Span 아닌 값을 받아도 구독은 값을 내고 끝난다', async () => {
    const reported = capture();
    const exits: Array<Exit<void, unknown>> = [];
    const values: number[] = [];
    Stream.fromPromise(() => Promise.resolve(1))
      .flatMap(() => Stream.of(10).withSpan('inner'))
      .pipe(TracerRef.provide({ startSpan: () => null as unknown as Span }))
      .subscribe({ next: v => values.push(v), terminate: e => exits.push(e) });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(values).toEqual([10]);
    expect(exits.map(e => e._tag)).toEqual(['Success']);
    await reported.flush();
    expect(reported.errors).toHaveLength(1);
    expect(reported.errors[0]).toBeInstanceOf(TypeError);
  });
});

describe('관찰성 — catch 앞의 span', () => {
  const makeLogTracer = (log: string[]): Tracer => ({
    startSpan(name, parent) {
      log.push(`start:${name}`);
      return {
        ...fakeSpan(name, parent, 1),
        end(exit) {
          log.push(`end:${name}:${exit?._tag}`);
        },
      };
    },
  });

  it('catchAll 앞에서 실패한 span은 handler 구독 전에 Failure로 끝난다', async () => {
    const log: string[] = [];
    Stream.fromPromise(() => Promise.reject(new Error('load-failed')))
      .withSpan('load')
      .catchAll(() => {
        log.push('handler');
        return Stream.of('fallback');
      })
      .pipe(TracerRef.provide(makeLogTracer(log)))
      .subscribe({
        next: v => log.push(`next:${v}`),
        terminate: e => log.push(`terminate:${e._tag}`),
      });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(log).toEqual([
      'start:load',
      'end:load:Failure',
      'handler',
      'next:fallback',
      'terminate:Success',
    ]);
  });

  it('catchAll 재귀 재시도의 시도별 span은 다음 시도 전에 각자 Failure로 끝난다', () => {
    const log: string[] = [];
    let attempt = 0;
    const retry = (): Stream<string, string, never> => {
      attempt += 1;
      const name = `attempt-${attempt}`;
      const body = attempt < 3 ? Stream.fail('net') : Stream.of('ok');
      return body.withSpan(name).catchAll(() => retry());
    };
    collect(retry().pipe(TracerRef.provide(makeLogTracer(log))));
    expect(log).toEqual([
      'start:attempt-1',
      'end:attempt-1:Failure',
      'start:attempt-2',
      'end:attempt-2:Failure',
      'start:attempt-3',
      'end:attempt-3:Success',
    ]);
  });
});

describe('관찰성 — withSpan sink 래핑 게이트(zero-cost 기전)', () => {
  // sink 신원 프로브 — withSpan이 wrapped source에 넘긴 sink(innerSink)가
  // 하향 sink(downSink)와 동일 참조인지로 "래핑 여부"를 직접 검사한다.
  const probe = () => {
    let downSink: Sink<number, never> | undefined;
    let innerSink: Sink<number, never> | undefined;
    // withSpan output을 감싸 자신이 받은(=하향) sink를 캡처하는 투명 operator.
    const tagOuter =
      (source: Source<number, never, never>): Source<number, never, never> =>
      (env, sink) => {
        downSink = sink;
        source(env, sink);
      };
    // withSpan이 넘겨준 sink를 캡처하고 즉시 종료하는 소스.
    const innerSource: Source<number, never, never> = (_env, sink) => {
      innerSink = sink;
      const talkback: Talkback = signal => {
        if (signal === TalkbackKind.Pull) {
          sink(terminate(Exit.success));
        }
      };
      sink(start(talkback));
    };
    return {
      run: (tracer?: Tracer) => {
        let stream = Stream.make<number, never, never>(innerSource)
          .withSpan('x')
          .pipe(tagOuter);
        if (tracer) {
          stream = stream.pipe(TracerRef.provide(tracer));
        }
        stream.subscribe({});
      },
      get downSink() {
        return downSink;
      },
      get innerSink() {
        return innerSink;
      },
    };
  };

  it('addPush 미구현(noOp)이면 sink를 래핑하지 않는다(동일 참조 통과)', () => {
    const p = probe();
    p.run(); // 기본 noOpTracer span → addPush 없음
    expect(p.downSink).toBeTypeOf('function');
    expect(p.innerSink).toBe(p.downSink);
  });

  it('addPush 구현 span이면 sink를 래핑한다(다른 참조)', () => {
    const pushTracer: Tracer = {
      startSpan(name, parent) {
        return { ...fakeSpan(name, parent, 1), addPush() {} };
      },
    };
    const p = probe();
    p.run(pushTracer);
    expect(p.innerSink).not.toBe(p.downSink);
    expect(p.innerSink).toBeTypeOf('function');
  });

  it('addPush 없이 enter·leave 짝만 구현한 span이어도 sink를 래핑한다', () => {
    const p = probe();
    p.run({
      startSpan(name, parent) {
        return { ...fakeSpan(name, parent, 1), enter() {}, leave() {} };
      },
    });
    expect(p.innerSink).not.toBe(p.downSink);
    expect(p.innerSink).toBeTypeOf('function');
  });

  it('enter·leave 가운데 하나만 있으면 sink를 래핑하지 않는다', () => {
    for (const member of [{ enter() {} }, { leave() {} }]) {
      const p = probe();
      p.run({
        startSpan(name, parent) {
          return { ...fakeSpan(name, parent, 1), ...member };
        },
      });
      expect(p.innerSink).toBe(p.downSink);
    }
  });
});

describe('관찰성 — 실행 창 통지(enter·leave)', () => {
  // enter·leave·end·addPush를 차례로 적고, 지금 든 창의 span 이름을 스택으로 드는 tracer.
  const makeScopedTracer = (options: { pushes?: boolean } = {}) => {
    const log: string[] = [];
    const active: string[] = [];
    const args: Array<{ name: string; options: unknown; arity: number }> = [];
    let n = 0;
    const tracer: Tracer = {
      startSpan(...call: Parameters<Tracer['startSpan']>) {
        const [name, parent, spanOptions] = call;
        args.push({ name, options: spanOptions, arity: call.length });
        const span: Span = {
          ...fakeSpan(name, parent, ++n),
          enter() {
            log.push(`${name}.enter`);
            active.push(name);
          },
          leave() {
            log.push(`${name}.leave`);
            active.splice(active.lastIndexOf(name), 1);
          },
          end(exit) {
            log.push(`${name}.end:${exit ? describeExit(exit) : 'none'}`);
          },
          ...(options.pushes
            ? {
                addPush(value: unknown) {
                  log.push(`${name}.push:${String(value)}`);
                },
              }
            : {}),
        };
        return span;
      },
    };
    return { tracer, log, active, args };
  };

  it('Effect 축은 실행 전체를 창으로 감싸고 leave가 end보다 먼저다 — 중첩은 LIFO', () => {
    const { tracer, log } = makeScopedTracer();
    const exit = Effect.run(
      Effect.gen(function* () {
        return yield* Effect.succeed(1).withSpan('inner');
      })
        .withSpan('outer')
        .pipe(TracerRef.provide(tracer))
    );
    expect(exit).toEqual({ _tag: 'Success', value: 1 });
    expect(log).toEqual([
      'outer.enter',
      'inner.enter',
      'inner.leave',
      'inner.end:Success',
      'outer.leave',
      'outer.end:Success',
    ]);
  });

  it('Effect 축의 Fail 결과와 Stream.gen의 Emit 결과도 leave 뒤에 end다', () => {
    const failing = makeScopedTracer();
    const exit = Effect.run(
      Effect.fail('nope').withSpan('f').pipe(TracerRef.provide(failing.tracer))
    );
    expect(describeExit(exit)).toBe('Failure:nope');
    expect(failing.log).toEqual(['f.enter', 'f.leave', 'f.end:Failure:nope']);

    const emitting = makeScopedTracer();
    const values: number[] = [];
    Stream.gen(function* () {
      yield* Stream.emit(7).pipe(Stream.withSpan('e'));
    })
      .pipe(TracerRef.provide(emitting.tracer))
      .subscribe({ next: v => values.push(v) });
    expect(values).toEqual([7]);
    expect(emitting.log).toEqual(['e.enter', 'e.leave', 'e.end:Success']);
  });

  it('Effect 축의 host throw는 leave와 end(fail) 뒤 같은 예외로 올라간다', () => {
    const { tracer, log } = makeScopedTracer();
    const boom = new Error('boom');
    const inner = Effect.make<never, never, never>(() => {
      throw boom;
    }).withSpan('x');
    let caught: unknown;
    let midLog: string[] = [];
    const exit = Effect.run(
      Effect.make<number, never, never>(env => {
        try {
          inner.exec(env);
        } catch (error) {
          caught = error;
          midLog = [...log];
        }
        return { _tag: 'Value', value: 1 };
      }).pipe(TracerRef.provide(tracer))
    );
    expect(exit).toEqual({ _tag: 'Success', value: 1 });
    expect(caught).toBe(boom);
    expect(midLog).toEqual(['x.enter', 'x.leave', 'x.end:Failure:UE(boom)']);
  });

  it('Stream 축은 구독 호출 전체와 신호마다의 하향 배달을 창으로 감싸고, 배달 사이 대기에는 창이 없다', async () => {
    const { tracer, log, active } = makeScopedTracer({ pushes: true });
    const seenInNext: string[][] = [];
    let resolve!: (value: number) => void;
    const dispose = Stream.fromPromise(
      () => new Promise<number>(r => (resolve = r))
    )
      .withSpan('s')
      .pipe(TracerRef.provide(tracer))
      .subscribe({
        next: v => {
          log.push(`next:${v}`);
          seenInNext.push([...active]);
        },
      });
    // 구독 창 안에서 Start가 배달된다 — 창 둘이 겹친다.
    expect(log).toEqual(['s.enter', 's.enter', 's.leave', 's.leave']);
    expect(active).toEqual([]);

    log.length = 0;
    resolve(5);
    await new Promise(r => setTimeout(r, 0));
    expect(seenInNext).toEqual([['s']]);
    expect(log.slice(0, 4)).toEqual([
      's.push:5',
      's.enter',
      'next:5',
      's.leave',
    ]);
    // 종료 배달 중 scope가 닫혀 end가 창 안에서 오고 leave는 그 뒤다.
    expect(log.slice(4)).toEqual(['s.enter', 's.end:Success', 's.leave']);
    expect(active).toEqual([]);
    dispose();
  });

  it('하류가 동기로 상류 재방출을 일으켜도 같은 span이 두 겹 들고 LIFO로 풀린다', () => {
    const { tracer, log, active } = makeScopedTracer();
    const subject = Subject.make<number>();
    const depth: number[] = [];
    subject
      .withSpan('s')
      .pipe(TracerRef.provide(tracer))
      .subscribe({
        next: v => {
          depth.push(active.length);
          if (v === 1) {
            subject.push(2);
          }
        },
      });
    log.length = 0;
    subject.push(1);
    expect(depth).toEqual([1, 2]);
    expect(log).toEqual(['s.enter', 's.enter', 's.leave', 's.leave']);
    expect(active).toEqual([]);
  });

  it('하류 배달과 source의 throw는 접지 않고 올라가며 leave는 불린다', async () => {
    const reported = capture();
    // 구독자의 throw는 터미널이 보고로 거두므로, 관통하는 throw는 날 sink로 만든다.
    const downstream = makeScopedTracer();
    const d = throwingDrive<number, never>(1);
    Stream.of(1)
      .withSpan('s')
      .pipe(TracerRef.provide(downstream.tracer))
      .run(makeRootEnv(), d.sink);
    d.pull();
    expect(d.thrown).toEqual(['sink boom']);
    expect(d.exits).toEqual([]);
    expect(downstream.active).toEqual([]);
    // 구독 창 안에 Start 배달 창이 들고, 던진 Push 배달의 창도 닫힌다.
    expect(downstream.log).toEqual([
      's.enter',
      's.enter',
      's.leave',
      's.leave',
      's.enter',
      's.leave',
    ]);

    const upstream = makeScopedTracer();
    const sourceErrors: unknown[] = [];
    Stream.make<number, never, never>(() => {
      throw new Error('source boom');
    })
      .withSpan('t')
      .pipe(TracerRef.provide(upstream.tracer))
      .subscribe({ terminate: exit => sourceErrors.push(exit) });
    expect(
      sourceErrors.map(e => describeExit(e as Exit<unknown, unknown>))
    ).toEqual(['Failure:UE(source boom)']);
    expect(upstream.log).toEqual([
      't.enter',
      't.leave',
      't.end:Failure:UE(source boom)',
    ]);
    await reported.flush();
    expect(reported.errors).toEqual([]);
  });

  it('구독자의 throw는 span에 닿지 않는다 — 보고되고 span은 Success로 끝난다', async () => {
    const reported = capture();
    const { tracer, log, active } = makeScopedTracer();
    const exits: Array<Exit<unknown, unknown>> = [];
    Stream.of(1)
      .withSpan('s')
      .pipe(TracerRef.provide(tracer))
      .subscribe({
        next: () => {
          throw new Error('next boom');
        },
        terminate: exit => exits.push(exit),
      });
    expect(exits).toEqual([Exit.success]);
    expect(log.filter(l => l.includes('.end'))).toEqual(['s.end:Success']);
    expect(active).toEqual([]);
    await reported.flush();
    expect(messagesOf(reported.errors)).toEqual(['next boom']);
  });

  it('enter가 던져도 실행·결과는 그대로이고 leave는 오며 결함은 보고된다', async () => {
    const reported = capture();
    const log: string[] = [];
    const provided = TracerRef.provide({
      startSpan(name, parent) {
        return {
          ...fakeSpan(name, parent, 1),
          enter() {
            throw new Error('enter boom');
          },
          leave() {
            log.push('leave');
          },
        };
      },
    });
    expect(
      describeExit(Effect.run(Effect.succeed(1).withSpan('x').pipe(provided)))
    ).toBe('Success');
    expect(log).toEqual(['leave']);
    log.length = 0;
    const { values, exit } = collect(
      Stream.of(1, 2).withSpan('x').pipe(provided)
    );
    expect(values).toEqual([1, 2]);
    expect(Exit.isSuccess(exit)).toBe(true);
    await reported.flush();
    expect(reported.errors.length).toBe(1 + log.length);
    expect(
      reported.errors.every(e => (e as Error).message === 'enter boom')
    ).toBe(true);
  });

  it('leave가 던져도 실행·결과는 그대로이고 결함은 보고된다', async () => {
    const reported = capture();
    const provided = TracerRef.provide({
      startSpan(name, parent) {
        return {
          ...fakeSpan(name, parent, 1),
          enter() {},
          leave() {
            throw new Error('leave boom');
          },
        };
      },
    });
    expect(
      describeExit(Effect.run(Effect.fail('e').withSpan('x').pipe(provided)))
    ).toBe('Failure:e');
    const { values, exit } = collect(Stream.of(1).withSpan('x').pipe(provided));
    expect(values).toEqual([1]);
    expect(Exit.isSuccess(exit)).toBe(true);
    await reported.flush();
    expect(reported.errors.length).toBeGreaterThan(1);
    expect(
      reported.errors.every(e => (e as Error).message === 'leave boom')
    ).toBe(true);
  });

  it('enter 게터가 던지면 통지 없이 실행하고 span마다 한 번 보고한다', async () => {
    const reported = capture();
    const calls: string[] = [];
    const provided = TracerRef.provide({
      startSpan(name, parent) {
        return {
          ...fakeSpan(name, parent, 1),
          get enter(): (() => void) | undefined {
            throw new Error('enter getter boom');
          },
          leave() {
            calls.push('leave');
          },
        };
      },
    });
    expect(
      describeExit(Effect.run(Effect.succeed(1).withSpan('x').pipe(provided)))
    ).toBe('Success');
    const { values } = collect(Stream.of(1, 2).withSpan('x').pipe(provided));
    expect(values).toEqual([1, 2]);
    expect(calls).toEqual([]);
    await reported.flush();
    expect(reported.errors.map(e => (e as Error).message)).toEqual([
      'enter getter boom',
      'enter getter boom',
    ]);
  });

  it('enter만 있고 leave가 없으면 짝을 깨지 않게 둘 다 부르지 않는다', () => {
    const calls: string[] = [];
    const provided = TracerRef.provide({
      startSpan(name, parent) {
        return {
          ...fakeSpan(name, parent, 1),
          enter() {
            calls.push('enter');
          },
        };
      },
    });
    expect(
      describeExit(Effect.run(Effect.succeed(1).withSpan('x').pipe(provided)))
    ).toBe('Success');
    expect(collect(Stream.of(1).withSpan('x').pipe(provided)).values).toEqual([
      1,
    ]);
    expect(calls).toEqual([]);
  });

  it('창 통지를 받는 span도 본문의 currentSpan이고 중첩 안쪽 span의 부모다', () => {
    const { tracer } = makeScopedTracer();
    const exit = Effect.run(
      Effect.gen(function* () {
        const outer = yield* Effect.currentSpan;
        const inner = yield* Effect.currentSpan.withSpan('inner');
        const after = yield* Effect.currentSpan;
        return { outer, inner, after };
      })
        .withSpan('outer')
        .pipe(TracerRef.provide(tracer))
    );
    if (!Exit.isSuccess(exit)) {
      throw new Error('기대한 Success가 아니다');
    }
    const { outer, inner, after } = exit.value;
    expect(outer.name).toBe('outer');
    expect(inner.name).toBe('inner');
    expect(inner.parent).toBe(outer);
    expect(after).toBe(outer);
  });

  it('startSpan 인자는 그대로다 — options를 안 주면 undefined, 주면 같은 참조', () => {
    const { tracer, args } = makeScopedTracer();
    const options = { kind: 'client' } as const;
    Effect.run(
      Effect.gen(function* () {
        yield* Effect.succeed(1).withSpan('bare');
        yield* Effect.succeed(1).withSpan('opts', options);
      }).pipe(TracerRef.provide(tracer))
    );
    collect(
      Stream.of(1)
        .withSpan('sbare')
        .withSpan('sopts', options)
        .pipe(TracerRef.provide(tracer))
    );
    expect(args.map(a => a.name)).toEqual(['bare', 'opts', 'sopts', 'sbare']);
    expect(args.map(a => a.options)).toEqual([
      undefined,
      options,
      options,
      undefined,
    ]);
    expect(args[1].options).toBe(options);
    expect(args[2].options).toBe(options);
    expect(args.every(a => a.arity === 3)).toBe(true);
  });
});

// withSpan span-end가 새 scope 트리 아래에서도 정확히 1회·올바른 exit로 끝난다.
describe('관찰성 — withSpan span-end 정확성(중첩 scope 트리)', () => {
  // 여러 번 end 호출되면 횟수를 세는 tracer.
  const makeCountingTracer = () => {
    const ends: Array<{ name: string; exit: unknown }> = [];
    let n = 0;
    const tracer: Tracer = {
      startSpan(name) {
        return {
          ...fakeSpan(name, undefined, ++n),
          end(exit) {
            ends.push({ name, exit });
          },
        };
      },
    };
    return { tracer, ends };
  };

  it('정상 완료: span이 Success로 정확히 1회 끝난다', () => {
    const { tracer, ends } = makeCountingTracer();
    Stream.of(1, 2, 3)
      .withSpan('s')
      .pipe(TracerRef.provide(tracer))
      .subscribe({
        next: () => {},
      });
    expect(ends).toHaveLength(1);
    expect(ends[0].name).toBe('s');
    expect(Exit.isSuccess(ends[0].exit as Exit<unknown, unknown>)).toBe(true);
  });

  it('dispose(취소): span이 Interrupt로 정확히 1회 끝난다', () => {
    const { tracer, ends } = makeCountingTracer();
    // 첫 값 후에도 살아있는 소스를 withSpan으로 감싸고 dispose로 끊는다.
    const live = Stream.make<number, never, never>((_env, sink) => {
      let sent = false;
      let closed = false;
      const talkback: Talkback = signal => {
        if (closed) return;
        if (signal === TalkbackKind.Cancel) {
          closed = true;
          return;
        }
        if (!sent) {
          sent = true;
          sink(push(1));
        }
      };
      sink(start(talkback));
    });
    const dispose = live
      .withSpan('s')
      .pipe(TracerRef.provide(tracer))
      .subscribe({ next: () => {} });
    dispose();
    expect(ends).toHaveLength(1);
    expect(Exit.isInterrupt(ends[0].exit as Exit<unknown, unknown>)).toBe(true);
  });

  it('에러: span이 Failure로 정확히 1회 끝난다', () => {
    const { tracer, ends } = makeCountingTracer();
    Stream.fail('boom')
      .withSpan('s')
      .pipe(TracerRef.provide(tracer))
      .subscribe({
        terminate: () => {},
      });
    expect(ends).toHaveLength(1);
    const exit = ends[0].exit as Exit<unknown, string>;
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      expect(exit.error).toBe('boom');
    }
  });

  it('span-end가 자식으로 이전되지 않는다: take(1)로 상류 취소돼도 span은 root scope에서 1회', () => {
    const { tracer, ends } = makeCountingTracer();
    // withSpan이 감싼 소스가 무한히 살아있어도 take(1)이 첫 값 후 구독을 Success로 종료한다.
    // span.end는 withSpan이 받은 root scope에 등록돼 있으므로 구독 종료 exit(Success)로 1회 끝난다
    // (자식 경계로 이전되지 않음).
    const live = Stream.make<number, never, never>((_env, sink) => {
      let closed = false;
      const talkback: Talkback = signal => {
        if (closed) return;
        if (signal === TalkbackKind.Cancel) {
          closed = true;
          return;
        }
        sink(push(1)); // take(1)이 첫 값 후 구독 완료
      };
      sink(start(talkback));
    });
    live
      .withSpan('s')
      .take(1)
      .pipe(TracerRef.provide(tracer))
      .subscribe({ next: () => {} });
    expect(ends).toHaveLength(1);
    // take(1)이 정상 완료 → 구독 root scope를 Success로 닫는다 → span end(Success), 중복·누락 없음.
    expect(Exit.isSuccess(ends[0].exit as Exit<unknown, unknown>)).toBe(true);
  });
});

describe('Effect.currentSpan — 현재 span 조회', () => {
  it('withSpan 안에서는 그 span을, 밖에서는 noOpSpan을 돌려준다', () => {
    const { tracer } = makeRecordingTracer();
    const seen: Span[] = [];
    const read = Effect.gen(function* () {
      const span = yield* Effect.currentSpan;
      seen.push(span);
      return 1;
    });
    // ① 밖 — withSpan이 없으면 env.span이 부재고, 조회는 그것을 noOpSpan으로 접는다.
    Effect.run(read.pipe(TracerRef.provide(tracer)));
    // ② 안 — withSpan이 시딩한 span이 gen 본문까지 흐른다.
    Effect.run(read.withSpan('outer').pipe(TracerRef.provide(tracer)));
    // 부재는 항등으로 묻는다 — 이름 비교가 아니라 공유 싱글턴 참조다.
    expect(seen[0]).toBe(noOpSpan);
    expect(seen[1]).not.toBe(noOpSpan);
    expect(seen[1].name).toBe('outer');
  });

  it('tracer 미주입도 noOpSpan이다 — "기록 안 함"의 표현이 하나다', () => {
    const seen: Span[] = [];
    const read = Effect.gen(function* () {
      seen.push(yield* Effect.currentSpan);
      return 1;
    });
    Effect.run(read); // withSpan도 tracer도 없다
    Effect.run(read.withSpan('outer')); // withSpan은 있고 tracer가 없다 → noOpTracer
    expect(seen).toEqual([noOpSpan, noOpSpan]);
  });

  it('setAttribute는 부재에서도 안전하다 — 소비자가 `?.`를 둘 이유가 없다', () => {
    const attributed = Effect.gen(function* () {
      const span = yield* Effect.currentSpan;
      span.setAttribute('rejected', 'unsupported-shape');
      return true;
    });
    const exit = Effect.run(attributed); // withSpan 밖
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(noOpSpan.attributes.size).toBe(0); // 싱글턴이 오염되지 않는다
  });

  it('중첩 withSpan에서는 가장 안쪽 span이 보이고, 안쪽을 빠져나오면 바깥이 복원된다', () => {
    const { tracer } = makeRecordingTracer();
    const seen: Array<string | undefined> = [];
    const inner = Effect.gen(function* () {
      seen.push((yield* Effect.currentSpan)?.name);
      return 1;
    }).withSpan('inner');
    const outer = Effect.gen(function* () {
      seen.push((yield* Effect.currentSpan)?.name);
      const value = yield* inner;
      // env는 exec 인자로 흐르는 값이라 안쪽이 끝나면 바깥 childEnv가 그대로 남는다(복원 로직 불요).
      seen.push((yield* Effect.currentSpan)?.name);
      return value;
    }).withSpan('outer');
    Effect.run(outer.pipe(TracerRef.provide(tracer)));
    expect(seen).toEqual(['outer', 'inner', 'outer']);
  });

  it('tracer 미주입이어도 withSpan 안에선 noOpSpan이 잡혀 setAttribute가 무해하다(zero-cost)', () => {
    const exit = Effect.run(
      Effect.gen(function* () {
        const span = yield* Effect.currentSpan;
        span?.setAttribute('rejected', 'unsupported-shape'); // noOpSpan = 빈 함수
        return span !== undefined;
      }).withSpan('leaf')
    );
    expect(Exit.isSuccess(exit)).toBe(true);
    if (Exit.isSuccess(exit)) {
      expect(exit.value).toBe(true); // undefined가 아니라 noOpSpan
    }
  });

  it('Effect 경로에서 exec가 throw해도 span을 닫는다', () => {
    const { tracer, roots } = makeRecordingTracer();
    const boom = new Error('boom');
    const exploding = Effect.make<never, never, never>(() => {
      throw boom;
    });

    const exit = Effect.run(
      exploding.withSpan('exploding').pipe(TracerRef.provide(tracer))
    );

    expect(Exit.isFailure(exit)).toBe(true);
    expect(roots.map(s => s.name)).toEqual(['exploding']);
    expect(roots[0].ended).toBe(true); // 미종료 span이 trace에 남지 않는다
    expect(Exit.isFailure(roots[0].endExit as Exit<unknown, unknown>)).toBe(
      true
    );
    expect(describeExit(exit)).toBe('Failure:UE(boom)');
    expect(describeExit(roots[0].endExit as Exit<unknown, unknown>)).toBe(
      'Failure:UE(boom)'
    );
  });

  it('중첩 span에서 안쪽 throw는 바깥 span까지 닫는다', () => {
    const { tracer, roots } = makeRecordingTracer();
    const exploding = Effect.make<never, never, never>(() => {
      throw new Error('inner boom');
    });

    Effect.run(
      Effect.gen(function* () {
        return yield* exploding.withSpan('inner');
      })
        .withSpan('outer')
        .pipe(TracerRef.provide(tracer))
    );

    expect(roots.map(s => s.name)).toEqual(['outer']);
    expect(roots[0].ended).toBe(true);
    expect(roots[0].children.map(s => s.name)).toEqual(['inner']);
    expect(roots[0].children[0].ended).toBe(true);
  });
});

// 타입: 공용 operator를 .pipe 없이 직접 적용하는 형태의 게이트. 런타임이 돌려주는 것은
// 파사드가 아니라 raw instruction(Source 갈래는 Source)이라, 타입이 그 사실을 말해야 한다.
// .withSpan은 런타임에 없으므로 절대 호출되지 않도록 미실행 함수에 가둔다.
function _withSpanDirectApplicationTypeTests() {
  // @ts-expect-error Stream 인스턴스는 Source도 EffectInstruction도 아니다 — 넘기면 런타임 TypeError다
  Stream.withSpan('x')(Stream.of(1, 2, 3));

  // Source·Effect(=EffectInstruction)는 그대로 받는다.
  const rawSource: Source<number, never, never> = (_env, sink) => {
    sink(terminate(Exit.success));
  };
  Stream.withSpan('x')(rawSource);
  Effect.withSpan('x')(Effect.succeed(1));

  const Cfg = createContext('Cfg')<number>();
  // data-last provide의 Effect 갈래도 raw instruction이다 — 파사드 메서드가 없다.
  // @ts-expect-error 결과는 EffectInstruction이라 facade .withSpan이 없다(런타임 크래시 방지)
  Cfg.provide(1)(Effect.context(Cfg)).withSpan('x');
  Effect.run(Cfg.provide(1)(Effect.context(Cfg)));

  const Ref = createReference(0, 'Ref');
  // @ts-expect-error Ref.provide 직접 적용 결과는 EffectInstruction이라 facade .withSpan이 없다
  Ref.provide(1)(Effect.succeed(1)).withSpan('x');
  // @ts-expect-error withSpan 직접 적용 결과는 EffectInstruction이라 facade .provide가 없다
  Effect.withSpan('x')(Effect.context(Cfg)).provide(Cfg, 1);
  // @ts-expect-error Stream 인스턴스는 Source도 EffectInstruction도 아니다
  Cfg.provide(1)(Stream.of(1));
  // @ts-expect-error Stream 인스턴스는 Source도 EffectInstruction도 아니다
  Ref.provide(1)(Stream.of(1));
  // @ts-expect-error Stream 인스턴스는 Source도 EffectInstruction도 아니다
  Layer.provideTo(Layer.succeed(Cfg, 1))(Stream.of(1));
}
void _withSpanDirectApplicationTypeTests;

describe('관찰성 — noOpSpan 부모는 뿌리로 읽는다', () => {
  it('부모 span이 noOpSpan이면 withSpan은 startSpan에 undefined를 넘긴다 — Stream·Effect 두 경로', () => {
    const parents = new Map<string, Span | undefined>();
    const tracer: Tracer = {
      startSpan(name, parent) {
        parents.set(name, parent);
        return name === 'outer' ? noOpSpan : fakeSpan(name, parent, 1);
      },
    };
    collect(
      Stream.of(1)
        .withSpan('inner')
        .withSpan('outer')
        .pipe(TracerRef.provide(tracer))
    );
    expect(parents.has('inner')).toBe(true);
    expect(parents.get('inner')).toBeUndefined();
    parents.clear();
    Effect.run(
      Effect.succeed(1)
        .withSpan('inner')
        .withSpan('outer')
        .pipe(TracerRef.provide(tracer))
    );
    expect(parents.has('inner')).toBe(true);
    expect(parents.get('inner')).toBeUndefined();
  });

  it('startSpan이 던져 noOpSpan으로 폴백한 바깥 span 아래의 안쪽 span은 뿌리다', async () => {
    const reported = capture();
    const parents = new Map<string, Span | undefined>();
    const tracer: Tracer = {
      startSpan(name, parent) {
        if (name === 'outer') throw new Error('outer down');
        parents.set(name, parent);
        return fakeSpan(name, parent, 1);
      },
    };
    const { values } = collect(
      Stream.of(1)
        .withSpan('inner')
        .withSpan('outer')
        .pipe(TracerRef.provide(tracer))
    );
    expect(values).toEqual([1]);
    expect(parents.has('inner')).toBe(true);
    expect(parents.get('inner')).toBeUndefined();
    await reported.flush();
    expect(reported.errors.map(e => (e as Error).message)).toEqual([
      'outer down',
    ]);
  });
});
