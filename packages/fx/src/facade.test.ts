import { describe, expect, it } from 'vite-plus/test';

import { createContext } from '@/core/context';
import { Exit } from '@/core/exit';
import { Effect } from '@/effect';
import { Stream } from '@/stream';
import type { Source } from '@/stream/types';
import { collect } from '@/test-utils';

type FooError = { _tag: 'Foo'; foo: string };
const Config = createContext('Config')<{ name: string }>();

describe('클래스 파사드', () => {
  it('메서드 체인은 람다 annotation 없이 추론되고 map·filter·scan·take가 차례로 값을 낸다', () => {
    // this-anchored 추론: 람다 인자에 annotation이 없어도 추론된다.
    const { values, exit } = collect(
      Stream.of(1, 2, 3, 4, 5)
        .map(x => x + 1)
        .filter(x => x % 2 === 0)
        .scan((acc, x) => acc + x, 0)
        .take(2)
    );
    expect(values).toEqual([2, 6]); // (2),(2+4)
    expect(Exit.isSuccess(exit)).toBe(true);
  });

  it('flatMap 메서드', () => {
    const { values } = collect(
      Stream.of(1, 2).flatMap(x => Stream.of(x * 10, x * 10 + 1))
    );
    expect(values).toEqual([10, 11, 20, 21]);
  });

  it('catchTag 메서드 — handler 인자가 this의 E에서 추론된다(annotation 불필요)', () => {
    const { values } = collect(
      Stream.fail<FooError>({ _tag: 'Foo', foo: 'hi' }).catchTag('Foo', e =>
        Stream.of(e.foo)
      )
    );
    expect(values).toEqual(['hi']);
  });

  it('provide 메서드로 R을 소거한다', () => {
    const program: Stream<string, never, never> = Stream.fromEffect(
      Effect.context(Config)
    )
      .map(c => c.name)
      .provide(Config, { name: 'alice' });
    const { values } = collect(program);
    expect(values).toEqual(['alice']);
  });

  it('mapError 메서드', () => {
    const mapped = collect(Stream.fail(1).mapError(n => `e${n}`));
    expect(Exit.isFailure(mapped.exit) && mapped.exit.error).toBe('e1');
  });

  it('.pipe 탈출구는 메서드와 공존한다 — 커스텀 operator는 Source 변환이다', () => {
    // .pipe는 Source → Source operator를 받는다(standalone op 합성으로 작성).
    const double = <E, R>(s: Source<number, E, R>): Source<number, E, R> =>
      Stream.map((x: number) => x * 2)(s);
    const { values } = collect(Stream.of(1, 2, 3).pipe(double).take(2));
    expect(values).toEqual([2, 4]);
  });

  it('withSpan 메서드는 투명하다', () => {
    const { values } = collect(
      Stream.of(1, 2)
        .withSpan('s')
        .map(x => x + 1)
    );
    expect(values).toEqual([2, 3]);
  });
});
