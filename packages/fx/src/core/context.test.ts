import { describe, expect, it } from 'vite-plus/test';

import {
  type Context,
  type ContextRegistry,
  createContext,
  emptyContext,
  isServiceNotProvidedError,
} from '@/core/context';
import { type Env, makeRootEnv } from '@/core/env';
import { Effect } from '@/effect';
import * as publicBarrel from '@/index';
import { Layer } from '@/layer';
import { Runtime } from '@/runtime';
import { Stream } from '@/stream';
import type { Sink } from '@/stream/types';
import { defectOf } from '@/test-utils';

interface Base {
  readonly a: number;
}
interface Rich extends Base {
  readonly b: string;
}

const Multiplier = createContext('Multiplier')<number>();
const Count = createContext('Count')<number>();
const BaseCtx = createContext('Base')<Base>();
const RichCtx = createContext('Rich')<Rich>();
const Anything = createContext('Anything')<unknown>();
const needM = Stream.fromEffect(Effect.context(Multiplier));

// 타입 전용(미실행) — R=never 게이트는 루트 env·빈 레지스트리·Stream.make 세탁 어디서도 열리지 않는다.
function _requirementGateWitnesses(
  sink: Sink<number, never>,
  richer: Env<typeof Multiplier | typeof Count>
) {
  // @ts-expect-error 루트 env는 Multiplier를 제공하지 않는다
  needM.run(makeRootEnv(), sink);
  // @ts-expect-error Env<never>는 요구가 있는 자리에 들어가지 않는다
  const narrowed: Env<typeof Multiplier> = makeRootEnv();
  // @ts-expect-error 빈 레지스트리는 Multiplier를 제공하지 않는다
  const registry: ContextRegistry<typeof Multiplier> = emptyContext;
  // @ts-expect-error add는 문맥에서 C를 추론하지 않는다 — R은 C를 명시할 때만 늘어난다
  needM.run({ ...makeRootEnv(), context: emptyContext.add(Count, 3) }, sink);
  needM.run(
    {
      ...makeRootEnv(),
      context: emptyContext.add<typeof Multiplier>(Multiplier, 2),
    },
    sink
  );
  Stream.make<number, never, never>((env, downstream) => {
    // @ts-expect-error R=never로 선언한 소스의 env는 요구가 있는 상류를 구동하지 못한다
    needM.run(env, downstream);
  });
  const fine: Env<typeof Multiplier> = richer;
  void [narrowed, registry, fine];
}
void _requirementGateWitnesses;

// 타입 전용(미실행) — R에는 값 타입이 아니라 Context 타입이 실려 key가 다르면 서로를 지우지 못한다.
function _identityWitnesses(rich: Rich) {
  // @ts-expect-error Count는 값 타입이 같아도 Multiplier 요구를 지우지 못한다
  needM.provide(Count, 3).subscribe({});
  const needRich = Stream.fromEffect(Effect.context(RichCtx));
  // @ts-expect-error 상위 타입 서비스는 하위 타입 서비스 요구를 지우지 못한다
  needRich.provide(BaseCtx, { a: 1 }).subscribe({});
  // @ts-expect-error unknown 값 서비스도 다른 key의 요구를 지우지 못한다
  needM.provide(Anything, 0).subscribe({});
  // @ts-expect-error Effect 축도 같다
  Effect.run(Effect.context(Multiplier).provide(Count, 3));
  const countLayer = Layer.succeed(Count, 3);
  const viaLayer = Effect.context(Multiplier).pipe(Layer.provideTo(countLayer));
  // @ts-expect-error Layer 출력도 key 단위로 지운다
  Effect.run(viaLayer);
  const leftover = Layer.effect(Count, Effect.context(Multiplier));
  // @ts-expect-error 다른 key를 먹이면 RIn이 남아 Runtime.make가 거부한다
  Runtime.make(leftover.provide(countLayer));
  const rt = Runtime.make(countLayer);
  // @ts-expect-error Runtime은 Count만 제공한다
  rt.get(Multiplier);
  // @ts-expect-error Runtime은 Count만 제공한다
  rt.run(Effect.context(Multiplier));
  // @ts-expect-error 넓은 string key는 정체성이 없어 받지 않는다
  createContext('x' as string);
  // @ts-expect-error key를 넓혀 올려 치면 그 provide가 모든 number 요구를 지운다
  const wide: Context<string, number> = Multiplier;
  // @ts-expect-error 같은 key라도 T가 다르면 다른 서비스다
  const otherT: Context<'Multiplier', string> = Multiplier;

  needM.provide(Multiplier, 3).subscribe({});
  Stream.fromEffect(Effect.context(BaseCtx))
    .provide(BaseCtx, rich)
    .subscribe({});
  const chained = leftover.provide(Layer.succeed(Multiplier, 2));
  const counted: number = Runtime.make(chained).get(Count);
  void [wide, otherT, counted];
}
void _identityWitnesses;

