import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vite-plus/test';

import { makeRootEnv } from '@/core/env';
import { Exit } from '@/core/exit';
import { Effect } from '@/effect';
import { Stream } from '@/stream';
import { noopTalkback, start, terminate } from '@/stream/sink-signal';
import {
  collect,
  drive,
  pullCounter,
  scriptedMember,
  throwingDrive,
} from '@/test-utils';

describe('merge 소스', () => {
  it('동기 소스들을 전부 병합한다', () => {
    const { exit, values } = collect(
      Stream.merge(Stream.of(1, 2), Stream.of(3, 4))
    );
    expect(values).toEqual([1, 2, 3, 4]);
    expect(Exit.isSuccess(exit)).toBe(true);
  });

  it('값 채널은 입력들의 union이다', () => {
    const { values } = collect(Stream.merge(Stream.of(1), Stream.of('a')));
    expect(values).toEqual([1, 'a']);
  });

  it('인자가 없으면 즉시 Success로 끝난다', () => {
    const { exit, values } = collect(Stream.merge());
    expect(values).toEqual([]);
    expect(Exit.isSuccess(exit)).toBe(true);
  });

  it('한 소스가 실패하면 전체가 실패로 끝난다', () => {
    const { exit, values } = collect(
      Stream.merge(Stream.of(1, 2), Stream.fail('boom'))
    );
    expect(values).toEqual([1, 2]); // 실패 전까지 흘린 값
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      expect(exit.error).toBe('boom');
    }
  });

  describe('비동기 인터리브(fake timer)', () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it('같은 간격의 두 interval을 인터리브로 병합한다', () => {
      const d = drive<number, never>();
      Stream.merge(Stream.interval(100), Stream.interval(100)).run(
        makeRootEnv(),
        d.sink
      );

      d.pull(); // 부트스트랩 — 두 소스 모두 무장
      expect(vi.getTimerCount()).toBe(2);

      vi.advanceTimersByTime(100);
      expect(d.values).toEqual([0, 0]); // 두 소스의 tick 0

      vi.advanceTimersByTime(100);
      expect(d.values).toEqual([0, 0, 1, 1]);
    });

    it('cancel이 모든 하위 소스로 전파되어 타이머를 정리한다', () => {
      const d = drive<number, never>();
      Stream.merge(Stream.interval(100), Stream.interval(100)).run(
        makeRootEnv(),
        d.sink
      );

      d.pull();
      expect(vi.getTimerCount()).toBe(2);

      d.cancel();
      expect(vi.getTimerCount()).toBe(0); // 양쪽 모두 clearTimeout

      vi.advanceTimersByTime(1000);
      expect(d.values).toEqual([]);
      expect(d.exits).toEqual([]); // 떠난 consumer에게 역전송 없음
    });

    it('scope.close가 모든 하위 소스의 타이머를 정리한다(백스톱)', () => {
      const env = makeRootEnv();
      const d = drive<number, never>();
      Stream.merge(Stream.interval(100), Stream.interval(100)).run(env, d.sink);

      d.pull();
      expect(vi.getTimerCount()).toBe(2);

      env.scope.close({ _tag: 'Interrupt' });
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  // 각 멤버(= flatMap inner = scope 경계)의 finalizer가 멤버 종료 시 해제된다.
  describe('멤버 scope 경계(addFinalizer)', () => {
    it('각 멤버 finalizer가 멤버 완료 시 Success로 해제된다', () => {
      const released: Array<{ x: number; exit: unknown }> = [];
      const member = (x: number) =>
        Stream.gen(function* () {
          yield* Effect.addFinalizer(e => released.push({ x, exit: e }));
          yield* Stream.emit(x);
        });

      const { values, exit } = collect(Stream.merge(member(1), member(2)));
      expect(values).toEqual([1, 2]);
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(released.map(r => r.x).sort()).toEqual([1, 2]);
      expect(
        released.every(r => Exit.isSuccess(r.exit as Exit<unknown, unknown>))
      ).toBe(true);
    });

    it('한 멤버 실패가 나머지 멤버 scope를 Interrupt로 닫는다(finalizer Interrupt)', () => {
      const seen: Array<Exit<unknown, unknown>> = [];
      const aliveMember = scriptedMember([1], {
        exhaust: 'hang',
        onRelease: exit => seen.push(exit),
      });

      const { exit } = collect(Stream.merge(aliveMember, Stream.fail('boom')));
      expect(Exit.isFailure(exit) && exit.error).toBe('boom');
      expect(seen).toHaveLength(1);
      expect(Exit.isInterrupt(seen[0])).toBe(true);
    });

    it('즉시 완료하는 멤버의 finalizer도 멤버 완료 시 1회 해제된다', () => {
      let released = 0;
      const member = Stream.make<number, never, never>((env, sink) => {
        env.scope.addFinalizer(() => {
          released += 1;
        });
        sink(start(noopTalkback));
        sink(terminate(Exit.success));
      });
      const { exit } = collect(Stream.merge(member));
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(released).toBe(1);
    });
  });
});

describe('merge — 관통 throw 뒤 자가구동 재개', () => {
  it('멤버의 첫 Pull이 던져도 다음 하류 Pull이 그 멤버를 다시 당긴다', () => {
    const flaky = pullCounter(2, { failFirstPull: true });
    const d = throwingDrive<number, never>(0);
    Stream.merge(flaky.stream, Stream.of(10)).run(makeRootEnv(), d.sink);

    d.pull();
    expect(d.thrown).toEqual(['pull boom']);
    d.pull();
    expect(d.values).toEqual([0, 1, 10]);
    expect(d.exits.map(e => e._tag)).toEqual(['Success']);
    expect(flaky.pulls()).toBe(4); // 무-throw 기준선 3 + 던진 Pull 1
    expect(d.thrown).toEqual(['pull boom']);
  });

  it('동기 배달이 던져도 다음 하류 Pull이 남은 값과 뒤 멤버를 잇는다', () => {
    const head = pullCounter(3);
    const d = throwingDrive<number, never>(2);
    Stream.merge(head.stream, Stream.of(10)).run(makeRootEnv(), d.sink);

    d.pull();
    expect(d.thrown).toEqual(['sink boom']);
    expect(d.values).toEqual([0, 1]);
    d.pull();
    expect(d.values).toEqual([0, 1, 2, 10]);
    expect(d.exits.map(e => e._tag)).toEqual(['Success']);
    expect(head.pulls()).toBe(4);
    expect(d.thrown).toEqual(['sink boom']);
  });
});
