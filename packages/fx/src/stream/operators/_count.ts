/** 개수 인자를 생성 시점에 검사한다 — min 이상의 정수(infinite면 Infinity도)가 아니면 RangeError다. 클램프하거나 자르지 않는다. */
export function requireCount(
  operatorName: string,
  parameter: string,
  value: number,
  options: { readonly min: 0 | 1; readonly infinite: boolean }
): number {
  const finite = Number.isInteger(value);
  if (
    (finite || (options.infinite && value === Infinity)) &&
    value >= options.min
  ) {
    return value;
  }
  throw new RangeError(
    `'${operatorName}' ${parameter} must be an integer >= ${options.min}${options.infinite ? ' or Infinity' : ''}`
  );
}
