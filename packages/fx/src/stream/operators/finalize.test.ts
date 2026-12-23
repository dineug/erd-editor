import { describe, expect, it } from 'vite-plus/test';

import { makeRootEnv } from '@/core/env';
import { Exit } from '@/core/exit';
import { Stream } from '@/stream';
import { Subject } from '@/stream/subject';
import {
  captureUnhandled,
  collect,
  describeExit,
  drive,
  runBoom,
} from '@/test-utils';

describe('finalize — 끝나는 길마다 한 번', () => {
  it('완료·실패에서 한 번 부르고 값과 종료를 바꾸지 않는다', () => {
    let calls = 0;
    const count = () => void (calls += 1);

    const done = collect(Stream.of(1, 2).finalize(count));
    expect(done.values).toEqual([1, 2]);
    expect(done.exit).toEqual(Exit.success);
    expect(calls).toBe(1);

    const failed = collect(Stream.fail('boom').finalize(count));
    expect(failed.exit).toEqual(Exit.fail('boom'));
    expect(calls).toBe(2);
  });

  it('dispose에서 한 번 부르고, 겹친 dispose에는 다시 부르지 않는다', () => {
    let calls = 0;
    const dispose = Subject.make<number>()
      .finalize(() => void (calls += 1))
      .subscribe({});
    expect(calls).toBe(0);
    dispose();
    dispose();
    expect(calls).toBe(1);
  });

  it('구독마다 따로 부른다', () => {
    const subject = Subject.make<number>();
    let calls = 0;
    const stream = subject.finalize(() => void (calls += 1));
    const disposeA = stream.subscribe({});
    stream.subscribe({});
    disposeA();
    expect(calls).toBe(1);
    subject.terminate(Exit.success);
    expect(calls).toBe(2);
  });

  it('하류 연산자가 일찍 끊어도, Cancel 없이 scope만 닫혀도 부른다', () => {
    let calls = 0;
    const count = () => void (calls += 1);
    collect(Stream.of(1, 2, 3).finalize(count).take(1));
    expect(calls).toBe(1);

    const env = makeRootEnv();
    Subject.make<number>().finalize(count).run(env, drive().sink);
    env.scope.close(Exit.interrupt);
    expect(calls).toBe(2);
  });

  it('상류가 구독 중에 던져도 부른다', () => {
    let calls = 0;
    const boom = new Error('run boom');
    const { exit } = collect(runBoom(boom).finalize(() => void (calls += 1)));
    expect(describeExit(exit)).toBe('Failure:UE(run boom)');
    expect(calls).toBe(1);
  });

  it('concatMap의 다음 inner는 앞 inner의 finalize가 돈 뒤에 선다', () => {
    const log: string[] = [];
    collect(
      Stream.of('a', 'b').concatMap(name =>
        Stream.defer(() => {
          log.push(`+${name}`);
          return Stream.of(name).finalize(() => log.push(`-${name}`));
        })
      )
    );
    expect(log).toEqual(['+a', '-a', '+b', '-b']);
  });
});

describe('finalize — f의 throw', () => {
  it('종료를 바꾸지 않고 보고 1건이며, dispose는 던지지 않는다', async () => {
    const captured = captureUnhandled();
    try {
      const boom = new Error('final boom');
      const raise = () => {
        throw boom;
      };
      const { exit } = collect(Stream.of(1).finalize(raise));
      expect(exit).toEqual(Exit.success);
      await captured.flush();
      expect(captured.errors).toEqual([boom]);

      const dispose = Subject.make<number>().finalize(raise).subscribe({});
      expect(dispose).not.toThrow();
      await captured.flush();
      expect(captured.errors).toEqual([boom, boom]);
    } finally {
      captured.restore();
    }
  });

  it('하나가 던져도 겹친 다른 finalize는 돈다', async () => {
    const captured = captureUnhandled();
    try {
      const log: string[] = [];
      collect(
        Stream.of(1)
          .finalize(() => {
            throw new Error('inner final');
          })
          .finalize(() => log.push('outer final'))
      );
      expect(log).toEqual(['outer final']);
      await captured.flush();
      expect(captured.errors).toEqual([new Error('inner final')]);
    } finally {
      captured.restore();
    }
  });
});
