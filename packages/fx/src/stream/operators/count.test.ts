import { describe, expect, it } from 'vite-plus/test';

import { Exit } from '@/core/exit';
import { Stream } from '@/stream';
import { collect } from '@/test-utils';

describe('개수 인자는 생성 시점 RangeError 규칙 하나를 따른다', () => {
  it('take(NaN)·take(-1)·take(1.5)는 구독 없이 RangeError다', () => {
    for (const n of [Number.NaN, -1, 1.5]) {
      expect(() => Stream.of(1, 2, 3).take(n)).toThrow(RangeError);
    }
  });

  it('take(Infinity)는 모든 값을 흘리고 Success로 끝난다', () => {
    const { values, exit } = collect(Stream.of(1, 2, 3).take(Infinity));
    expect(values).toEqual([1, 2, 3]);
    expect(Exit.isSuccess(exit)).toBe(true);
  });

  it('skip(Infinity)는 아무것도 내지 않고 Success로 끝난다', () => {
    const { values, exit } = collect(Stream.of(1, 2, 3).skip(Infinity));
    expect(values).toEqual([]);
    expect(Exit.isSuccess(exit)).toBe(true);
  });

  it('flatMap의 concurrency가 1 이상의 정수나 Infinity가 아니면 RangeError다', () => {
    for (const concurrency of [0, -1, 1.5, Number.NaN]) {
      expect(() =>
        Stream.of(1, 2).flatMap(x => Stream.of(x), { concurrency })
      ).toThrow(RangeError);
    }
  });

  it('flatMap의 concurrency Infinity와 생략은 값을 낸다', () => {
    const viaInfinity = collect(
      Stream.of(1, 2).flatMap(x => Stream.of(x), { concurrency: Infinity })
    );
    expect(viaInfinity.values).toEqual([1, 2]);
    expect(Exit.isSuccess(viaInfinity.exit)).toBe(true);
    const viaDefault = collect(Stream.of(1, 2).flatMap(x => Stream.of(x)));
    expect(viaDefault.values).toEqual([1, 2]);
    expect(Exit.isSuccess(viaDefault.exit)).toBe(true);
  });

  it('오류 메시지가 연산자 이름과 인자 이름을 싣는다', () => {
    expect(() => Stream.of(1).take(Number.NaN)).toThrow(/'take' n/);
    expect(() =>
      Stream.of(1).flatMap(x => Stream.of(x), { concurrency: 0 })
    ).toThrow(/'flatMap' concurrency/);
  });
});
