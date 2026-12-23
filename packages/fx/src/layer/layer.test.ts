import { describe, expect, it } from 'vite-plus/test';

import { createContext } from '@/core/context';
import { makeRootEnv } from '@/core/env';
import { Exit } from '@/core/exit';
import { Effect } from '@/effect';
import { Layer } from '@/layer';
import { Stream } from '@/stream';
import { TalkbackKind } from '@/stream/types';
import { collect, defectOf, describeExit, recordSignals } from '@/test-utils';

describe('Layer — 생성자', () => {
  it('effect: 빌더가 요구한 Dep를 program에서 provide하면 빌더가 그 값으로 선다', () => {
    const Dep = createContext('Dep')<number>();
    const Svc = createContext('Svc')<string>();
    const svcL = Layer.effect(
      Svc,
      Effect.gen(function* () {
        const d = yield* Effect.context(Dep); // RIn = Dep (자동 추론)
        return `svc:${d}`;
      })
    );
    const program = Effect.context(Svc);
    // Dep를 provide하면 never → 정상
    const exit = Effect.run(
      program.pipe(Layer.provideTo(svcL)).provide(Dep, 7)
    );
    expect(Exit.isSuccess(exit) && exit.value).toBe('svc:7');
  });

  it('succeed: 상수 서비스를 RIn=never로 넣는다', () => {
    const Svc = createContext('Svc')<string>();
    const exit = Effect.run(
      Effect.context(Svc).pipe(Layer.provideTo(Layer.succeed(Svc, 'hi')))
    );
    expect(Exit.isSuccess(exit) && exit.value).toBe('hi');
  });
});

describe('Layer — 조합', () => {
  it('merge: 두 서비스를 함께 노출', () => {
    const A = createContext('A')<string>();
    const B = createContext('B')<number>();
    const program = Effect.gen(function* () {
      const a = yield* Effect.context(A);
      const b = yield* Effect.context(B);
      return `${a}/${b}`;
    });
    const exit = Effect.run(
      program.pipe(
        Layer.provideTo(Layer.succeed(A, 'x').merge(Layer.succeed(B, 9)))
      )
    );
    expect(Exit.isSuccess(exit) && exit.value).toBe('x/9');
  });

  it('merge 충돌은 오른쪽(b) 승', () => {
    const Svc = createContext('Svc')<string>();
    const la = Layer.succeed(Svc, 'a');
    const lb = Layer.succeed(Svc, 'b');
    const read = Effect.context(Svc);
    const e1 = Effect.run(read.pipe(Layer.provideTo(la.merge(lb))));
    expect(Exit.isSuccess(e1) && e1.value).toBe('b');
    const e2 = Effect.run(read.pipe(Layer.provideTo(lb.merge(la))));
    expect(Exit.isSuccess(e2) && e2.value).toBe('a');
  });

  it('provide는 dep를 숨기고, provideMerge는 노출한다', () => {
    const Dep = createContext('Dep')<number>();
    const Svc = createContext('Svc')<string>();
    const depL = Layer.succeed(Dep, 5);
    const svcBase = Layer.effect(
      Svc,
      Effect.gen(function* () {
        const d = yield* Effect.context(Dep);
        return `svc:${d}`;
      })
    );

    // provide: Dep 숨김 → 외부는 Dep 못 봄, Svc만
    const hidden = svcBase.provide(depL);
    const onlySvc = Effect.run(
      Effect.context(Svc).pipe(Layer.provideTo(hidden))
    );
    expect(Exit.isSuccess(onlySvc) && onlySvc.value).toBe('svc:5');

    // provideMerge: Dep 노출 → 외부도 Dep 읽을 수 있음
    const both = svcBase.provideMerge(depL);
    const exit = Effect.run(
      Effect.gen(function* () {
        const d = yield* Effect.context(Dep);
        const s = yield* Effect.context(Svc);
        return `${s}|dep=${d}`;
      }).pipe(Layer.provideTo(both))
    );
    expect(Exit.isSuccess(exit) && exit.value).toBe('svc:5|dep=5');
  });
});

describe('Layer — provideTo 양 transport', () => {
  it('Effect transport: provideTo가 Effect에 서비스를 넣는다', () => {
    const Svc = createContext('Svc')<string>();
    const exit = Effect.run(
      Effect.context(Svc).pipe(Layer.provideTo(Layer.succeed(Svc, 'eff')))
    );
    expect(Exit.isSuccess(exit) && exit.value).toBe('eff');
  });

  it('Stream transport: provideTo가 Stream에 서비스를 넣는다', () => {
    const Svc = createContext('Svc')<string>();
    const program = Stream.fromEffect(Effect.context(Svc)).map(
      (s: string) => s.length
    );
    const { values, exit } = collect(
      program.pipe(Layer.provideTo(Layer.succeed(Svc, 'hello')))
    );
    expect(values).toEqual([5]);
    expect(Exit.isSuccess(exit)).toBe(true);
  });
});

