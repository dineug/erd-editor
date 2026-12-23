import { describe, expect, it, vi } from 'vite-plus/test';

import {
  createContext,
  createReference,
  emptyContext,
  isServiceNotProvidedError,
  ServiceNotProvidedError,
} from '@/core/context';
import { makeRootEnv } from '@/core/env';
import { Exit } from '@/core/exit';
import { type Tracer, TracerRef } from '@/core/tracer';
import { Effect } from '@/effect';
import {
  captureUnhandled,
  defectOf,
  describeExit,
  fakeSpan,
} from '@/test-utils';

describe('Effect — co / run (sync)', () => {
  it('succeed + co 시퀀싱', () => {
    expect(Effect.run(Effect.succeed(42))).toEqual({
      _tag: 'Success',
      value: 42,
    });
    const program = Effect.gen(function* () {
      const a = yield* Effect.succeed(1);
      const b = yield* Effect.succeed(2);
      return a + b;
    });
    expect(Effect.run(program)).toEqual({ _tag: 'Success', value: 3 });
  });

  it('fail은 short-circuit(이후 코드 미실행), error를 그대로 싣는다', () => {
    const after = vi.fn();
    const exit = Effect.run(
      Effect.gen(function* () {
        yield* Effect.fail('boom');
        after();
        return 1;
      })
    );
    expect(Exit.isFailure(exit) && exit.error).toBe('boom');
    expect(after).not.toHaveBeenCalled();
  });

  it('gen 본문 throw는 전파되어 UnknownError(경계)', () => {
    const exit = Effect.run(
      Effect.gen(function* () {
        yield* Effect.succeed(1);
        throw new Error('boom');
      })
    );
    expect(describeExit(exit)).toBe('Failure:UE(boom)');
  });

  it('context: 제공되면 값, 미제공이면 exec가 throw(경계가 UnknownError로 감싼다)', () => {
    const T = createContext('T')<number>();
    const program = Effect.gen(function* () {
      const x = yield* Effect.context(T);
      return x * 2;
    });
    // 화이트박스: 서비스를 넣은 env로 직접 실행(공개 provide는 별도 검증).
    const provided = { ...makeRootEnv(), context: emptyContext.add(T, 21) };
    expect(program.exec(provided)).toEqual({ _tag: 'Value', value: 42 });
    // 미제공 → exec가 throw(터미널 경계에서 UnknownError가 된다). exec는 R 게이트가 없어 컴파일된다.
    expect(() => program.exec(makeRootEnv())).toThrow(ServiceNotProvidedError);
  });

  it('addFinalizer: 완료 시 release 실행(co child scope close)', () => {
    const released: string[] = [];
    const exit = Effect.run(
      Effect.gen(function* () {
        const r = yield* Effect.succeed('conn');
        yield* Effect.addFinalizer(() => released.push(r));
        return r.toUpperCase();
      })
    );
    expect(Exit.isSuccess(exit)).toBe(true);
    if (Exit.isSuccess(exit)) {
      expect(exit.value).toBe('CONN');
    }
    expect(released).toEqual(['conn']);
  });

  it('addFinalizer: 실패해도 release를 LIFO로 실행(co가 Fail에 child scope close)', () => {
    const released: string[] = [];
    Effect.run(
      Effect.gen(function* () {
        const a = yield* Effect.succeed('a');
        yield* Effect.addFinalizer(() => released.push(a));
        const b = yield* Effect.succeed('b');
        yield* Effect.addFinalizer(() => released.push(b));
        yield* Effect.fail('boom');
        return 0;
      })
    );
    expect(released).toEqual(['b', 'a']);
  });
});

describe('Effect.run — 단일값 해석의 Emit', () => {
  it('Emit을 낸 단일값 Effect는 Effect.run에서 unexpected emit 결함으로 끝난다', () => {
    const emitting = Effect.make<number, never, never>(() => ({
      _tag: 'Emit',
      value: 1,
    }));
    const exit = Effect.run(emitting);
    expect(defectOf(exit)).toEqual(new Error('unexpected emit in Effect.run'));
  });
});

