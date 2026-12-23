import { describe, expect, it } from 'vite-plus/test';

import {
  createContext,
  createReference,
  ServiceNotProvidedError,
} from '@/core/context';
import { Exit } from '@/core/exit';
import { Effect } from '@/effect';
import { Layer } from '@/layer';
import { Runtime } from '@/runtime';
import { describeExit, thrownBy } from '@/test-utils';

interface Counter {
  value: number;
  inc(): number;
}

const Counter = createContext('Counter')<Counter>();

const counterLayer = (
  log: string[] = []
): Layer<typeof Counter, never, never> =>
  Layer.effect(
    Counter,
    // 서비스 finalizer는 env.scope(=Runtime scope)에 직접 등록한다
    // (Effect.gen 내부의 addFinalizer는 gen 본문 scope라 build 직후 닫힌다).
    Effect.make<Counter, never, never>(env => {
      log.push('build');
      const service: Counter = {
        value: 0,
        inc() {
          this.value += 1;
          return this.value;
        },
      };
      env.scope.addFinalizer(() => log.push('finalize'));
      return { _tag: 'Value', value: service };
    })
  );

const inc = Effect.gen(function* () {
  const counter = yield* Effect.context(Counter);
  return counter.inc();
});

describe('Runtime — make/run', () => {
  it('같은 서비스 인스턴스에 대고 run을 반복한다(상태 지속)', () => {
    const runtime = Runtime.make(counterLayer());
    expect(runtime.run(inc)).toEqual(Exit.succeed(1));
    expect(runtime.run(inc)).toEqual(Exit.succeed(2));
    expect(runtime.run(inc)).toEqual(Exit.succeed(3));
    runtime.dispose();
  });

  it('Layer는 make 시점에 정확히 1회 build된다', () => {
    const log: string[] = [];
    const runtime = Runtime.make(counterLayer(log));
    runtime.run(inc);
    runtime.run(inc);
    expect(log).toEqual(['build']);
    runtime.dispose();
  });

  it('diamond 의존은 merge 안에서도 1회만 build된다(MemoMap 공유)', () => {
    const log: string[] = [];
    const A = createContext('A')<string>();
    const B = createContext('B')<string>();
    const dep = counterLayer(log);
    const aL = Layer.effect(
      A,
      Effect.gen(function* () {
        const c = yield* Effect.context(Counter);
        return `a:${c.value}`;
      })
    ).provide(dep);
    const bL = Layer.effect(
      B,
      Effect.gen(function* () {
        const c = yield* Effect.context(Counter);
        return `b:${c.value}`;
      })
    ).provide(dep);
    const runtime = Runtime.make(aL.merge(bL));
    expect(log.filter(x => x === 'build')).toEqual(['build']);
    expect(runtime.get(A)).toBe('a:0');
    expect(runtime.get(B)).toBe('b:0');
    runtime.dispose();
  });

  it('typed fail은 Exit.Failure로, throw는 UnknownError로 돌아온다', () => {
    const runtime = Runtime.make(counterLayer());
    expect(runtime.run(Effect.fail('boom' as const))).toEqual(
      Exit.fail('boom')
    );
    const exit = runtime.run(
      Effect.make<number, never, never>(() => {
        throw new Error('defect');
      })
    );
    expect(describeExit(exit)).toBe('Failure:UE(defect)');
    runtime.dispose();
  });
});

