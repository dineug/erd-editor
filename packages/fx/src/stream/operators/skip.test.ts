import { describe, expect, it } from 'vite-plus/test';

import { Exit } from '@/core/exit';
import { Stream } from '@/stream';
import { collect } from '@/test-utils';

describe('skip operator', () => {
  it('처음 n개를 버리고 이후를 그대로 흘린다', () => {
    const { exit, values } = collect(Stream.of(1, 2, 3, 4, 5).skip(2));
    expect(values).toEqual([3, 4, 5]);
    expect(Exit.isSuccess(exit)).toBe(true);
  });

  it('n=0이면 아무것도 버리지 않는다', () => {
    expect(collect(Stream.of(1, 2, 3).skip(0)).values).toEqual([1, 2, 3]);
  });

  it('n이 음수거나 정수가 아니면 RangeError다', () => {
    for (const n of [-1, 1.5, Number.NaN]) {
      expect(() => Stream.of(1, 2, 3).skip(n)).toThrow(RangeError);
    }
  });

  it('n이 길이 이상이면 전부 버리고 Success로 끝난다', () => {
    const { exit, values } = collect(Stream.of(1, 2, 3).skip(10));
    expect(values).toEqual([]);
    expect(Exit.isSuccess(exit)).toBe(true);
  });

  it('map/take와 합성된다', () => {
    const { values } = collect(Stream.of(1, 2, 3, 4, 5, 6).skip(2).take(3));
    expect(values).toEqual([3, 4, 5]);
  });

  it('Cold 규칙 1: 재구독 시 skipped 카운터가 리셋된다', () => {
    const s = Stream.of(1, 2, 3, 4).skip(2);
    expect(collect(s).values).toEqual([3, 4]);
    expect(collect(s).values).toEqual([3, 4]); // 공유 오염 없음
  });

  it('drop 별칭은 없다 — skip 하나다', () => {
    expect('drop' in Stream).toBe(false);
    expect('drop' in Stream.of(1)).toBe(false);
  });
});

// 타입 전용(미실행) — drop 별칭이 타입 표면에도 없다는 증인.
function _noDropTypeTests() {
  // @ts-expect-error drop 별칭은 없다 — skip을 쓴다
  Stream.of(1).drop(1);
}
void _noDropTypeTests;