describe('Effect — co 중첩 scope 자동 해제(addFinalizer)', () => {
  it('중첩 co 해제 시점: inner co done 순간 finalizer 해제 후 outer 계속', () => {
    const order: string[] = [];
    Effect.run(
      Effect.gen(function* () {
        const inner = Effect.gen(function* () {
          yield* Effect.addFinalizer(() => order.push('inner-finalizer'));
          return 1;
        });
        yield* inner;
        order.push('outer-after-inner');
        return 0;
      })
    );
    // inner co가 done되는 순간 finalizer가 해제되고, 그 뒤 outer가 진행한다.
    expect(order).toEqual(['inner-finalizer', 'outer-after-inner']);
  });

  it('exit 분기: co 성공 → finalizer가 Success를 본다', () => {
    let seen: Exit<unknown, unknown> | undefined;
    const exit = Effect.run(
      Effect.gen(function* () {
        yield* Effect.addFinalizer(e => {
          seen = e;
        });
        return 42;
      })
    );
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(seen && Exit.isSuccess(seen)).toBe(true);
    if (seen && Exit.isSuccess(seen)) {
      expect(seen.value).toBe(42);
    }
  });

  it('exit 분기: yield* fail → finalizer가 Failure(error)를 보고 이후 코드 미실행', () => {
    let seen: Exit<unknown, unknown> | undefined;
    const after = vi.fn();
    Effect.run(
      Effect.gen(function* () {
        yield* Effect.addFinalizer(e => {
          seen = e;
        });
        yield* Effect.fail('boom');
        after();
        return 0;
      })
    );
    expect(seen && Exit.isFailure(seen)).toBe(true);
    if (seen && Exit.isFailure(seen)) {
      expect(seen.error).toBe('boom');
    }
    expect(after).not.toHaveBeenCalled();
  });

  it('exit 분기: throw → finalizer가 Failure(UnknownError)를 본다(전파)', () => {
    let seen: Exit<unknown, unknown> | undefined;
    const exit = Effect.run(
      Effect.gen(function* () {
        yield* Effect.addFinalizer(e => {
          seen = e;
        });
        throw new Error('defect');
      })
    );
    expect(seen && describeExit(seen)).toBe('Failure:UE(defect)');
    expect(describeExit(exit)).toBe('Failure:UE(defect)');
  });

  it('Effect.gen 본문 scope는 env.scope 아래에 달려 부모 취소(Interrupt)를 finalizer가 정확히 1회 본다', () => {
    const seen: Array<Exit<unknown, unknown>> = [];
    const env = makeRootEnv();
    const program = Effect.gen(function* () {
      yield* Effect.addFinalizer(e => seen.push(e));
      env.scope.close(Exit.interrupt); // 본문이 끝나기 전에 부모가 닫힌다
      return 0;
    });
    program.exec(env);
    expect(seen).toEqual([Exit.interrupt]);
  });

  it('깊은 중첩 co: 각 inner finalizer가 자기 범위 종료 시 LIFO 해제', () => {
    const order: string[] = [];
    Effect.run(
      Effect.gen(function* () {
        yield* Effect.addFinalizer(() => order.push('outer-fin'));
        yield* Effect.gen(function* () {
          yield* Effect.addFinalizer(() => order.push('mid-fin-a'));
          yield* Effect.gen(function* () {
            yield* Effect.addFinalizer(() => order.push('deep-fin'));
            return 0;
          });
          order.push('mid-after-deep');
          yield* Effect.addFinalizer(() => order.push('mid-fin-b'));
          return 0;
        });
        order.push('outer-after-mid');
        return 0;
      })
    );
    expect(order).toEqual([
      'deep-fin', // 가장 깊은 co done → 즉시 해제
      'mid-after-deep',
      'mid-fin-b', // mid done → LIFO(b, a)
      'mid-fin-a',
      'outer-after-mid',
      'outer-fin', // outer done → 마지막 해제
    ]);
  });
});

/** span.end만 순서 마커로 기록하는 tracer. */
const makeOrderTracer = (order: string[]): Tracer => ({
  startSpan(name) {
    return {
      ...fakeSpan(name, undefined, 1),
      end(exit) {
        order.push(`span.end:${exit?._tag ?? 'none'}`);
      },
    };
  },
});

