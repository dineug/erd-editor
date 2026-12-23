import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vite-plus/test';

import { Exit } from '@/core/exit';
import { Stream } from '@/stream';
import { defectiveInners, defectOf, manualSource, observe } from '@/test-utils';

describe('throttle operator', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('leading·trailing이 둘 다 false면 구독 전에 RangeError다', () => {
    expect(() =>
      Stream.of(1).throttle(100, { leading: false, trailing: false })
    ).toThrow(
      new RangeError("'throttle' config must enable leading or trailing")
    );
    expect(vi.getTimerCount()).toBe(0);
  });

  it('기본(leading: true, trailing: false): 첫 값 emit, 윈도우 동안 drop, 윈도우 후 다시 leading', async () => {
    const m = manualSource<number, string>();
    const o = observe(m.stream.throttle(() => 100));

    m.push(1); // leading emit
    expect(o.values).toEqual([1]);
    m.push(2);
    m.push(3); // 윈도우 안 — drop
    expect(o.values).toEqual([1]);

    await vi.advanceTimersByTimeAsync(100); // 윈도우 종료(trailing 없음 — emit 없음)
    expect(o.values).toEqual([1]);

    m.push(4); // 새 leading
    expect(o.values).toEqual([1, 4]);
  });

  it('leading: false, trailing: true: 윈도우의 마지막 값만 윈도우 종료 시 emit한다', async () => {
    const m = manualSource<number, string>();
    const o = observe(
      m.stream.throttle(() => 100, { leading: false, trailing: true })
    );

    m.push(1); // leading 안 함 — 보관
    m.push(2);
    m.push(3); // 마지막 보관
    expect(o.values).toEqual([]);

    await vi.advanceTimersByTimeAsync(100);
    expect(o.values).toEqual([3]); // 윈도우 마지막 값
  });

  it('시간을 숫자로 받는다 — trailing emit 뒤 새 윈도우도 같은 숫자로 연다', async () => {
    const m = manualSource<number, string>();
    const o = observe(
      m.stream.throttle(100, { leading: false, trailing: true })
    );
    m.push(1);
    m.push(2);
    await vi.advanceTimersByTimeAsync(100);
    expect(o.values).toEqual([2]);
    m.push(3);
    await vi.advanceTimersByTimeAsync(100);
    expect(o.values).toEqual([2, 3]);
  });

  it('leading: true, trailing: true: 첫 값 + 윈도우 마지막 값 둘 다 emit한다', async () => {
    const m = manualSource<number, string>();
    const o = observe(
      m.stream.throttle(() => 100, { leading: true, trailing: true })
    );

    m.push(1); // leading
    m.push(2);
    m.push(3); // trailing 후보(마지막)
    expect(o.values).toEqual([1]);

    await vi.advanceTimersByTimeAsync(100);
    expect(o.values).toEqual([1, 3]); // trailing = 마지막(3)
  });

  it('대기 중인 trailing 값이 있는 채 상류가 완료하면 윈도우 끝에 그 값을 내고 완료한다', () => {
    const m = manualSource<number, string>();
    const o = observe(
      m.stream.throttle(() => 100, { leading: true, trailing: true })
    );

    m.push(1); // leading
    m.push(2); // trailing 후보
    m.end();
    expect(o.values).toEqual([1]);
    expect(o.exit).toBeUndefined();

    vi.advanceTimersByTime(100);
    expect(o.values).toEqual([1, 2]);
    expect(o.exit && Exit.isSuccess(o.exit)).toBe(true);
    expect(vi.getTimerCount()).toBe(0); // 완료했으므로 새 윈도우를 열지 않는다
  });

  it('대기 값이 없으면 윈도우 안에서도 상류 완료를 바로 전하고 타이머를 정리한다', () => {
    const m = manualSource<number, string>();
    const o = observe(
      m.stream.throttle(() => 100, { leading: true, trailing: true })
    );

    m.push(1);
    m.end();
    expect(o.values).toEqual([1]);
    expect(o.exit && Exit.isSuccess(o.exit)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('배달 중에 되보낸 값이 연 윈도우 타이머도 dispose가 정리한다', () => {
    const m = manualSource<number, string>();
    const o = observe(
      m.stream
        .throttle(value => value * 100)
        .tap(value => {
          if (value === 1) m.push(2);
        })
    );

    m.push(1);
    expect(o.values).toEqual([2, 1]);
    expect(vi.getTimerCount()).toBe(2);
    o.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('timing이 구독을 끝내면 윈도우를 열지 않는다', () => {
    const m = manualSource<number, string>();
    const o = observe(
      m.stream.throttle(() => {
        o.dispose();
        return 100;
      })
    );

    m.push(1);
    expect(o.values).toEqual([1]);
    expect(m.closed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('상류 Failure는 즉시 전파하고 타이머를 정리한다', () => {
    const m = manualSource<number, string>();
    const o = observe(m.stream.throttle(() => 100));

    m.push(1);
    m.fail('boom');
    expect(o.values).toEqual([1]);
    expect(o.exit && Exit.isFailure(o.exit)).toBe(true);
    if (o.exit && Exit.isFailure(o.exit)) {
      expect(o.exit.error).toBe('boom');
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  it('dispose가 윈도우 타이머를 정리한다(누수 없음)', () => {
    const m = manualSource<number, string>();
    const o = observe(m.stream.throttle(() => 100));
    m.push(1);
    expect(vi.getTimerCount()).toBe(1);
    o.dispose();
    expect(vi.getTimerCount()).toBe(0);
    expect(m.closed).toBe(true);
  });

  it('leading push 중 하류가 취소하면 새 윈도우를 무장하지 않는다', () => {
    const m = manualSource<number, string>();
    const timing = vi.fn(() => 5000);
    const o = observe(m.stream.throttle(timing).take(1));

    m.push(1); // leading push가 take(1)의 완료·상류 취소를 동기로 관통한다

    expect(o.values).toEqual([1]);
    expect(o.exit && Exit.isSuccess(o.exit)).toBe(true);
    expect(m.closed).toBe(true);
    expect(vi.getTimerCount()).toBe(0); // cleanup이 지나간 뒤 열면 지울 사람이 없다
    expect(timing).not.toHaveBeenCalled();
  });

  it('trailing emit 중 하류가 취소하면 다음 윈도우를 무장하지 않는다', async () => {
    const m = manualSource<number, string>();
    const timing = vi.fn(() => 100);
    const o = observe(
      m.stream.throttle(timing, { leading: false, trailing: true }).take(1)
    );

    m.push(1);
    expect(vi.getTimerCount()).toBe(1); // 첫 윈도우
    await vi.advanceTimersByTimeAsync(100); // trailing emit → take(1) 완료

    expect(o.values).toEqual([1]);
    expect(o.exit && Exit.isSuccess(o.exit)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    expect(timing).toHaveBeenCalledTimes(1); // 취소 뒤 재무장하면 2회
  });

  it('trailing 타이머의 timing throw는 Failure(UnknownError)로 끝나고 상류를 취소한다', () => {
    const m = manualSource<number, string>();
    const boom = new Error('timing boom');
    let calls = 0;
    const timing = vi.fn(() => {
      calls += 1;
      if (calls === 2) throw boom; // 첫 윈도우는 열고 trailing 뒤 윈도우에서 던진다
      return 100;
    });
    const o = observe(
      m.stream.throttle(timing, { leading: false, trailing: true })
    );

    m.push(1);
    expect(() => vi.advanceTimersByTime(100)).not.toThrow();
    expect(o.values).toEqual([1]);
    expect(defectOf(o.exit)).toBe(boom);
    expect(m.closed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    expect(timing).toHaveBeenCalledTimes(2);

    m.push(2); // 상류는 이미 취소됐다 — 무효
    expect(o.values).toEqual([1]);
  });

  it('leading timing throw도 같은 답이다', () => {
    const m = manualSource<number, string>();
    const boom = new Error('timing boom');
    const o = observe(
      m.stream.throttle(() => {
        throw boom;
      })
    );

    m.push(1);
    expect(o.values).toEqual([1]);
    expect(defectOf(o.exit)).toBe(boom);
    expect(m.closed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(defectiveInners)(
    'trailing 배달이 연 파이프라인 결함(%s)은 Failure(UnknownError)로 끝나고 타이머 콜백을 넘지 않는다',
    (_name, inner) => {
      const m = manualSource<number, string>();
      const boom = new Error('inner boom');
      const o = observe(
        m.stream
          .throttle(() => 100, { leading: false, trailing: true })
          .flatMap(() => inner(boom))
      );

      m.push(1);
      expect(() => vi.advanceTimersByTime(100)).not.toThrow();
      expect(defectOf(o.exit)).toBe(boom);
      expect(m.closed).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    }
  );
});