describe('Layer — diamond / 메모', () => {
  it('공유 의존은 1회 build·단일 인스턴스(메모-off pin: count===1)', () => {
    let buildCount = 0;
    const DocStore = createContext('DocStore')<{ id: number }>();
    const Commands = createContext('Commands')<{ store: { id: number } }>();
    const Selection = createContext('Selection')<{ store: { id: number } }>();

    const docStoreL = Layer.effect(
      DocStore,
      Effect.make<{ id: number }, never, never>(() => {
        buildCount++;
        return { _tag: 'Value', value: { id: 1 } };
      })
    );

    const commandsL = Layer.effect(
      Commands,
      Effect.gen(function* () {
        const store = yield* Effect.context(DocStore);
        return { store };
      })
    );
    const selectionL = Layer.effect(
      Selection,
      Effect.gen(function* () {
        const store = yield* Effect.context(DocStore);
        return { store };
      })
    );
    // fluent diamond: 소비자 merge 후 공유 의존 provide(숨김) → docStore 1회 build·공유
    const appL = commandsL.merge(selectionL).provide(docStoreL);

    const exit = Effect.run(
      Effect.gen(function* () {
        const c = yield* Effect.context(Commands);
        const s = yield* Effect.context(Selection);
        return c.store === s.store; // 동일 인스턴스?
      }).pipe(Layer.provideTo(appL))
    );
    expect(Exit.isSuccess(exit) && exit.value).toBe(true);
    expect(buildCount).toBe(1); // 메모 없으면 두 position에서 2회 build됨
  });

  it('재구독마다 다시 build(run-로컬 메모, 누수 없음)', () => {
    let count = 0;
    const Svc = createContext('Svc')<number>();
    const layer = Layer.effect(
      Svc,
      Effect.make<number, never, never>(() => {
        count++;
        return { _tag: 'Value', value: count };
      })
    );

    const provided = Effect.context(Svc).pipe(Layer.provideTo(layer));
    const e1 = Effect.run(provided);
    const e2 = Effect.run(provided);
    expect(Exit.isSuccess(e1) && e1.value).toBe(1);
    expect(Exit.isSuccess(e2) && e2.value).toBe(2);
    expect(count).toBe(2);
  });
});