describe('Effect — gen 본문 throw의 정리 경계', () => {
  it('호출부가 scope를 안 닫아도 본문 throw에서 gen이 자기 child scope를 닫는다', () => {
    const seen: Array<Exit<unknown, unknown>> = [];
    const program = Effect.gen(function* () {
      yield* Effect.addFinalizer(e => seen.push(e));
      throw new Error('defect');
    });

    // Effect.run은 execToExit가 env.scope를 무조건 닫아 검출력이 0이다 — 저수준 exec만 부르고
    // 호출부는 scope를 안 닫는다.
    const env = makeRootEnv();
    expect(() => program.exec(env)).toThrow('defect');
    expect(seen).toHaveLength(1);
    expect(describeExit(seen[0])).toBe('Failure:UE(defect)');
  });

  it('본문 throw에서도 finalizer가 LIFO로 해제된다(저수준 exec)', () => {
    const released: string[] = [];
    const program = Effect.gen(function* () {
      yield* Effect.addFinalizer(() => released.push('a'));
      yield* Effect.addFinalizer(() => released.push('b'));
      throw new Error('defect');
    });

    expect(() => program.exec(makeRootEnv())).toThrow('defect');
    expect(released).toEqual(['b', 'a']); // 경계 밖이면 조상 cascade 전까지 비어 있다
  });

  it('withSpan이 끼면 본문 throw의 관측 순서가 타입드 Fail 경로와 같아진다', () => {
    const failOrder: string[] = [];
    Effect.run(
      Effect.gen(function* () {
        yield* Effect.addFinalizer(() => failOrder.push('ROLLBACK'));
        yield* Effect.fail('boom');
        return 0;
      })
        .withSpan('cmd.atomic')
        .pipe(TracerRef.provide(makeOrderTracer(failOrder)))
    );

    const throwOrder: string[] = [];
    Effect.run(
      Effect.gen(function* () {
        yield* Effect.addFinalizer(() => throwOrder.push('ROLLBACK'));
        throw new Error('defect');
      })
        .withSpan('cmd.atomic')
        .pipe(TracerRef.provide(makeOrderTracer(throwOrder)))
    );

    expect(failOrder).toEqual(['ROLLBACK', 'span.end:Failure']);
    // 정리가 경계 밖이면 조상 cascade로 밀려 ['span.end:Failure', 'ROLLBACK']이 된다.
    expect(throwOrder).toEqual(failOrder);
  });
});

describe('Effect — gen 본문 정리(finally) throw가 답을 대체하지 않는다', () => {
  /** 정리 실패 모사 — finally에 throw 문을 직접 두면 린트가 제어흐름 덮어쓰기로 막는다. */
  const cleanupBoom = (): never => {
    throw new Error('cleanup');
  };

  it('타입드 Fail(E)은 본문 finally throw에도 그대로 남고 정리 실패는 보고된다', async () => {
    const captured = captureUnhandled();
    try {
      const exit = Effect.run(
        Effect.gen(function* () {
          try {
            yield* Effect.fail('boom');
          } finally {
            cleanupBoom();
          }
        })
      );

      // 무가드면 선언된 E가 사라지고 UnknownError(cleanup) defect로 뒤바뀐다.
      expect(exit).toEqual({ _tag: 'Failure', error: 'boom' });
      await captured.flush();
      expect(captured.errors).toEqual([new Error('cleanup')]);
    } finally {
      captured.restore();
    }
  });

  it('exec throw의 원인은 정리 finally throw로 뒤바뀌지 않고 정리 실패는 보고된다', async () => {
    const cause = new Error('원인');
    const captured = captureUnhandled();
    try {
      // 본문이 yield에 멈춘 채 exec가 던지는 형태 — 조기 종료가 본문 finally를 깨운다.
      const boom = Effect.make<never, never, never>(() => {
        throw cause;
      });
      const exit = Effect.run(
        Effect.gen(function* () {
          try {
            yield* boom;
          } finally {
            cleanupBoom();
          }
        })
      );

      expect(defectOf(exit)).toBe(cause);
      await captured.flush();
      expect(captured.errors).toEqual([new Error('cleanup')]);
    } finally {
      captured.restore();
    }
  });

  it('정리 throw가 있어도 child scope finalizer는 이미 해제돼 있다', async () => {
    const captured = captureUnhandled();
    try {
      const released: string[] = [];
      const exit = Effect.run(
        Effect.gen(function* () {
          yield* Effect.addFinalizer(() => released.push('fin'));
          try {
            yield* Effect.fail('boom');
          } finally {
            cleanupBoom();
          }
        })
      );

      expect(released).toEqual(['fin']);
      expect(exit).toEqual({ _tag: 'Failure', error: 'boom' });
      await captured.flush();
      expect(captured.errors).toEqual([new Error('cleanup')]);
    } finally {
      captured.restore();
    }
  });
});

