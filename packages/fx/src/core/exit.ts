const UnknownErrorBrand: unique symbol = Symbol.for('@dineug/fx/UnknownError');

/**
 * 예상 못한 throw의 표준 래퍼. 결함이 처음 접히는 경계(터미널·저자 콜백·이음매·fan-out)에서
 * Exit.unknownError가 만들고 E 채널에 합류한다. 판별은 브랜드라 같은 모양의 도메인 값과 섞이지 않는다.
 */
export interface UnknownError {
  readonly _tag: 'UnknownError';
  readonly defect: unknown;
  readonly [UnknownErrorBrand]: true;
}

/**
 * defect(예상 못한 throw)를 표준 UnknownError로 감싸는 생성자. 이미 UnknownError면 그 값을
 * 그대로 돌려준다 — 결함은 몇 경계를 지나도 한 겹이다.
 *
 * @example
 * ```ts
 * Exit.unknownError(new Error('boom'));
 * ```
 */
function unknownError(defect: unknown): UnknownError {
  if (isUnknownError(defect)) return defect;
  const error = { _tag: 'UnknownError', defect } as const;
  // 브랜드는 열거되지 않는다 — JSON·구조 비교 모양은 그대로 두고 정체성만 더한다.
  Object.defineProperty(error, UnknownErrorBrand, { value: true });
  return error as unknown as UnknownError;
}

/**
 * UnknownError 판별 가드. _tag가 아니라 Exit.unknownError가 단 브랜드를 본다.
 *
 * @example
 * ```ts
 * if (Exit.isUnknownError(err)) console.log(err.defect);
 * ```
 */
function isUnknownError(value: unknown): value is UnknownError {
  if (typeof value !== 'object' || value === null) return false;
  // 브랜드 읽기가 던지는 값(revoke된 Proxy 등)은 Exit.unknownError가 만든 값이 아니다.
  try {
    return (value as Partial<UnknownError>)[UnknownErrorBrand] === true;
  } catch {
    return false;
  }
}

export type Exit<A, E> =
  | { readonly _tag: 'Success'; readonly value: A }
  | { readonly _tag: 'Failure'; readonly error: E }
  | { readonly _tag: 'Interrupt' };

/**
 * 값을 담는 성공 종료(Effect용).
 *
 * @example
 * ```ts
 * Exit.succeed(42);
 * ```
 */
function succeed<A>(value: A): Exit<A, never> {
  return {
    _tag: 'Success',
    value,
  };
}

/** 값 없는 성공 종료(Stream용, Exit<void, never>). */
const success: Exit<void, never> = { _tag: 'Success', value: undefined };

/**
 * 타입드 실패 종료.
 *
 * @example
 * ```ts
 * Exit.fail('not-found');
 * ```
 */
function fail<E>(error: E): Exit<never, E> {
  return {
    _tag: 'Failure',
    error,
  };
}

/** 취소 종료(에러 아님). */
const interrupt: Exit<never, never> = { _tag: 'Interrupt' };

/**
 * Success 종료 판별 가드(값 접근용 narrowing).
 *
 * @example
 * ```ts
 * if (Exit.isSuccess(exit)) console.log(exit.value);
 * ```
 */
function isSuccess<A, E>(
  exit: Exit<A, E>
): exit is Extract<Exit<A, E>, { _tag: 'Success' }> {
  return exit._tag === 'Success';
}

/**
 * Failure 종료 판별 가드(error 접근용 narrowing).
 *
 * @example
 * ```ts
 * if (Exit.isFailure(exit)) console.log(exit.error);
 * ```
 */
function isFailure<A, E>(
  exit: Exit<A, E>
): exit is Extract<Exit<A, E>, { _tag: 'Failure' }> {
  return exit._tag === 'Failure';
}

/**
 * Interrupt(취소) 종료 판별 가드.
 *
 * @example
 * ```ts
 * if (Exit.isInterrupt(exit)) console.log('cancelled');
 * ```
 */
function isInterrupt<A, E>(
  exit: Exit<A, E>
): exit is Extract<Exit<A, E>, { _tag: 'Interrupt' }> {
  return exit._tag === 'Interrupt';
}

/** Exit 공개 네임스페이스 — 생성자·가드를 한 이름으로 묶는다(Exit.succeed/Exit.fail/Exit.isSuccess 등). */
export const Exit = {
  succeed,
  success,
  fail,
  interrupt,
  isSuccess,
  isFailure,
  isInterrupt,
  unknownError,
  isUnknownError,
};
