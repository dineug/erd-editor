import { Exit } from '@/core/exit';
import { operator } from '@/stream/operator';
import { requireCount } from '@/stream/operators/_count';
import type { Source } from '@/stream/types';

/**
 * 값을 size개씩 배열로 묶어 emit한다. Source<A> → Source<A[]>. size는 1 이상의 정수이고 어기면 생성 시점 RangeError다.
 * 종료 시 잔여 버퍼는 마지막 청크로 flush한다(Failure/Interrupt면 잔여를 버린다).
 *
 * @example
 * ```ts
 * Stream.fromIterable([1, 2, 3, 4, 5]).chunk(2); // [1,2], [3,4], [5]
 * ```
 * ```text
 * source: -1-2-3-4-5---|
 *         chunk(2)
 * result: ---[1,2]-[3,4]-([5]|)
 * ```
 */
export function chunk(size: number) {
  const n = requireCount('chunk', 'size', size, { min: 1, infinite: false });
  return <A, E, R>(source: Source<A, E, R>): Source<A[], E, R> =>
    operator<A, A[]>(ctx => {
      let buffer: A[] = []; // per-subscription 상태

      /** 모인 청크 방출 — push 전에 리셋해 동기 재진입에 안전. */
      const emitChunk = () => {
        const full = buffer;
        buffer = [];
        ctx.push(full);
      };

      ctx.subscribe({
        mode: 'relay',
        next: value => {
          buffer.push(value);
          if (buffer.length >= n) {
            emitChunk();
          }
        },
        terminate: exit => {
          if (Exit.isSuccess(exit) && buffer.length > 0) {
            emitChunk(); // 잔여 flush — 종료보다 먼저 나간다
          }
          ctx.terminate(exit); // Failure/Interrupt면 미충족 잔여는 내지 않는다 — 이미 낸 청크 뒤에 종료가 간다
        },
      });
    })(source);
}
