import type { Context } from '@/core/context';
import { failDefect } from '@/stream/source/fail';
import { of } from '@/stream/source/of';
import { Stream } from '@/stream/stream';

/**
 * 제공된 서비스를 값 하나로 낸다 — Effect.context의 Stream 짝이다. 요구가 R에 실려 provide 없이는 구독할 수 없다.
 *
 * @example
 * ```ts
 * const Config = createContext('Config')<{ name: string }>();
 * Stream.context(Config)
 *   .flatMap(({ name }) => source$.map(x => `${name}: ${x}`))
 *   .provide(Config, { name: 'a' });
 * ```
 */
export function context<K extends string, T>(
  ctx: Context<K, T>
): Stream<T, never, Context<K, T>> {
  return Stream.make<T, never, Context<K, T>>((env, sink) => {
    let service: T;
    try {
      service = env.context.get(ctx);
    } catch (error) {
      failDefect(sink, error); // 미제공 — 타입을 우회한 구독만 닿는다
      return;
    }
    of(service).run(env, sink);
  });
}
