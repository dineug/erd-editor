import fc from 'fast-check';
import { describe, expect, it } from 'vite-plus/test';

import { Exit, Stream } from '@/index';
import { collect } from '@/test-utils';

/** 배열 위의 기준 — 바로 앞 원소와 Object.is로 같으면 버린다. Stream과 구독을 거치지 않는다. */
const dropRepeats = <A>(values: readonly A[]): A[] =>
  values.filter(
    (value, index) => index === 0 || !Object.is(values[index - 1], value)
  );

const element = fc.constantFrom<unknown>(
  0,
  -0,
  1,
  2,
  Number.NaN,
  undefined,
  null,
  'a',
  'b'
);

describe('distinctUntilChanged property', () => {
  it('무작위 값 열에서 배열 오라클과 같은 열을 내고 Success로 끝난다', () => {
    fc.assert(
      fc.property(fc.array(element, { maxLength: 40 }), values => {
        const { exit, values: emitted } = collect(
          Stream.fromIterable(values).distinctUntilChanged()
        );
        expect(emitted).toEqual(dropRepeats(values));
        expect(Exit.isSuccess(exit)).toBe(true);
      })
    );
  });
});