describe('Runtime — 2단 수명(scope)', () => {
  it('run별 addFinalizer는 run 종료 시 닫히고 서비스는 살아있다', () => {
    const order: string[] = [];
    const runtime = Runtime.make(counterLayer());
    runtime.run(
      Effect.gen(function* () {
        yield* Effect.addFinalizer(() => order.push('run-finalizer'));
        return true;
      })
    );
    expect(order).toEqual(['run-finalizer']);
    // 서비스는 여전히 사용 가능
    expect(runtime.run(inc)).toEqual(Exit.succeed(1));
    runtime.dispose();
  });

  it('서비스 finalizer는 run이 아니라 dispose 시점에 등록의 역순(LIFO)으로 닫힌다', () => {
    const log: string[] = [];
    const A = createContext('A')<string>();
    const B = createContext('B')<string>();
    const aL = Layer.effect(
      A,
      Effect.make<string, never, never>(env => {
        log.push('build:a');
        env.scope.addFinalizer(() => log.push('finalize:a'));
        return { _tag: 'Value', value: 'a' };
      })
    );
    const bL = Layer.effect(
      B,
      Effect.make<string, never, never>(env => {
        log.push('build:b');
        env.scope.addFinalizer(() => log.push('finalize:b'));
        return { _tag: 'Value', value: 'b' };
      })
    );
    const runtime = Runtime.make(aL.merge(bL));
    runtime.run(Effect.succeed(0));
    expect(log).toEqual(['build:a', 'build:b']);
    runtime.dispose();
    expect(log).toEqual(['build:a', 'build:b', 'finalize:b', 'finalize:a']);
  });

  it('dispose는 멱등이고, 이후 run은 throw·get은 가능', () => {
    const log: string[] = [];
    const runtime = Runtime.make(counterLayer(log));
    runtime.dispose();
    runtime.dispose();
    expect(log.filter(x => x === 'finalize')).toEqual(['finalize']);
    expect(runtime.disposed).toBe(true);
    expect(() => runtime.run(inc)).toThrow(/disposed/);
    expect(runtime.get(Counter).value).toBe(0);
  });
});

describe('Runtime — get/context 시딩', () => {
  it('get은 build된 서비스를 반환하고 미제공 키는 throw', () => {
    const runtime = Runtime.make(counterLayer());
    expect(runtime.get(Counter).inc()).toBe(1);
    const Other = createContext('Other')<number>();
    expect(() => runtime.get(Other as never)).toThrow(ServiceNotProvidedError);
    runtime.dispose();
  });

  it('references 시딩(Runtime.seed)이 빌더와 run 양쪽에 보인다', () => {
    const Tag = createReference('default', 'Tag');
    const Echo = createContext('Echo')<string>();
    const echoLayer = Layer.effect(
      Echo,
      Effect.make<string, never, never>(env => ({
        _tag: 'Value',
        value: `build:${env.context.getReference(Tag)}`,
      }))
    );
    const runtime = Runtime.make(echoLayer, {
      references: [Runtime.seed(Tag, 'seeded')],
    });
    expect(runtime.get(Echo)).toBe('build:seeded');
    const exit = runtime.run(
      Effect.make<string, never, never>(env => ({
        _tag: 'Value',
        value: `run:${env.context.getReference(Tag)}`,
      }))
    );
    expect(exit).toEqual(Exit.succeed('run:seeded'));
    runtime.dispose();
  });
});

describe('Runtime — make 실패 경로', () => {
  it('뒤 빌더가 throw하면 앞서 등록된 서비스 finalizer를 해제하고 원본 에러를 전파한다', () => {
    const log: string[] = [];
    const boom = new Error('boom');
    const Bad = createContext('Bad')<string>();
    const badLayer = Layer.effect(
      Bad,
      Effect.make<string, never, never>(() => {
        throw boom;
      })
    );
    expect(
      thrownBy(() => Runtime.make(counterLayer(log).merge(badLayer)))
    ).toBe(boom); // 원본 에러 그대로(sentinel 아님)
    expect(log).toEqual(['build', 'finalize']); // 부분 build 정리 — 누수 없음
  });

  it('빌더의 typed Fail(비정상 캐스트 경로)도 내부 sentinel이 아니라 원본 에러로 전파한다', () => {
    const Bad = createContext('Bad')<string>();
    const badLayer = Layer.effect(
      Bad,
      // E=never 게이트를 뚫는 유일한 경로는 캐스트/plain JS — 경계 방어 검증용
      Effect.fail('typed-error') as unknown as Effect<string, never, never>
    );
    expect(thrownBy(() => Runtime.make(badLayer))).toBe('typed-error');
  });
});

// 타입 전용(미실행) — Runtime의 R 게이트와 seed의 값 타입 묶음.
function _runtimeTypeWitnesses() {
  const Other = createContext('Other')<number>();
  const runtime = Runtime.make(counterLayer());
  // @ts-expect-error Other는 Runtime<Counter>가 제공하지 않는다
  runtime.run(Effect.context(Other));
  const Tag = createReference<() => number>(() => 0, 'Tag');
  // @ts-expect-error Reference<() => number>에 number 값은 거부된다
  Runtime.seed(Tag, 42);
}
void _runtimeTypeWitnesses;
