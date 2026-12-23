import { Exit, type UnknownError } from '@/core/exit';

/**
 * fx 밖 출구(Promise reject·ES error·callbag end)가 싣는 오류 값. UnknownError는 원래 throw 값으로 풀고
 * 타입드 오류는 그대로 둔다 — 외래 오류 채널에는 fx 래퍼를 모르는 소비자가 있다.
 */
export function foreignErrorOf<E>(error: E | UnknownError): unknown {
  return Exit.isUnknownError(error) ? error.defect : error;
}
