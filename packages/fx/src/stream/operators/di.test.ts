import { describe, expect, it } from 'vite-plus/test';

import { createContext, isServiceNotProvidedError } from '@/core/context';
import { Exit, type UnknownError } from '@/core/exit';
import { Effect } from '@/effect';
import { Stream } from '@/stream';
import { collect } from '@/test-utils';

interface Config {
  name: string;
}
const Config = createContext('Config')<Config>();
const Multiplier = createContext('Multiplier')<number>();

describe('DI — createContext / context / Ctx.provide', () => {
  it('context + provide 라운드트립(fromEffect로 Stream 승격)', () => {
    const program = Stream.fromEffect(Effect.context(Config)).map(
      (c: Config) => c.name
    );
    const provided = program.provide(Config, { name: 'alice' });
    const { exit, values } = collect(provided);
    expect(values).toEqual(['alice']);
    expect(Exit.isSuccess(exit)).toBe(true);
  });

  it('미provide면 R이 never가 아니라 컴파일 에러(게이트), 런타임은 Die', () => {
    const program = Stream.fromEffect(Effect.context(Config));
    // @ts-expect-error: Config가 provide되지 않아 R이 never가 아니다.
    const { exit } = collect(program);
    expect(Exit.isFailure(exit) && Exit.isUnknownError(exit.error)).toBe(true);
    const defect =
      Exit.isFailure(exit) && Exit.isUnknownError(exit.error)
        ? exit.error.defect
        : undefined;
    expect(isServiceNotProvidedError(defect)).toBe(true);
    expect(isServiceNotProvidedError(defect) && defect.key).toBe('Config');
  });

  it('여러 서비스 요구는 union이 되고, 전부 provide하면 never', () => {
    const program = Stream.fromEffect(Effect.context(Multiplier)).flatMap(
      (m: number) =>
        Stream.fromEffect(Effect.context(Config)).map(
          (c: Config) => `${c.name} x${m}`
        )
    );
    const provided = program
      .provide(Multiplier, 3)
      .provide(Config, { name: 'bob' });
    const { values } = collect(provided);
    expect(values).toEqual(['bob x3']);
  });

  it('clone-on-write: 소스에 가까운(안쪽) provide가 이긴다', () => {
    const program = Stream.fromEffect(Effect.context(Config)).map(
      (c: Config) => c.name
    );
    const provided = program
      .provide(Config, { name: 'inner' })
      .provide(Config, { name: 'outer' });
    const { values } = collect(provided);
    expect(values).toEqual(['inner']);
  });

  it('재구독해도 provide가 격리된다(clone-on-write)', () => {
    const program = Stream.fromEffect(Effect.context(Config)).map(
      (c: Config) => c.name
    );
    const a = program.provide(Config, { name: 'a' });
    const b = program.provide(Config, { name: 'b' });
    expect(collect(a).values).toEqual(['a']);
    expect(collect(b).values).toEqual(['b']);
    expect(collect(a).values).toEqual(['a']); // 재구독 독립
  });

  it('서비스 값이 exec/함수 형태여도 data-last provide가 안전하다(M1)', () => {
    const Factory = createContext('Factory')<{ exec: () => number }>();
    const program = Stream.fromEffect(Effect.context(Factory)).map(f =>
      f.exec()
    );
    // 값 {exec} 는 과거 isProvideable로 self로 오취급될 수 있었다 — 인자 개수 분기로 안전.
    const provided = program.provide(Factory, { exec: () => 7 });
    expect(collect(provided).values).toEqual([7]);
  });

  it('Ctx.provide가 Stream으로 승격된 context op에도 적용된다', () => {
    // fromEffect(Effect.context(...))로 Stream 승격. context op는 co/stream 양쪽에서 동작.
    const provided = Stream.fromEffect(Effect.context(Config))
      .map((c: Config) => c.name.toUpperCase())
      .provide(Config, { name: 'carol' });
    expect(collect(provided).values).toEqual(['CAROL']);
  });
});

describe('DI — 미제공 서비스는 결함이다', () => {
  const program = Stream.fromEffect(Effect.context(Config));

  it('미제공 서비스는 터미널마다 정해진 모양으로 온다 — 가드는 그 모양대로 푼다', async () => {
    const terminated: unknown[] = [];
    // @ts-expect-error Config 미제공 — R이 never가 아니다
    program.subscribe({
      terminate: exit => {
        if (Exit.isFailure(exit)) {
          terminated.push(exit.error);
        }
      },
    });
    expect(terminated).toHaveLength(1);
    const fromSubscribe = terminated[0];
    expect(isServiceNotProvidedError(fromSubscribe)).toBe(false);
    expect(
      Exit.isUnknownError(fromSubscribe) &&
        isServiceNotProvidedError(fromSubscribe.defect)
    ).toBe(true);

    // @ts-expect-error Config 미제공 — R이 never가 아니다
    const iterator = program.toAsyncIterable();
    const reason: unknown = await iterator.next().then(
      () => undefined,
      (error: unknown) => error
    );
    expect(isServiceNotProvidedError(reason)).toBe(true);

    const observed: unknown[] = [];
    // @ts-expect-error Config 미제공 — R이 never가 아니다
    program.toObservable().subscribe({ error: e => observed.push(e) });
    expect(observed).toHaveLength(1);
    expect(isServiceNotProvidedError(observed[0])).toBe(true);

    const ended: unknown[] = [];
    let talkback: ((type: number) => void) | undefined;
    // @ts-expect-error Config 미제공 — R이 never가 아니다
    program.toCallbag()(0, (type: number, payload?: unknown) => {
      if (type === 0) {
        talkback = payload as (type: number) => void;
      }
      if (type === 2) {
        ended.push(payload);
      }
    });
    talkback?.(1);
    expect(ended).toHaveLength(1);
    expect(isServiceNotProvidedError(ended[0])).toBe(true);

    const recovered = Stream.gen(function* () {
      yield* Effect.context(Config);
    }).catchAll(e => Stream.of(e));
    // @ts-expect-error Config 미제공 — R이 never가 아니다
    const { values } = collect(recovered);
    expect(values).toHaveLength(1);
    const handled: UnknownError | undefined = values[0];
    expect(Exit.isUnknownError(handled)).toBe(true);
    expect(isServiceNotProvidedError(handled?.defect)).toBe(true);
  });

  it('catchTag는 ServiceNotProvidedError를 잡지 못한다 — 결함은 태그가 아니다', () => {
    let called = 0;
    const tagged = program.catchTag('ServiceNotProvidedError' as never, () => {
      called += 1;
      return Stream.of(0);
    });
    // @ts-expect-error Config 미제공 — R이 never가 아니다
    const { exit } = collect(tagged);
    expect(called).toBe(0);
    const defect =
      Exit.isFailure(exit) && Exit.isUnknownError(exit.error)
        ? exit.error.defect
        : undefined;
    expect(isServiceNotProvidedError(defect)).toBe(true);
  });

  // 타입 전용(미실행) — SNP는 TagOf에 없어 catchTag의 태그 자리가 거부한다.
  function _snpCatchTagWitnesses() {
    // @ts-expect-error ServiceNotProvidedError는 E의 태그가 아니다
    program.catchTag('ServiceNotProvidedError', () => Stream.of(0));
    program.catchTag('UnknownError', e => Stream.of(e.defect));
  }
  void _snpCatchTagWitnesses;
});
