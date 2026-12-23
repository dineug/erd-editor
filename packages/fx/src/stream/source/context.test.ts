import { describe, expect, it } from 'vite-plus/test';

import {
  createContext,
  isServiceNotProvidedError,
  type ServiceNotProvidedError,
} from '@/core/context';
import { makeRootEnv } from '@/core/env';
import { Exit, type UnknownError } from '@/core/exit';
import { Effect } from '@/effect';
import { Layer } from '@/layer';
import { Stream } from '@/stream';
import { Subject } from '@/stream/subject';
import { TalkbackKind } from '@/stream/types';
import {
  captureUnhandled,
  collect,
  defectOf,
  recordSignals,
} from '@/test-utils';

interface Config {
  readonly name: string;
}

const Config = createContext('Stream.context/Config')<Config>();
const Count = createContext('Stream.context/Count')<{ count: number }>();

/** 요구가 R에 실린다 — 다 갚지 않으면 구독할 수 없다. */
function _typeWitnesses() {
  const both: Stream<string, never, typeof Config | typeof Count> =
    Stream.context(Config).flatMap(({ name }) =>
      Stream.context(Count).map(({ count }) => `${name}${count}`)
    );
  // @ts-expect-error — Config가 남았다
  Stream.context(Config).subscribe();
  // @ts-expect-error — Count가 남았다
  both.provide(Config, { name: 'a' }).subscribe();
  both.provide(Config, { name: 'a' }).provide(Count, { count: 1 }).subscribe();
}
void _typeWitnesses;

/** 타입 게이트를 우회한 JS 호출자의 모양이다. */
const unprovided = () =>
  Stream.context(Config) as unknown as Stream<Config, never, never>;

describe('Stream.context', () => {
  it('제공된 서비스를 값 하나로 내고 완료한다', () => {
    const service = { name: 'a' };
    const { values, exit } = collect(
      Stream.context(Config).provide(Config, service)
    );
    expect(values).toHaveLength(1);
    expect(values[0]).toBe(service);
    expect(exit).toBe(Exit.success);
  });

  it('같은 스트림을 다르게 제공하면 구독마다 제 서비스를 본다', () => {
    const named = Stream.context(Config).map(({ name }) => name);
    expect(collect(named.provide(Config, { name: 'a' })).values).toEqual(['a']);
    expect(collect(named.provide(Config, { name: 'b' })).values).toEqual(['b']);
  });

  it('가까운 provide가 이기고, Layer로도 제공된다', () => {
    const named = Stream.context(Config).map(({ name }) => name);
    expect(
      collect(
        named
          .provide(Config, { name: 'inner' })
          .provide(Config, { name: 'outer' })
      ).values
    ).toEqual(['inner']);
    expect(
      collect(
        named.pipe(Layer.provideTo(Layer.succeed(Config, { name: 'layer' })))
      ).values
    ).toEqual(['layer']);
  });

  it('핫 소스와 합쳐 늦게 연 inner도 그 구독의 서비스를 본다', () => {
    const source = Subject.make<number>();
    const seen: string[] = [];
    source
      .concatMap(n => Stream.context(Config).map(({ name }) => `${name}${n}`))
      .provide(Config, { name: 'a' })
      .subscribe(v => seen.push(v));
    source.push(1);
    source.push(2);
    expect(seen).toEqual(['a1', 'a2']);
  });

  it('미제공이면 Failure(ServiceNotProvidedError)로 끝난다 — fromEffect(Effect.context)와 같은 자리다', () => {
    const viaEffect = Stream.fromEffect(
      Effect.context(Config)
    ) as unknown as Stream<Config, never, never>;
    for (const stream of [unprovided(), viaEffect]) {
      const { values, exit } = collect(stream);
      expect(values).toEqual([]);
      const defect = defectOf(exit);
      expect(isServiceNotProvidedError(defect)).toBe(true);
      expect((defect as ServiceNotProvidedError).key).toBe(
        'Stream.context/Config'
      );
    }
  });

  it('Start 중 Cancel한 하류에는 값도 미제공 종료도 보내지 않는다', () => {
    const cancelOnStart = () =>
      recordSignals<Config, never>(undefined, undefined, {
        onStart: talkback => talkback(TalkbackKind.Cancel),
      });
    const provided = cancelOnStart();
    Stream.context(Config)
      .provide(Config, { name: 'a' })
      .run(makeRootEnv(), provided.sink);
    const missing = cancelOnStart();
    unprovided().run(makeRootEnv(), missing.sink);
    expect([provided.log, missing.log]).toEqual([['Start'], ['Start']]);
  });

  it('미제공 결함을 하류 catchAll이 잡고, 처리자가 없으면 보고된다', async () => {
    const caught: UnknownError[] = [];
    const { values, exit } = collect(
      unprovided().catchAll(error => {
        caught.push(error);
        return Stream.of({ name: 'fallback' });
      })
    );
    expect(values).toEqual([{ name: 'fallback' }]);
    expect(exit).toBe(Exit.success);
    expect(caught.map(e => isServiceNotProvidedError(e.defect))).toEqual([
      true,
    ]);

    const captured = captureUnhandled();
    try {
      expect(() => unprovided().subscribe()).not.toThrow();
      await captured.flush();
      expect(captured.errors.map(isServiceNotProvidedError)).toEqual([true]);
    } finally {
      captured.restore();
    }
  });
});
