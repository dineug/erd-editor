import { describe, expect, it } from 'vite-plus/test';

import { Exit, type UnknownError } from '@/core/exit';

describe('UnknownError', () => {
  it('unknownError는 이미 UnknownError인 값을 그대로 돌려준다 — 결함은 한 겹이다', () => {
    const boom = new Error('boom');
    const inner = Exit.unknownError(boom);
    expect(Exit.unknownError(inner)).toBe(inner);
    expect(Exit.unknownError(inner).defect).toBe(boom);
  });

  it('브랜드 읽기가 던지는 값도 판별과 감싸기가 던지지 않는다 — revoke된 Proxy는 defect로 한 겹 감싸진다', () => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    expect(Exit.isUnknownError(proxy)).toBe(false);
    const wrapped = Exit.unknownError(proxy);
    expect(Exit.isUnknownError(wrapped)).toBe(true);
    expect(wrapped.defect).toBe(proxy);
  });

  it('unknownError는 defect를 감싸고 브랜드 판별 Exit.isUnknownError를 통과한다 — 다른 태그와 null은 통과하지 않는다', () => {
    const e = Exit.unknownError(new Error('boom'));
    expect(e._tag).toBe('UnknownError');
    expect(e.defect).toBeInstanceOf(Error);
    expect(Exit.isUnknownError(e)).toBe(true);
    expect(Exit.isUnknownError({ _tag: 'Other' })).toBe(false);
    expect(Exit.isUnknownError(null)).toBe(false);
  });

  it('UnknownError는 Exit.unknownError만 만든다 — 같은 모양의 리터럴은 판별을 통과하지 않는다', () => {
    expect(Exit.isUnknownError({ _tag: 'UnknownError', defect: 1 })).toBe(
      false
    );
    // @ts-expect-error 브랜드 없는 리터럴은 UnknownError 타입이 아니다
    const forged: UnknownError = { _tag: 'UnknownError', defect: 1 };
    expect(Exit.isUnknownError(forged)).toBe(false);
    expect(Exit.isUnknownError(Exit.unknownError(1))).toBe(true);
  });

  it('브랜드는 열거되지 않아 JSON 모양과 구조 비교가 그대로다', () => {
    const e = Exit.unknownError('x');
    expect(JSON.stringify(e)).toBe('{"_tag":"UnknownError","defect":"x"}');
    expect(Object.keys(e)).toEqual(['_tag', 'defect']);
    expect(e).toEqual({ _tag: 'UnknownError', defect: 'x' });
    expect(Exit.fail(e)).toEqual({
      _tag: 'Failure',
      error: { _tag: 'UnknownError', defect: 'x' },
    });
  });

  it('복제·직렬화된 값은 브랜드를 잃어 UnknownError가 아니다', () => {
    const e = Exit.unknownError('x');
    expect(Exit.isUnknownError({ ...e })).toBe(false);
    expect(Exit.isUnknownError(structuredClone(e))).toBe(false);
    expect(Exit.isUnknownError(JSON.parse(JSON.stringify(e)))).toBe(false);
  });

  it('같은 레지스트리 키로 만든 다른 사본의 UnknownError도 판별한다', () => {
    const copy = { _tag: 'UnknownError', defect: 1 };
    Object.defineProperty(copy, Symbol.for('@dineug/fx/UnknownError'), {
      value: true,
    });
    expect(Exit.isUnknownError(copy)).toBe(true);
    const otherKey = { _tag: 'UnknownError', defect: 1 };
    Object.defineProperty(otherKey, Symbol('@dineug/fx/UnknownError'), {
      value: true,
    });
    expect(Exit.isUnknownError(otherKey)).toBe(false);
  });
});

describe('Exit', () => {
  it('Exit.success / Exit.succeed는 성공 종료', () => {
    expect(Exit.success).toEqual({ _tag: 'Success', value: undefined });
    expect(Exit.isSuccess(Exit.success)).toBe(true);
    expect(Exit.isFailure(Exit.success)).toBe(false);
    expect(Exit.succeed(42)).toEqual({ _tag: 'Success', value: 42 });
  });

  it('Exit.fail은 error: E를 직접 담는다(Cause 없음)', () => {
    const exit = Exit.fail('bad');
    expect(exit).toEqual({ _tag: 'Failure', error: 'bad' });
    expect(Exit.isFailure(exit)).toBe(true);
  });

  it('Exit.interrupt는 취소 종료(에러 아님)', () => {
    expect(Exit.interrupt).toEqual({ _tag: 'Interrupt' });
    expect(Exit.isInterrupt(Exit.interrupt)).toBe(true);
    expect(Exit.isFailure(Exit.interrupt)).toBe(false);
    expect(Exit.isSuccess(Exit.interrupt)).toBe(false);
  });

  it('isFailure 가드는 error 타입을 좁힌다', () => {
    const exit: Exit<number, string> = Exit.fail('x');
    if (Exit.isFailure(exit)) {
      const error: string = exit.error;
      expect(error).toBe('x');
    } else {
      throw new Error('가드가 좁히지 못했다');
    }
  });
});
