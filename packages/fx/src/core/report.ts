import { Exit } from '@/core/exit';

/** 처리할 곳이 없는 오류를 받는 전역 훅. rxjs config.onUnhandledError와 같은 자리다. */
export type UnhandledErrorHook = (error: unknown) => void;

let hook: UnhandledErrorHook | null = null;

/**
 * 전역 미처리 오류 훅을 바꾼다. null은 기본(마이크로태스크에서 호스트로 재던짐)으로 되돌린다.
 * 반환값은 직전 훅으로 되돌리는 함수다.
 *
 * @example
 * ```ts
 * const restore = setUnhandledErrorHook(error => logger.error(error));
 * restore();
 * ```
 */
export function setUnhandledErrorHook(
  next: UnhandledErrorHook | null
): () => void {
  const previous = hook;
  hook = next;
  return () => {
    hook = previous;
  };
}

/** 현재 훅. null이면 기본 동작이다. */
export function getUnhandledErrorHook(): UnhandledErrorHook | null {
  return hook;
}

/**
 * 처리할 곳이 없는 throw를 보고한다. 현재 스택을 풀고 마이크로태스크에서 훅을 부르며, 훅이 없으면
 * 그 자리에서 다시 던져 호스트의 uncaught 경로로 보낸다. 훅은 보고 시점의 것이고, 훅의 throw는
 * 다시 보고하지 않고 호스트로 간다.
 *
 * @example
 * ```ts
 * try { release(); } catch (error) { reportUnhandledError(error); }
 * ```
 */
export function reportUnhandledError(error: unknown): void {
  const target = hook;
  queueMicrotask(() => {
    if (target === null) throw error;
    target(error);
  });
}

/**
 * 처리자가 없는 Failure의 error를 보고한다. UnknownError는 defect를 풀어 원래 throw 값으로 올린다.
 *
 * @example
 * ```ts
 * if (Exit.isFailure(exit)) reportUnhandledFailure(exit.error);
 * ```
 */
export function reportUnhandledFailure(error: unknown): void {
  reportUnhandledError(Exit.isUnknownError(error) ? error.defect : error);
}
