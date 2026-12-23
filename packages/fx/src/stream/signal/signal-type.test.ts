import { describe, expect, it } from 'vite-plus/test';

import { type ReadonlySignal, Signal, Stream } from '@/index';

type Mode = 'light' | 'dark';

const resetTo = (target: Signal<string>, value: string): void => {
  target.set(value);
};

const link = <T>(from: Signal<T>, to: Signal<T>): void => {
  to.set(from.get());
};

const readWide = (source: ReadonlySignal<string>): string => source.get();

/**
 * Signal은 T에 불변이다 — 좁은 신호가 넓은 Signal 자리에 들어가면 받는 쪽이 아무 값이나 set한다.
 * in out과 함수 속성 set이 저마다 이 다섯 자리를 세우므로, set을 메서드로 되돌리고 in out까지 지워야
 * 다섯 지시문이 미사용으로 붉는다. 실재하지 않는 대입이라 실행하지 않는다.
 */
function _invariantSignalWitnesses() {
  const mode = Signal.make<Mode>('light');
  const count = Signal.make(1);

  // @ts-expect-error 좁은 신호를 넓은 Signal 인자로 넘긴다
  resetTo(mode, 'sepia');

  // @ts-expect-error 좁은 신호를 넓은 Signal 변수에 대입한다
  const wide: Signal<string> = mode;

  // @ts-expect-error 같은 T여야 하는 두 인자에 다른 T의 신호를 넘긴다
  link(Signal.make<number | string>('s'), count);

  const all: Record<string, Signal<unknown>> = {
    // @ts-expect-error 레코드에 모으며 좁은 신호를 Signal<unknown>으로 넓힌다
    mode,
    // @ts-expect-error 같은 레코드의 다른 좁은 신호도 넓히지 못한다
    count,
  };
  void wide;
  void all;
}
void _invariantSignalWitnesses;

/**
 * Signal은 구현 클래스의 별칭이 아니라 공개 인터페이스라 Stream의 하위 클래스가 구현할 수 있다.
 * 구현 클래스의 별칭으로 되돌리면 그 클래스의 비공개 멤버가 없어 implements가 붉는다.
 */
abstract class _SubclassSignal<T>
  extends Stream<T, never, never>
  implements Signal<T>
{
  abstract get(): T;
  abstract set(value: T): void;
  abstract asStream(): Stream<T, never, never>;
}
void _SubclassSignal;

/**
 * 교차 타입을 거쳐 구조 비교로 떨어져도 Signal은 넓어지지 않는다. set이 함수 속성이라 매개변수가
 * 반변으로 비교되기 때문이다. set을 메서드로 되돌리면 양쪽 비교가 되어 지시문이 미사용으로 붉는다.
 */
function _intersectionInvariantWitness() {
  const tagged = Object.assign(Signal.make<Mode>('light'), { meta: 1 });
  // @ts-expect-error 교차 타입을 거친 좁은 신호를 넓은 Signal 변수에 대입한다
  const wide: Signal<string> = tagged;
  void wide;
}
void _intersectionInvariantWitness;

describe('Signal의 공개 타입', () => {
  it('Signal.make의 값은 넓은 ReadonlySignal 자리로 넘기고 대입해도 같은 셀을 읽는다', () => {
    const mode = Signal.make<Mode>('light');
    const readable: ReadonlySignal<string> = mode;
    const seen: string[] = [];
    const dispose = readable.subscribe({ next: value => seen.push(value) });

    mode.set('dark');

    expect(readWide(mode)).toBe('dark');
    expect(readable.get()).toBe('dark');
    expect(seen).toEqual(['light', 'dark']);
    dispose();
  });

  it('좁은 ReadonlySignal도 넓은 ReadonlySignal 자리로 넘기고 대입한다', () => {
    const mode = Signal.make<Mode>('light');
    const narrow: ReadonlySignal<Mode> = mode;
    const wide: ReadonlySignal<string> = narrow;

    mode.set('dark');

    expect(readWide(narrow)).toBe('dark');
    expect(wide.get()).toBe('dark');
  });

  it('같은 T의 Signal끼리는 불변성 안에서 그대로 오간다', () => {
    const from = Signal.make('a');
    const to: Signal<string> = Signal.make('b');

    link(from, to);
    resetTo(from, 'c');

    expect([from.get(), to.get()]).toEqual(['c', 'a']);
  });
});