// 타입 전용(미실행) — Layer 출력·Runtime도 제공 집합이라 더 많이 제공한다고 올려 치지 못한다.
function _providedSetWitnesses() {
  // @ts-expect-error Multiplier만 내는 Layer는 Count까지 제공한다고 올려 칠 수 없다
  const layerLie: Layer<typeof Multiplier | typeof Count, never, never> =
    Layer.succeed(Multiplier, 1);
  // @ts-expect-error Runtime도 같다
  const runtimeLie: Runtime<typeof Multiplier | typeof Count> = Runtime.make(
    Layer.succeed(Multiplier, 1)
  );
  Effect.make<number, never, never>(env => {
    // @ts-expect-error R=never로 선언한 Effect.make의 env는 요구가 있는 스트림을 구동하지 못한다
    needM.run(env, () => {});
    return { _tag: 'Value', value: 0 };
  });
  const both = Layer.succeed(Multiplier, 1).merge(Layer.succeed(Count, 2));
  const layerFine: Layer<typeof Multiplier> = both;
  const runtimeFine: Runtime<typeof Multiplier> = Runtime.make(both);
  void [layerLie, runtimeLie, layerFine, runtimeFine];
}
void _providedSetWitnesses;

describe('Context — 서비스 정체성', () => {
  it('미제공 오류는 서비스 key를 싣고 터미널에서는 UnknownError의 defect로 온다', () => {
    const exit = Effect.run(
      Effect.make<number, never, never>(env => ({
        _tag: 'Value',
        value: env.context.get(Multiplier),
      }))
    );
    const defect = defectOf(exit);
    expect(isServiceNotProvidedError(defect)).toBe(true);
    expect(isServiceNotProvidedError(defect) && defect.key).toBe('Multiplier');
    expect(isServiceNotProvidedError(defect) && defect.message).toBe(
      'Service not provided: Multiplier'
    );
  });

  it('같은 key로 두 번 만든 Context는 타입은 같고 런타임은 다른 서비스다 — key는 유일하게 짓는다', () => {
    const DupA = createContext('Dup')<number>();
    const DupB = createContext('Dup')<number>();
    const exit = Effect.run(Effect.context(DupB).provide(DupA, 1));
    const defect = defectOf(exit);
    expect(isServiceNotProvidedError(defect)).toBe(true);
    expect(isServiceNotProvidedError(defect) && defect.key).toBe('Dup');
  });

  it('key는 런타임 필드로도 남는다', () => {
    expect(Multiplier.key).toBe('Multiplier');
    expect(Multiplier.id.description).toBe('Multiplier');
  });
});

function _registryLookupTypeTests(registry: ContextRegistry<never>) {
  const Probe = createContext('Probe')<number>();
  // @ts-expect-error 조회 길은 get과 getReference 둘이다 — 있는지 먼저 묻는 길은 없다
  registry.has(Probe);
}
void _registryLookupTypeTests;

describe('공개 표면', () => {
  it('배럴의 createContext는 core의 것이다', () => {
    expect(publicBarrel.createContext).toBe(createContext);
  });
});
