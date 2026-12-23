import { describe, expect, it } from 'vite-plus/test';

import { Exit } from '@/core/exit';
import { Stream, Subject } from '@/index';
import { collect } from '@/test-utils';

/** 1, 2, 3을 내고 완료하는 소스 — 구독 횟수를 센다. */
const countedSource = () => {
  let runs = 0;
  const source = Stream.make<number, never, never>((env, sink) => {
    runs += 1;
    Stream.of(1, 2, 3).run(env, sink);
  });
  return { source, runs: () => runs };
};

/**
 * 완전 동기 notifier 계약 — 소스를 먼저 구독하므로 동기 소스는 notifier가 열리기 전에 완료하며 전체를 한 배열로 낸다.
 * notifier의 완료는 출력을 끝내지 않는다.
 */
describe('buffer operator (완전 동기 notifier)', () => {
  it('동기 소스가 먼저 완료하면 전체를 한 배열로 내고 notifier는 열지 않는다', () => {
    const { source, runs } = countedSource();
    let notified = 0;
    const notifier = Stream.make<number, never, never>((env, sink) => {
      notified += 1;
      Stream.of(0).run(env, sink);
    });
    const { exit, values } = collect(source.buffer(notifier));
    expect(values).toEqual([[1, 2, 3]]);
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(runs()).toBe(1);
    expect(notified).toBe(0);
  });

  it('살아 있는 소스 아래 동기 notifier가 여러 경계를 내면 그만큼 빈 윈도우를 내고 소스는 이어진다', () => {
    const src = Subject.make<number>();
    const out: number[][] = [];
    const exits: Array<Exit<void, unknown>> = [];
    src
      .asStream()
      .buffer(Stream.of(0, 0))
      .subscribe({
        next: a => out.push(a),
        terminate: exit => exits.push(exit),
      });
    expect(out).toEqual([[], []]);
    expect(exits).toEqual([]);

    src.push(1);
    src.terminate(Exit.success);
    expect(out).toEqual([[], [], [1]]);
    expect(exits).toEqual([Exit.success]);
  });

  it('경계 없이 동기 완료(빈)하는 notifier도 출력을 끝내지 않는다', () => {
    const { source, runs } = countedSource();
    const { exit, values } = collect(source.buffer(Stream.of<number>()));
    expect(values).toEqual([[1, 2, 3]]);
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(runs()).toBe(1);
  });
});