describe('Effect — 조기 종료에도 본문 finally 안 yield*는 완주한다', () => {
  it('타입드 Fail로 끊겨도 finally의 yield* 뒤 코드까지 실행된다', () => {
    const log: string[] = [];
    const exit = Effect.run(
      Effect.gen(function* () {
        try {
          yield* Effect.fail('boom');
        } finally {
          log.push('start');
          yield* Effect.succeed(1);
          log.push('end');
        }
      })
    );

    // 단일 return()이면 본문이 finally의 yield에 멈춘 채 버려져 'end'가 사라진다.
    expect(log).toEqual(['start', 'end']);
    expect(exit).toEqual({ _tag: 'Failure', error: 'boom' });
  });

  it('exec throw로 끊겨도 finally의 yield* 뒤 코드까지 실행된다', () => {
    const cause = new Error('원인');
    const log: string[] = [];
    const boom = Effect.make<never, never, never>(() => {
      throw cause;
    });
    const exit = Effect.run(
      Effect.gen(function* () {
        try {
          yield* boom;
        } finally {
          log.push('start');
          yield* Effect.succeed(1);
          log.push('end');
        }
      })
    );

    expect(log).toEqual(['start', 'end']);
    expect(defectOf(exit)).toBe(cause);
  });

  it('finally 안 addFinalizer는 정확히 1회, 실제 Exit를 받는다', () => {
    const seen: Array<Exit<unknown, unknown>> = [];
    const exit = Effect.run(
      Effect.gen(function* () {
        try {
          yield* Effect.fail('boom');
        } finally {
          yield* Effect.addFinalizer(e => seen.push(e));
        }
      })
    );

    // 조기 종료는 childScope를 먼저 닫으므로 등록은 닫힌 scope의 즉시 실행 경로를 탄다.
    expect(seen).toEqual([{ _tag: 'Failure', error: 'boom' }]);
    expect(exit).toEqual({ _tag: 'Failure', error: 'boom' });
  });

  it('정리 중 Fail은 정리를 단축할 뿐 이미 정해진 답을 못 바꾸고 그 Fail은 보고된다', async () => {
    const captured = captureUnhandled();
    try {
      const log: string[] = [];
      const exit = Effect.run(
        Effect.gen(function* () {
          try {
            yield* Effect.fail('boom');
          } finally {
            log.push('start');
            yield* Effect.fail('cleanup');
            log.push('unreachable');
          }
        })
      );

      expect(log).toEqual(['start']);
      expect(exit).toEqual({ _tag: 'Failure', error: 'boom' });
      await captured.flush();
      expect(captured.errors).toEqual(['cleanup']);
    } finally {
      captured.restore();
    }
  });
});

const GateTag = createContext('GateTag')<number>();

// 타입 전용(미실행) — R=never 게이트: 미provide Effect는 run 불가.
function _runGateTypeTests() {
  const needsCtx = Effect.gen(function* () {
    return yield* Effect.context(GateTag);
  });
  // @ts-expect-error GateTag 미provide → R이 never가 아니라 run 불가
  Effect.run(needsCtx);
}
void _runGateTypeTests;

describe('Effect — 미제공 서비스의 도착 모양', () => {
  it('미제공 서비스는 Effect.run에서 UnknownError의 defect로 오고 key를 싣는다', () => {
    // @ts-expect-error GateTag 미provide → R이 never가 아니라 run 불가
    const exit = Effect.run(Effect.context(GateTag));
    expect(Exit.isFailure(exit)).toBe(true);
    const error = Exit.isFailure(exit) ? exit.error : undefined;
    expect(Exit.isUnknownError(error)).toBe(true);
    const defect = Exit.isUnknownError(error) ? error.defect : undefined;
    expect(isServiceNotProvidedError(defect)).toBe(true);
    expect(isServiceNotProvidedError(defect) && defect.key).toBe('GateTag');
  });
});