describe('Layer — scoped 정리 / 실패', () => {
  it('services-after-work: 서비스 finalizer가 작업보다 늦게 해제', () => {
    const order: string[] = [];
    const Svc = createContext('Svc')<{ tag: string }>();
    const scopedL = Layer.effect(
      Svc,
      Effect.make<{ tag: string }, never, never>(env => {
        env.scope.addFinalizer(() => order.push('svc-final'));
        return { _tag: 'Value', value: { tag: 'svc' } };
      })
    );
    const program = Effect.gen(function* () {
      const svc = yield* Effect.context(Svc);
      yield* Effect.addFinalizer(() => order.push('work-final'));
      return svc.tag;
    });
    const exit = Effect.run(program.pipe(Layer.provideTo(scopedL)));
    expect(Exit.isSuccess(exit) && exit.value).toBe('svc');
    expect(order).toEqual(['work-final', 'svc-final']);
  });

  it('gen 빌더의 addFinalizer는 gen 본문 scope라 build 완료 직후 해제된다', () => {
    const order: string[] = [];
    const Svc = createContext('Svc')<{ tag: string }>();
    const genL = Layer.effect(
      Svc,
      Effect.gen(function* () {
        yield* Effect.addFinalizer(() => order.push('svc-final'));
        return { tag: 'svc' };
      })
    );
    const program = Effect.gen(function* () {
      const svc = yield* Effect.context(Svc);
      yield* Effect.addFinalizer(() => order.push('work-final'));
      order.push('work');
      return svc.tag;
    });
    const exit = Effect.run(program.pipe(Layer.provideTo(genL)));

    // 서비스 수명 정리를 내는 형태는 Effect.make + env.scope.addFinalizer 하나뿐이다.
    expect(Exit.isSuccess(exit) && exit.value).toBe('svc');
    expect(order).toEqual(['svc-final', 'work', 'work-final']);
  });

  it('build 실패: Effect.fail → Failure(e), throw → Failure(UnknownError)', () => {
    const Svc = createContext('Svc')<string>();
    const failL = Layer.effect(Svc, Effect.fail('boom'));
    const e1 = Effect.run(Effect.context(Svc).pipe(Layer.provideTo(failL)));
    expect(Exit.isFailure(e1) && e1.error).toBe('boom');

    const throwL = Layer.effect(
      Svc,
      Effect.make<string, never, never>(() => {
        throw new Error('kaboom');
      })
    );
    const e2 = Effect.run(Effect.context(Svc).pipe(Layer.provideTo(throwL)));
    expect(describeExit(e2)).toBe('Failure:UE(kaboom)');
  });

  it('mid-diamond 실패 시 이미 acquire된 finalizer가 정확히 1회 해제', () => {
    const order: string[] = [];
    const SvcA = createContext('SvcA')<string>();
    const SvcB = createContext('SvcB')<string>();
    const A = Layer.effect(
      SvcA,
      Effect.make<string, never, never>(env => {
        order.push('A-acquired');
        env.scope.addFinalizer(() => order.push('A-final'));
        return { _tag: 'Value', value: 'a' };
      })
    );
    const B = Layer.effect(SvcB, Effect.fail('boom'));
    const exit = Effect.run(
      Effect.context(SvcA).pipe(Layer.provideTo(A.merge(B)))
    );
    expect(Exit.isFailure(exit) && exit.error).toBe('boom');
    expect(order).toEqual(['A-acquired', 'A-final']); // 누수 없음, 이중 실행 없음
  });

  it('Stream transport에서도 mid-diamond 실패 시 이미 acquire된 finalizer가 정확히 1회 해제', () => {
    const order: string[] = [];
    const SvcA = createContext('SvcA')<string>();
    const SvcB = createContext('SvcB')<string>();
    const A = Layer.effect(
      SvcA,
      Effect.make<string, never, never>(env => {
        env.scope.addFinalizer(() => order.push('A-final'));
        return { _tag: 'Value', value: 'a' };
      })
    );
    const B = Layer.effect(SvcB, Effect.fail('boom'));
    const program = Stream.fromEffect(Effect.context(SvcA));
    const { exit } = collect(program.pipe(Layer.provideTo(A.merge(B))));
    expect(Exit.isFailure(exit) && exit.error).toBe('boom');
    expect(order).toEqual(['A-final']);
  });

  it('Stream transport에서 빌더 throw는 Failure(UnknownError)이고 defect가 원래 throw다', () => {
    const Svc = createContext('Svc')<string>();
    const kaboom = new Error('kaboom');
    const throwL = Layer.effect(
      Svc,
      Effect.make<string, never, never>(() => {
        throw kaboom;
      })
    );
    const { exit } = collect(
      Stream.fromEffect(Effect.context(Svc)).pipe(Layer.provideTo(throwL))
    );
    expect(Exit.isFailure(exit) && Exit.isUnknownError(exit.error)).toBe(true);
    if (Exit.isFailure(exit) && Exit.isUnknownError(exit.error)) {
      expect(exit.error.defect).toBe(kaboom);
    }
  });

  it('Emit을 낸 빌더는 unexpected emit in layer builder 결함으로 끝난다', () => {
    const Svc = createContext('Svc')<number>();
    const layer = Layer.effect(
      Svc,
      Effect.make<number, never, never>(() => ({ _tag: 'Emit', value: 1 }))
    );
    const exit = Effect.run(Effect.context(Svc).pipe(Layer.provideTo(layer)));
    expect(defectOf(exit)).toEqual(
      new Error('unexpected emit in layer builder')
    );
  });

  it('build 실패 갈래는 Start 중 Cancel한 sink에 Terminate를 보내지 않는다', () => {
    const Svc = createContext('Svc')<string>();
    const failL = Layer.effect(Svc, Effect.fail('boom'));
    const r = recordSignals<string, string>(undefined, undefined, {
      onStart: talkback => talkback(TalkbackKind.Cancel),
    });
    Stream.fromEffect(Effect.context(Svc))
      .pipe(Layer.provideTo(failL))
      .run(makeRootEnv(), r.sink);
    expect(r.log).toEqual(['Start']);
  });
});

describe('Layer — 표면', () => {
  it('Layer에는 static merge가 없다 — 인스턴스 a.merge(b) 하나다', () => {
    expect('merge' in Layer).toBe(false);
  });
});

// 타입 전용(미실행) — static merge 별칭이 없다는 증인.
function _noStaticMergeTypeTests() {
  const SvcA = createContext('SvcA')<string>();
  const SvcB = createContext('SvcB')<string>();
  const A = Layer.succeed(SvcA, 'a');
  const B = Layer.succeed(SvcB, 'b');
  // @ts-expect-error static merge는 없다
  Layer.merge(A, B);
  A.merge(B);
}
void _noStaticMergeTypeTests;

// 타입 전용(미실행) — 빌더의 RIn이 program R로 흘러 run 게이트에 막힌다.
function _builderRequirementTypeTests() {
  const Dep = createContext('Dep')<number>();
  const Svc = createContext('Svc')<string>();
  const svcL = Layer.effect(
    Svc,
    Effect.gen(function* () {
      const d = yield* Effect.context(Dep);
      return `svc:${d}`;
    })
  );
  // @ts-expect-error layer RIn=Dep가 program R로 흘러 never가 아니므로 run 게이트 위반
  Effect.run(Effect.context(Svc).pipe(Layer.provideTo(svcL)));
}
void _builderRequirementTypeTests;
