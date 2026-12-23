import { type ContextRegistry, emptyContext } from '@/core/context';
import { makeScope, type Scope } from '@/core/scope';
import type { Span } from '@/core/tracer';

/** 구독 env — R은 제공된 서비스 집합이라 반공변이다. makeRootEnv의 Env<never>는 R=never 프로그램에만 들어간다. */
export interface Env<R> {
  readonly context: ContextRegistry<R>;
  readonly scope: Scope;
  readonly span: Span | undefined;
}

/** 루트 env — terminal(subscribe/run)이 구독을 시작할 때 생성한다. tracer는 TracerRef DI로 주입. */
export function makeRootEnv(): Env<never> {
  return {
    context: emptyContext,
    scope: makeScope(),
    span: undefined,
  };
}
