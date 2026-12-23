import { describe, expect, it } from 'vite-plus/test';

import { Exit } from '@/core/exit';
import { Stream } from '@/stream';
import { collect } from '@/test-utils';

describe('slice operator', () => {
  it('slice(2, 5)는 [2, 3, 4]를 흘린다(반열린 구간)', () => {
    const { exit, values } = collect(
      Stream.of(0, 1, 2, 3, 4, 5, 6, 7, 8, 9).slice(2, 5)
    );
    expect(values).toEqual([2, 3, 4]);
    expect(Exit.isSuccess(exit)).toBe(true);
  });

  it('end를 생략하면 start부터 끝까지 흘린다', () => {
    const { exit, values } = collect(
      Stream.of(0, 1, 2, 3, 4, 5, 6, 7, 8, 9).slice(3)
    );
    expect(values).toEqual([3, 4, 5, 6, 7, 8, 9]);
    expect(Exit.isSuccess(exit)).toBe(true);
  });

  it('end <= start면 빈 슬라이스 + Success로 끝난다', () => {
    const { exit, values } = collect(
      Stream.of(0, 1, 2, 3, 4, 5, 6, 7, 8, 9).slice(5, 5)
    );
    expect(values).toEqual([]);
    expect(Exit.isSuccess(exit)).toBe(true);
  });

  it('end < start도 빈 슬라이스 + Success로 끝난다', () => {
    const { exit, values } = collect(
      Stream.of(0, 1, 2, 3, 4, 5, 6, 7, 8, 9).slice(5, 2)
    );
    expect(values).toEqual([]);
    expect(Exit.isSuccess(exit)).toBe(true);
  });

  it('음수 start는 배열처럼 읽지 않고 RangeError다', () => {
    const s = Stream.of(0, 1, 2, 3, 4, 5, 6, 7, 8, 9);
    expect(() => s.slice(-3, 3)).toThrow(RangeError);
    expect(() => s.slice(0, -1)).toThrow(/'slice' end/);
  });

  it('소수 인자는 RangeError다', () => {
    const s = Stream.of(0, 1, 2, 3, 4, 5, 6, 7, 8, 9);
    expect(() => s.slice(1.9, 4.9)).toThrow(/'slice' start/);
    expect(() => s.slice(1, 4.9)).toThrow(/'slice' end/);
  });

  it('Cold 규칙 1: 재구독 시 동일 슬라이스가 반복된다', () => {
    const s = Stream.of(0, 1, 2, 3, 4, 5, 6, 7, 8, 9).slice(2, 5);
    expect(collect(s).values).toEqual([2, 3, 4]);
    expect(collect(s).values).toEqual([2, 3, 4]); // 공유 오염 없음
  });
});
