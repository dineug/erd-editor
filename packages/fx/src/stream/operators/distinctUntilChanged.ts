import { operator } from '@/stream/operator';
import type { Source } from '@/stream/types';

/**
 * 바로 앞에 낸 값과 같은 값을 버린다(버릴 때 다음 값을 pull). 처음 값은 equals 없이 늘 낸다 — Signal에서
 * 시작한 사슬이면 Signal이 구독에 내는 첫 값이다. 같음은 equals(앞의 값, 다음 값)가 정하고 기본은
 * Object.is다. 견주는 앞의 값은 구독마다 따로 든다.
 *
 * @example
 * ```ts
 * Stream.of(1, 1, 2, 2, 1).distinctUntilChanged(); // 1, 2, 1
 * ```
 * ```text
 * source: -1-1-2-2-1-|
 *         distinctUntilChanged()
 * result: -1---2---1-|
 * ```
 */
export function distinctUntilChanged<A>(
  equals: (previous: A, next: A) => boolean = Object.is
) {
  return <E, R>(source: Source<A, E, R>): Source<A, E, R> =>
    operator<A, A>(ctx => {
      let primed = false;
      let previous: A;
      ctx.subscribe({
        mode: 'relay',
        next: value => {
          if (primed && equals(previous, value)) {
            return; // 드롭 — demand가 남아 엔진이 자동 재-pull
          }
          primed = true;
          previous = value;
          ctx.push(value);
        },
      });
    })(source);
}