// 타입 전용(미실행) — data-first provide 오버로드는 없고, data-last와 메서드 provide가 같은 Effect를 낸다.
function _provideDataLastTypeTests() {
  const ProvideTag = createContext('ProvideTag')<number>();
  const needsProvide = Effect.gen(function* () {
    return yield* Effect.context(ProvideTag);
  });
  // @ts-expect-error data-first 오버로드는 없다 — needsProvide.pipe(ProvideTag.provide(1))를 쓴다
  ProvideTag.provide(needsProvide, 1);
  Effect.run(needsProvide.pipe(ProvideTag.provide(1)).withSpan('x'));
  Effect.run(needsProvide.provide(ProvideTag, 1).withSpan('x'));
}
void _provideDataLastTypeTests;

describe('Effect.exit — 타입드 실패를 값으로 거두고 결함은 거두지 않는다', () => {
  it('성공은 Success 안의 Exit.succeed(값)이다', () => {
    const exit = Effect.run(Effect.exit(Effect.succeed(1)));
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(Exit.isSuccess(exit) && exit.value).toEqual(Exit.succeed(1));
  });

  it('타입드 실패는 Success 안의 Exit.fail(오류)이고 바깥은 실패하지 않는다', () => {
    const exit = Effect.run(Effect.exit(Effect.fail('e')));
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(Exit.isSuccess(exit) && exit.value).toEqual(Exit.fail('e'));
  });

  it('결함(throw)은 거두지 않고 바깥 Failure(UnknownError)로 간다', () => {
    const boom = new Error('boom');
    const exit = Effect.run(
      Effect.exit(
        Effect.make<number, never, never>(() => {
          throw boom;
        })
      )
    );
    expect(Exit.isFailure(exit)).toBe(true);
    const error = Exit.isFailure(exit) ? exit.error : undefined;
    expect(Exit.isUnknownError(error)).toBe(true);
    expect(Exit.isUnknownError(error) && error.defect).toBe(boom);
  });

  it('gen 안의 yield* Effect.exit 뒤에도 본문이 이어진다', () => {
    const exit = Effect.run(
      Effect.gen(function* () {
        const settled = yield* Effect.exit(Effect.fail('e' as const));
        return Exit.isFailure(settled) ? `recovered:${settled.error}` : 'ok';
      })
    );
    expect(Exit.isSuccess(exit) && exit.value).toBe('recovered:e');
  });
});

// 타입 전용(미실행) — Effect.exit은 E를 never로 비우고 R은 그대로 싣는다.
function _exitTypeTests() {
  const failing: Effect<number, 'e', never> = Effect.fail('e' as const);
  const settled: Effect<Exit<number, 'e'>, never, never> = Effect.exit(failing);
  void settled;
  const Tag = createContext('ExitTag')<number>();
  // @ts-expect-error R은 그대로 실린다
  Effect.run(Effect.exit(Effect.context(Tag)));
}
void _exitTypeTests;

describe('Effect.reference — 기본값이 있는 ambient 조회', () => {
  const Ref = createReference(1, 'test/ref');

  it('제공되지 않았으면 defaultValue다', () => {
    expect(Effect.run(Effect.reference(Ref))).toEqual(Exit.succeed(1));
  });

  it('provide하면 그 값이고 gen 안 yield*도 같다', () => {
    expect(Effect.run(Effect.reference(Ref).pipe(Ref.provide(2)))).toEqual(
      Exit.succeed(2)
    );
    const viaGen = Effect.gen(function* () {
      return yield* Effect.reference(Ref);
    });
    expect(Effect.run(viaGen.pipe(Ref.provide(3)))).toEqual(Exit.succeed(3));
  });
});

// 타입 전용(미실행) — Reference 조회는 R을 늘리지 않는다.
function _referenceTypeTests() {
  const Ref = createReference(1, 'test/ref-type');
  const e: Effect<number, never, never> = Effect.reference(Ref);
  Effect.run(e);
  Effect.run(Effect.reference(Ref));
}
void _referenceTypeTests;
