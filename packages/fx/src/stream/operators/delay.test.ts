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
import { start } from '@/stream/sink-signal';
import { SinkSignalKind, TalkbackKind } from '@/stream/types';
import { defectiveInners, defectOf, manualSource, observe } from '@/test-utils';

/** pull 계수 소스 — 상류 Pull 횟수를 관찰한다(선소비 회귀 감지용). */
function counting<A>(iterable: Iterable<A>) {
  const base = Stream.fromIterable(iterable);
  let pulls = 0;
  const stream = Stream.make<A, never, never>((env, sink) => {
    base.run(env, signal => {
      if (signal.tag === SinkSignalKind.Start) {
        const talkback = signal.talkback;
        sink(
          start(s => {
            if (s === TalkbackKind.Pull) {
              pulls += 1;
            }
            talkback(s);
          })
        );
        return;
      }
      sink(signal);
    });
  });
  return {
    stream,
    get pulls() {
      return pulls;
    },
  };
}

describe('delay operator', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('각 값을 wait(ms)만큼 지연해 순서대로 emit한다', async () => {
    const m = manualSource<number>();
    const o = observe(m.stream.delay(100));

    m.push(1);
    expect(o.values).toEqual([]); // 아직 지연 중
    await vi.advanceTimersByTimeAsync(100);
    expect(o.values).toEqual([1]);

    m.push(2);
    m.end();
    await vi.advanceTimersByTimeAsync(100);
    expect(o.values).toEqual([1, 2]);
    expect(o.exit && Exit.isSuccess(o.exit)).toBe(true); // 마지막 대기 값 뒤에 완료
  });

  it('pull 소스에서 lockstep 페이싱 유지 — 구독 시 1개만 pull하고 값이 wait 간격으로 하나씩 도착한다', async () => {
    const src = counting([0, 1, 2]);
    const o = observe(src.stream.delay(100));

    expect(src.pulls).toBe(1); // 선소비 없음(eager 회귀면 전량 pull)
    expect(vi.getTimerCount()).toBe(1); // 타이머도 in-flight 1개뿐

    await vi.advanceTimersByTimeAsync(100);
    expect(o.values).toEqual([0]);
    await vi.advanceTimersByTimeAsync(100);
    expect(o.values).toEqual([0, 1]);
    await vi.advanceTimersByTimeAsync(100);
    expect(o.values).toEqual([0, 1, 2]);
    expect(o.exit && Exit.isSuccess(o.exit)).toBe(true); // 완료는 따로 기다리지 않는다
    expect(vi.getTimerCount()).toBe(0);
  });

  it('대기 값이 없으면 완료를 바로 전한다', () => {
    const m = manualSource<number>();
    const o = observe(m.stream.delay(100));
    m.end();
    expect(o.exit && Exit.isSuccess(o.exit)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('밀리초 delay의 실패는 대기 값을 버리고 바로 전한다', () => {
    const m = manualSource<number, string>();
    const o = observe(m.stream.delay(100));
    m.push(1);
    m.fail('boom');
    expect(o.values).toEqual([]);
    expect(o.exit).toEqual(Exit.fail('boom'));
    expect(vi.getTimerCount()).toBe(0);
  });

  it('microtask delay는 값과 실패를 순서대로 다음 마이크로태스크로 옮긴다', async () => {
    const m = manualSource<number, string>();
    const o = observe(m.stream.delay('microtask'));
    m.push(1);
    m.fail('boom');
    expect(o.values).toEqual([]);
    expect(o.exit).toBeUndefined();

    await vi.advanceTimersByTimeAsync(0);
    expect(o.values).toEqual([1]);
    expect(o.exit).toEqual(Exit.fail('boom'));
  });

  it('take와 조합 시 상류를 전량 선소비하지 않는다', async () => {
    const src = counting(Array.from({ length: 10_000 }, (_, i) => i));
    const o = observe(src.stream.delay(50).take(1));

    expect(src.pulls).toBe(1); // eager 회귀면 10001회 pull
    expect(vi.getTimerCount()).toBe(1); // eager 회귀면 타이머 10001개

    await vi.advanceTimersByTimeAsync(50);
    expect(o.values).toEqual([0]);
    expect(o.exit && Exit.isSuccess(o.exit)).toBe(true);
    expect(src.pulls).toBe(2); // take 종료 직전 재-pull 1회까지만
    expect(vi.getTimerCount()).toBe(0); // 취소 시 대기 타이머 전부 정리
  });

  it('무한 동기 pull 소스 + take 조합이 hang 없이 완료된다', async () => {
    function* naturals() {
      let i = 0;
      while (true) {
        yield i++;
      }
    }
    // eager 회귀면 구독 시점에 상류 재-pull 루프가 제어를 반환하지 않아 busy-loop hang.
    const o = observe(Stream.fromIterable(naturals()).delay(10).take(2));

    await vi.advanceTimersByTimeAsync(10);
    expect(o.values).toEqual([0]);
    await vi.advanceTimersByTimeAsync(10);
    expect(o.values).toEqual([0, 1]);
    expect(o.exit && Exit.isSuccess(o.exit)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('dispose가 대기 중인 모든 타이머를 정리한다(누수 없음)', () => {
    const m = manualSource<number>();
    const o = observe(m.stream.delay(100));
    m.push(1);
    m.push(2);
    expect(vi.getTimerCount()).toBe(2);
    o.dispose();
    expect(vi.getTimerCount()).toBe(0);
    expect(m.closed).toBe(true);
  });

  it.each(defectiveInners)(
    'delay 타이머가 연 파이프라인 결함(%s)은 Failure(UnknownError)로 끝나고 타이머 콜백을 넘지 않는다',
    (_name, inner) => {
      const boom = new Error('inner boom');
      const o = observe(
        Stream.of(1)
          .delay(100)
          .flatMap(() => inner(boom))
      );

      expect(() => vi.advanceTimersByTime(100)).not.toThrow();
      expect(defectOf(o.exit)).toBe(boom);
      expect(vi.getTimerCount()).toBe(0);
    }
  );

  it.each(defectiveInners)(
    '살아 있는 상류 아래 delay 타이머가 연 파이프라인 결함(%s)은 Failure(UnknownError)로 끝나고 상류를 취소한다',
    (_name, inner) => {
      const m = manualSource<number>();
      const boom = new Error('inner boom');
      const o = observe(m.stream.delay(100).flatMap(() => inner(boom)));

      m.push(1);
      expect(() => vi.advanceTimersByTime(100)).not.toThrow();
      expect(defectOf(o.exit)).toBe(boom);
      expect(m.closed).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    }
  );
});
