import { describe, expect, it } from 'vite-plus/test';

import {
  assertNever,
  type EffectInstruction,
  makeInstruction,
} from '@/core/instruction';

const valueOf = <A>(value: A): EffectInstruction<A, never, never> =>
  makeInstruction<A, never, never>(() => ({ _tag: 'Value', value }));

describe('assertNever', () => {
  it('소진되지 않은 태그가 런타임에 닿으면 던진다', () => {
    expect(() => assertNever('Leak' as never)).toThrow(
      'unreachable: a union tag was left unhandled'
    );
  });
});

describe('SingleShotGen', () => {
  it('throw는 받은 값을 그 자리에서 던지고 이터레이터를 닫는다', () => {
    const iterator = valueOf(1)[Symbol.iterator]();
    const boom = new Error('boom');
    expect(() => iterator.throw?.(boom)).toThrow(boom);
    expect(iterator.next(7)).toEqual({ done: true, value: 7 });
  });

  it('yield* 위임 중 바깥 throw는 그 yield* 자리에서 다시 던져진다', () => {
    const instruction = valueOf(1);
    function* body(): Generator<unknown, unknown, unknown> {
      try {
        yield* instruction;
        return 'resumed';
      } catch (error) {
        return error;
      }
    }
    const gen = body();
    expect(gen.next().value).toBe(instruction);
    expect(gen.throw('boom')).toEqual({ done: true, value: 'boom' });
  });
});

describe('InstructionProto.pipe', () => {
  it('raw instruction에서 시작해 함수를 왼쪽부터 차례로 적용한다', () => {
    const instruction = valueOf(1);
    const second = valueOf(2);
    const third = valueOf(3);
    const seen: unknown[] = [];
    const result = instruction.pipe(
      self => {
        seen.push(self);
        return second;
      },
      prev => {
        seen.push(prev);
        return third;
      }
    );
    expect(seen).toEqual([instruction, second]);
    expect(result).toBe(third);
  });

  it('인자가 없으면 자기 자신을 돌려준다', () => {
    const instruction = valueOf(1);
    expect(instruction.pipe()).toBe(instruction);
  });
});
