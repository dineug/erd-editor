import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vite-plus/test';

import { Exit } from '@/core/exit';
import { defectiveInners, defectOf, manualSource, observe } from '@/test-utils';

describe('debounce operator', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('잠잠해질 때까지 기다렸다가 마지막 값만 emit한다', async () => {
    const m = manualSource<number, string>();
    const o = observe(m.stream.debounce(() => 100));

    m.push(1);
    await vi.advanceTimersByTimeAsync(50);
    m.push(2);
    await vi.advanceTimersByTimeAsync(50); // 직전 타이머 리셋 — 아직 emit 없음
    m.push(3);
    expect(o.values).toEqual([]);

    await vi.advanceTimersByTimeAsync(100); // 100ms 잠잠 → 마지막 값 3
    expect(o.values).toEqual([3]);
  });

  it('시간을 숫자로 받는다 — debounce(100)은 debounce(() => 100)과 같다', async () => {
    const m = manualSource<number, string>();
    const o = observe(m.stream.debounce(100));
    m.push(1);
    await vi.advanceTimersByTimeAsync(50);
    m.push(2);
    expect(o.values).toEqual([]);
    await vi.advanceTimersByTimeAsync(100);
    expect(o.values).toEqual([2]);
  });

  it('대기 중에 상류가 완료하면 마지막 값을 바로 내고 완료하며 타이머를 남기지 않는다', () => {
    const m = manualSource<number, string>();
    const o = observe(m.stream.debounce(() => 100));

    m.push(1);
    expect(o.values).toEqual([]);
    m.end();
    expect(o.values).toEqual([1]);
    expect(o.exit && Exit.isSuccess(o.exit)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('timing이 새 값을 흘리면 새 값의 타이머만 남는다', () => {
    const m = manualSource<number, string>();
    const o = observe(
      m.stream.debounce(value => {
        if (value === 1) m.push(2);
        return 100;
      })
    );

    m.push(1);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(100);
    expect(o.values).toEqual([2]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('timing이 구독을 끝내면 타이머를 열지 않는다', () => {
    const m = manualSource<number, string>();
    const o = observe(
      m.stream.debounce(() => {
        o.dispose();
        return 100;
      })
    );

    m.push(1);
    expect(m.closed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('상류 Failure는 대기 값을 버리고 즉시 전파한다', () => {
    const m = manualSource<number, string>();
    const o = observe(m.stream.debounce(() => 100));

    m.push(1);
    m.fail('boom'); // 대기 타이머 취소 + 즉시 Failure
    expect(o.values).toEqual([]);
    expect(o.exit && Exit.isFailure(o.exit)).toBe(true);
    if (o.exit && Exit.isFailure(o.exit)) {
      expect(o.exit.error).toBe('boom');
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  it('dispose가 대기 타이머를 정리한다(누수 없음)', () => {
    const m = manualSource<number, string>();
    const o = observe(m.stream.debounce(() => 100));
    m.push(1);
    expect(vi.getTimerCount()).toBe(1);
    o.dispose();
    expect(vi.getTimerCount()).toBe(0);
    expect(m.closed).toBe(true); // 상류로 Cancel 전파
  });

  it.each(defectiveInners)(
    'debounce 타이머가 연 파이프라인 결함(%s)은 Failure(UnknownError)로 끝나고 상류를 취소한다',
    (_name, inner) => {
      const m = manualSource<number, string>();
      const boom = new Error('inner boom');
      const o = observe(
        m.stream.debounce(() => 100).flatMap(() => inner(boom))
      );

      m.push(1);
      expect(() => vi.advanceTimersByTime(100)).not.toThrow();
      expect(defectOf(o.exit)).toBe(boom);
      expect(m.closed).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    }
  );
});
