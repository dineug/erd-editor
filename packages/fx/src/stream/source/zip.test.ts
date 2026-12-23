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
import { Stream } from '@/stream';
import { noopTalkback, push, start, terminate } from '@/stream/sink-signal';
import type { Sink, Talkback } from '@/stream/types';
import { SinkSignalKind, TalkbackKind } from '@/stream/types';
import {
  cancelThrowingMember,
  captureUnhandled,
  collect,
  drive,
  manualSource,
  pullCounter,
  scriptedMember,
  throwingDrive,
} from '@/test-utils';

describe('zip 소스', () => {
  it('동기 입력: 인덱스가 같은 값끼리 튜플로 묶어 emit한다', () => {
    const { exit, values } = collect(
      Stream.zip(Stream.of('a', 'b', 'c'), Stream.of(1, 2, 3))
    );
    expect(values).toEqual([
      ['a', 1],
      ['b', 2],
      ['c', 3],
    ]);
    expect(Exit.isSuccess(exit)).toBe(true);
  });

  it('길이가 다르면 짧은 쪽까지만 emit하고 Success로 끝난다', () => {
    const { exit, values } = collect(
      Stream.zip(Stream.of(1, 2, 3), Stream.of('a'))
    );
    expect(values).toEqual([[1, 'a']]);
    expect(Exit.isSuccess(exit)).toBe(true);
  });

  it('한쪽이 비면 emit 없이 Success로 끝난다', () => {
    const { exit, values } = collect(
      Stream.zip(Stream.of(1, 2, 3), Stream.of<string>())
    );
    expect(values).toEqual([]);
    expect(Exit.isSuccess(exit)).toBe(true);
  });

  it('단일 입력은 각 값을 1-튜플로 emit한다', () => {
    const { exit, values } = collect(Stream.zip(Stream.of(1, 2, 3)));
    expect(values).toEqual([[1], [2], [3]]);
    expect(Exit.isSuccess(exit)).toBe(true);
  });

  it('인자가 없으면 emit 없이 Success로 끝난다', () => {
    const { exit, values } = collect(Stream.zip());
    expect(values).toEqual([]);
    expect(Exit.isSuccess(exit)).toBe(true);
  });

  it('Start 중 Cancel한 sink에는 빈 입력에서도 Terminate를 보내지 않는다', () => {
    const log: string[] = [];
    const sink: Sink<[], never> = signal => {
      if (signal.tag === SinkSignalKind.Start) {
        signal.talkback(TalkbackKind.Cancel);
      } else {
        log.push(signal.tag === SinkSignalKind.Push ? 'Push' : 'Terminate');
      }
    };
    Stream.zip().run(makeRootEnv(), sink);
    expect(log).toEqual([]);
  });

  it('한 입력이 실패하면 나머지를 취소하고 실패로 끝난다', () => {
    const { exit, values } = collect(
      Stream.zip(Stream.of(1, 2), Stream.fail('boom'))
    );
    expect(values).toEqual([]);
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      expect(exit.error).toBe('boom');
    }
  });

  it('Cold 규칙 1: 재구독해도 결과가 동일하다(상태 리셋)', () => {
    const s = Stream.zip(Stream.of('a', 'b'), Stream.of(1, 2));
    expect(collect(s).values).toEqual([
      ['a', 1],
      ['b', 2],
    ]);
    // 두 번째 구독에서 큐/플래그가 리셋되지 않으면 결과가 오염된다.
    expect(collect(s).values).toEqual([
      ['a', 1],
      ['b', 2],
    ]);
  });

  describe('비동기(fake timer)', () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it('두 interval을 zip하면 느린 페이스로 튜플을 만든다', () => {
      const d = drive<[number, number], never>();
      Stream.zip(Stream.interval(100), Stream.interval(200)).run(
        makeRootEnv(),
        d.sink
      );

      d.pull(); // 부트스트랩 — 두 interval 무장
      expect(d.values).toEqual([]);

      vi.advanceTimersByTime(100); // interval(100) tick 0, interval(200) 아직
      expect(d.values).toEqual([]); // 두 번째 큐 비어 짝 없음

      vi.advanceTimersByTime(100); // interval(100) tick 1, interval(200) tick 0
      expect(d.values).toEqual([[0, 0]]);

      vi.advanceTimersByTime(200); // interval(100) tick 2,3, interval(200) tick 1
      expect(d.values).toEqual([
        [0, 0],
        [1, 1],
      ]);
    });

    it('cancel이 모든 입력으로 전파되어 타이머를 정리한다', () => {
      const d = drive<[number, number], never>();
      Stream.zip(Stream.interval(100), Stream.interval(100)).run(
        makeRootEnv(),
        d.sink
      );

      d.pull();
      expect(vi.getTimerCount()).toBe(2);

      d.cancel();
      expect(vi.getTimerCount()).toBe(0);
      expect(d.exits).toEqual([]); // 역전송 없음
    });

    it('형제 실패 시 살아있는 interval 타이머가 cancelAll로 정리된다', () => {
      const d = drive<[number, never], string>();
      // interval(100)은 d.pull로 무장돼 살아있고, fail('boom')는 즉시 실패.
      // 실패 → terminate(exit) → cancelAll()이 interval의 talkback(Cancel)로
      // 타이머를 정리한다. 정리 배선(cancelAll)을 제거하면 getTimerCount가 1로 남아 실패한다.
      Stream.zip(Stream.interval(100), Stream.fail('boom')).run(
        makeRootEnv(),
        d.sink
      );

      d.pull(); // 부트스트랩 — interval 무장, fail 동기 실패
      expect(d.exits).toHaveLength(1);
      expect(Exit.isFailure(d.exits[0]) && d.exits[0].error).toBe('boom');
      expect(vi.getTimerCount()).toBe(0); // 형제 interval 타이머가 정리됨
    });
  });

  describe('멤버 scope 경계(addFinalizer)', () => {
    it('멤버 실패는 살아있는 형제 입력의 scope를 Interrupt로 닫는다(finalizer Interrupt)', () => {
      const seen: Array<Exit<unknown, unknown>> = [];
      // 첫 값 1개만 push 후 살아있는 채로 대기(끝나지 않음). finalizer를 멤버 scope에 등록.
      const aliveMember = scriptedMember([1], {
        exhaust: 'hang',
        onRelease: exit => seen.push(exit),
      });

      const { exit } = collect(Stream.zip(aliveMember, Stream.fail('boom')));
      expect(Exit.isFailure(exit) && exit.error).toBe('boom');
      // 실패 cascade(terminate→cancelAll())로 aliveMember의 scope가 Interrupt로
      // 닫혀 finalizer가 Interrupt를 본다. scopes[i].close 배선을 제거하면 seen이 비어 실패한다.
      expect(seen).toHaveLength(1);
      expect(Exit.isInterrupt(seen[0])).toBe(true);
    });

    it('멤버 실패는 당사자 scope를 Failure로, 형제 scope를 Interrupt로 닫는다', () => {
      const seenAlive: Array<Exit<unknown, unknown>> = [];
      const seenFailing: Array<Exit<unknown, unknown>> = [];
      const aliveMember = scriptedMember([1], {
        exhaust: 'hang',
        onRelease: e => seenAlive.push(e),
      });
      // finalizer를 자기 scope에 걸고 곧장 Failure로 끝나는 멤버.
      const failingMember = Stream.make<number, string, never>((env, sink) => {
        env.scope.addFinalizer(e => seenFailing.push(e));
        sink(start(() => {}));
        sink(terminate(Exit.fail('boom')));
      });

      const { exit } = collect(Stream.zip(aliveMember, failingMember));

      expect(Exit.isFailure(exit) && exit.error).toBe('boom');
      // 실패 당사자는 자기 Failure를 본다 — Interrupt면 withSpan이 실패를 OK로 기록한다.
      expect(seenFailing).toHaveLength(1);
      expect(Exit.isFailure(seenFailing[0]) && seenFailing[0].error).toBe(
        'boom'
      );
      // 형제만 Interrupt다.
      expect(seenAlive).toHaveLength(1);
      expect(Exit.isInterrupt(seenAlive[0])).toBe(true);
    });

    it('completeSuccess가 형제를 cancel할 때 형제 scope finalizer가 Interrupt로 해제된다', () => {
      const seen: Array<Exit<unknown, unknown>> = [];
      // shortMember: 값 1개 push 후 Success로 끝난다. 이 멤버 큐가 비어 completeSuccess를 트리거.
      const shortMember = scriptedMember([10], { exhaust: 'complete' });

      // aliveMember: finalizer 등록 후 값 1개 push, 이후 대기(끝나지 않음).
      const aliveMember = scriptedMember([20], {
        exhaust: 'hang',
        onRelease: exit => seen.push(exit),
      });

      const { exit, values } = collect(Stream.zip(shortMember, aliveMember));
      // 첫 짝 [10, 20] emit 후 shortMember가 Success+큐 빔 → completeSuccess → 전체 Success.
      expect(values).toEqual([[10, 20]]);
      expect(Exit.isSuccess(exit)).toBe(true);
      // completeSuccess가 cancelAll()로 aliveMember scope를 Interrupt로 닫는다.
      // completeSuccess의 cancelAll을 제거하면 seen이 비어 실패한다.
      expect(seen).toHaveLength(1);
      expect(Exit.isInterrupt(seen[0])).toBe(true);
    });

    it('먼저 끝난 멤버의 scope는 전체가 끝나기 전에, 그 멤버가 끝날 때 Success로 닫힌다', () => {
      const released: Array<Exit<unknown, unknown>> = [];
      const early = scriptedMember([1, 2], {
        exhaust: 'complete',
        onRelease: exit => released.push(exit),
      });
      const late = manualSource<string>();
      const values: Array<[number, string]> = [];
      const exits: Array<Exit<void, unknown>> = [];
      Stream.zip(early, late.stream).subscribe({
        next: value => values.push(value),
        terminate: exit => exits.push(exit),
      });
      // early는 값 둘을 큐에 남기고 끝났고 zip은 짝을 기다린다.
      expect(released).toEqual([Exit.success]);
      expect(values).toEqual([]);
      expect(exits).toEqual([]);

      late.push('a');
      late.push('b');
      expect(values).toEqual([
        [1, 'a'],
        [2, 'b'],
      ]);
      expect(exits).toEqual([Exit.success]);
      expect(released).toEqual([Exit.success]); // 전체 종료가 다시 닫지 않는다
    });
  });

  describe('비대칭 페이스 완료 경계', () => {
    it('zip(of(1,2,3), of(a,b)) — 짧은 입력이 done+큐 빔으로 completeSuccess', () => {
      const { exit, values } = collect(
        Stream.zip(Stream.of(1, 2, 3), Stream.of('a', 'b'))
      );
      expect(values).toEqual([
        [1, 'a'],
        [2, 'b'],
      ]);
      expect(Exit.isSuccess(exit)).toBe(true);
    });

    it('먼저 done된 입력의 큐에 잔량이 남은 채 더 짝지어지다 다른 입력 done+empty에서 종료', () => {
      // burst: 값 3개(1,2,3)를 즉시 push한 뒤 Success로 끝난다.
      // zip은 Success여도 큐(=[1,2,3])에 잔량이 남으면 계속 짝을 이룬다.
      const burst = scriptedMember([1, 2, 3], { exhaust: 'complete' });

      // slow: pull마다 값 1개씩 a,b를 내고 두 번째 값 뒤 Success(짧은 쪽 — done+큐 빔).
      const slow = scriptedMember(['a', 'b'], { exhaust: 'complete' });

      // burst는 부트스트랩에서 1,2,3을 모두 push하고 done(큐=[1,2,3] 잔량 보유).
      // slow는 a,b를 내며 [1,'a'],[2,'b']로 짝지어진다. 이후 slow가 done+empty가 되면
      // tryEmit가 done.some(d && empty)로 completeSuccess → Success. burst 큐의 3은 버려진다.
      const { exit, values } = collect(Stream.zip(burst, slow));
      expect(values).toEqual([
        [1, 'a'],
        [2, 'b'],
      ]);
      expect(Exit.isSuccess(exit)).toBe(true);
    });
  });
});

describe('zip — 취소 정리 경계(Cancel throw)', () => {
  it('멤버의 Cancel이 던져도 형제 전원이 취소되고 전원 해제된다', async () => {
    const seen = { cancelled: [] as number[], released: [] as number[] };
    const dispose = Stream.zip(
      cancelThrowingMember(1, seen, 1),
      cancelThrowingMember(2, seen, 1),
      cancelThrowingMember(3, seen, 1)
    ).subscribe({ next: () => {} });
    const captured = captureUnhandled();
    try {
      // 하류 Cancel 분기는 뒤에 보낼 신호가 없다 — 정리 throw는 훅으로 보고된다.
      expect(() => dispose()).not.toThrow();
      expect(seen.cancelled).toEqual([1, 2, 3]); // 던진 멤버 뒤도 전원 취소
      expect(seen.released).toEqual([1, 2, 3]); // 무가드 루프면 [1]에서 끊긴다
      await captured.flush();
      expect(captured.errors).toEqual([new Error('cancel boom')]);
    } finally {
      captured.restore();
    }
  });

  it('마지막 멤버가 던져도 자기 자신까지 전원 해제된다', async () => {
    const seen = { cancelled: [] as number[], released: [] as number[] };
    const dispose = Stream.zip(
      cancelThrowingMember(1, seen, 3),
      cancelThrowingMember(2, seen, 3),
      cancelThrowingMember(3, seen, 3)
    ).subscribe({ next: () => {} });
    const captured = captureUnhandled();
    try {
      expect(() => dispose()).not.toThrow();
      expect(seen.cancelled).toEqual([1, 2, 3]);
      expect(seen.released).toEqual([1, 2, 3]); // 던진 자신은 finally가 해제한다
      await captured.flush();
      expect(captured.errors).toEqual([new Error('cancel boom')]);
    } finally {
      captured.restore();
    }
  });

  it('둘 이상의 멤버가 Cancel에서 던지면 각 throw가 한 번씩 보고된다', async () => {
    const seen = { cancelled: [] as number[], released: [] as number[] };
    const twoThrowers = (x: number) =>
      Stream.make<number, never, never>((env, sink) => {
        env.scope.addFinalizer(() => seen.released.push(x));
        sink(
          start((signal: TalkbackKind) => {
            if (signal !== TalkbackKind.Cancel) return;
            seen.cancelled.push(x);
            if (x !== 2) throw new Error(`cancel boom ${x}`);
          })
        );
      });
    const dispose = Stream.zip(
      twoThrowers(1),
      twoThrowers(2),
      twoThrowers(3)
    ).subscribe({ next: () => {} });
    const captured = captureUnhandled();
    try {
      expect(() => dispose()).not.toThrow();
      expect(seen.released).toEqual([1, 2, 3]);
      await captured.flush();
      // 둘째 throw는 루프 안에서, 첫 throw는 하류 Cancel 분기에서 보고되므로 큐 순서는 3 다음 1이다.
      expect(captured.errors).toEqual([
        new Error('cancel boom 3'),
        new Error('cancel boom 1'),
      ]);
    } finally {
      captured.restore();
    }
  });

  it('멤버 실패 종료에서도 형제 Cancel throw가 종료 배달을 못 막는다', async () => {
    const captured = captureUnhandled();
    try {
      const seen = { cancelled: [] as number[], released: [] as number[] };
      const exits: Array<Exit<void, unknown>> = [];
      const failing = Stream.make<number, string, never>((_env, sink) => {
        sink(start(() => {}));
        sink(terminate(Exit.fail('fail-2')));
      });

      const dispose = Stream.zip(
        cancelThrowingMember(1, seen, 1),
        failing
      ).subscribe({
        terminate: exit => exits.push(exit),
      });

      // terminate 경로는 R1 — 정리가 던져도 하류 종료 배달은 이어 간다.
      expect(exits).toHaveLength(1);
      expect(Exit.isFailure(exits[0]) && exits[0].error).toBe('fail-2');
      expect(seen.cancelled).toEqual([1]);
      expect(seen.released).toEqual([1]);
      dispose();
      await captured.flush();
      // 되던진 정리 throw는 이미 정산한 터미널의 run 프레임에 닿는다 — 전할 곳이 없어 보고된다.
      expect(captured.errors).toEqual([new Error('cancel boom')]);
    } finally {
      captured.restore();
    }
  });

  it('멤버 실패 종료 중 형제 Cancel과 종료 배달이 함께 던지면 배달 쪽은 되던지고 Cancel 쪽은 보고된다', async () => {
    const captured = captureUnhandled();
    try {
      const seen = { cancelled: [] as number[], released: [] as number[] };
      let downstream: Talkback = noopTalkback;
      const exits: Array<Exit<void, unknown>> = [];
      const sink: Sink<number[], string> = signal => {
        if (signal.tag === SinkSignalKind.Start) {
          downstream = signal.talkback;
          return;
        }
        if (signal.tag === SinkSignalKind.Terminate) {
          exits.push(signal.exit);
          throw new Error('delivery boom');
        }
      };
      const failing = Stream.make<number, string, never>((_env, memberSink) => {
        memberSink(start(() => {}));
        memberSink(terminate(Exit.fail('fail-2')));
      });
      Stream.zip(cancelThrowingMember(1, seen, 1), failing).run(
        makeRootEnv(),
        sink
      );

      // finally였다면 배달 throw가 형제 Cancel throw를 덮어 흔적이 남지 않는다.
      expect(() => downstream(TalkbackKind.Pull)).toThrow('delivery boom');
      expect(exits).toHaveLength(1);
      expect(Exit.isFailure(exits[0]) && exits[0].error).toBe('fail-2');
      expect(seen.released).toEqual([1]);
      await captured.flush();
      expect(captured.errors).toEqual([new Error('cancel boom')]);
    } finally {
      captured.restore();
    }
  });
});

describe('zip — 관통 throw 뒤 자가구동 재개', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('멤버의 첫 Pull이 던져도 다음 하류 Pull이 나머지 멤버 구독과 그 멤버 구동을 잇는다', () => {
    const flaky = pullCounter(2, { failFirstPull: true });
    const steady = pullCounter(2);
    const d = throwingDrive<number[], never>(0);
    Stream.zip(flaky.stream, steady.stream).run(makeRootEnv(), d.sink);

    d.pull();
    expect(d.thrown).toEqual(['pull boom']);
    expect(steady.pulls()).toBe(0);
    d.pull();
    expect(d.values).toEqual([
      [0, 0],
      [1, 1],
    ]);
    expect(d.exits.map(e => e._tag)).toEqual(['Success']);
    // 재개가 구독 순서를 바꿔 steady가 먼저 끝까지 당겨진다 — 합은 무-throw 기준선 5(3·2)보다 1 많다.
    expect([flaky.pulls(), steady.pulls()]).toEqual([3, 3]);
    expect(d.thrown).toEqual(['pull boom']);
  });

  it('재개는 표식이 선 멤버만 당긴다 — 응답을 기다리는 멤버는 다시 당기지 않는다', () => {
    const waiting = pullCounter(1, { delay: 10 });
    const flaky = pullCounter(1, { failFirstPull: true });
    const d = throwingDrive<number[], never>(0);
    Stream.zip(waiting.stream, flaky.stream).run(makeRootEnv(), d.sink);

    d.pull();
    expect(d.thrown).toEqual(['pull boom']);
    d.pull();
    d.pull();
    expect(waiting.pulls()).toBe(1);
    vi.runAllTimers();
    expect(d.values).toEqual([[0, 0]]);
    expect(d.exits.map(e => e._tag)).toEqual(['Success']);
    expect(d.thrown).toEqual(['pull boom']);
  });

  it('표식 뒤에 스스로 끝난 멤버는 재개가 다시 당기지 않는다', () => {
    const log: string[] = [];
    // 값 둘을 낸 뒤 Success로 끝내고, 같은 Pull에서 뒤늦게 던진다.
    const endsThenThrows = Stream.make<number, never, never>((_env, sink) => {
      let pulls = 0;
      let ended = false;
      sink(
        start((signal: TalkbackKind) => {
          if (signal === TalkbackKind.Cancel) return;
          pulls += 1;
          log.push(ended ? 'pull-after-terminate' : 'pull');
          if (pulls <= 2) {
            sink(push(pulls));
            return;
          }
          ended = true;
          sink(terminate(Exit.success));
          throw new Error('after terminate boom');
        })
      );
    });
    const slow = pullCounter(2, { delay: 10 });
    const d = throwingDrive<number[], never>(0);
    Stream.zip(endsThenThrows, slow.stream).run(makeRootEnv(), d.sink);

    d.pull();
    expect(d.thrown).toEqual(['after terminate boom']);
    d.pull(); // 남은 멤버를 구독한다 — 끝난 멤버의 표식은 다시 당기지 않는다
    vi.runAllTimers();
    expect(log).toEqual(['pull', 'pull', 'pull']);
    expect(d.values).toEqual([
      [1, 0],
      [2, 1],
    ]);
    expect(d.exits.map(e => e._tag)).toEqual(['Success']);
    expect(d.thrown).toEqual(['after terminate boom']);
  });

  it('재개 중 앞 멤버가 전체를 끝내면 뒤 멤버는 다시 당기지 않는다', () => {
    const log: string[] = [];
    const flaky = (tag: string, second: 'fail' | 'idle') =>
      Stream.make<number, string, never>((_env, sink) => {
        let pulls = 0;
        let cancelled = false;
        sink(
          start((signal: TalkbackKind) => {
            if (signal === TalkbackKind.Cancel) {
              cancelled = true;
              log.push(`cancel:${tag}`);
              return;
            }
            pulls += 1;
            log.push(cancelled ? `pull-after-cancel:${tag}` : `pull:${tag}`);
            if (pulls === 1) throw new Error(`${tag} boom`);
            if (second === 'fail') {
              sink(terminate(Exit.fail(`E-${tag}`)));
            }
          })
        );
      });
    const d = throwingDrive<number[], string>(0);
    Stream.zip(flaky('a', 'fail'), flaky('b', 'idle')).run(
      makeRootEnv(),
      d.sink
    );

    d.pull(); // a의 첫 Pull이 던진다
    d.pull(); // b를 구독하고 b의 첫 Pull이 던진다
    d.pull(); // 재개가 a를 당겨 전체가 Failure로 끝난다
    expect(d.thrown).toEqual(['a boom', 'b boom']);
    expect(d.exits.map(e => e._tag)).toEqual(['Failure']);
    expect(log).toEqual(['pull:a', 'pull:b', 'pull:a', 'cancel:b']);
  });

  it('재개로 다시 당긴 멤버는 이후 하류 Pull에 또 당겨지지 않는다', () => {
    const flaky = pullCounter(2, { failFirstPull: true, delay: 10 });
    const d = throwingDrive<number[], never>(0);
    Stream.zip(flaky.stream).run(makeRootEnv(), d.sink);

    d.pull();
    expect(d.thrown).toEqual(['pull boom']);
    d.pull(); // 표식이 선 멤버를 다시 당긴다 — 응답은 타이머가 준다
    d.pull();
    d.pull();
    // 표식을 지우지 않으면 응답을 기다리는 멤버에 하류 Pull마다 Pull이 겹친다.
    expect(flaky.pulls()).toBe(2);
    expect(vi.getTimerCount()).toBe(1);
    vi.runAllTimers();
    expect(d.values).toEqual([[0], [1]]);
    expect(d.exits.map(e => e._tag)).toEqual(['Success']);
    expect(d.thrown).toEqual(['pull boom']);
  });

  it('동기 배달이 던져도 다음 하류 Pull이 남은 값을 잇는다', () => {
    const src = pullCounter(3);
    const d = throwingDrive<number[], never>(2);
    Stream.zip(src.stream).run(makeRootEnv(), d.sink);

    d.pull();
    expect(d.thrown).toEqual(['sink boom']);
    d.pull();
    expect(d.values).toEqual([[0], [1], [2]]);
    expect(d.exits.map(e => e._tag)).toEqual(['Success']);
    expect(src.pulls()).toBe(4);
    expect(d.thrown).toEqual(['sink boom']);
  });

  it('비동기 멤버의 배달이 던져도 다음 하류 Pull이 그 멤버를 다시 당긴다', () => {
    const src = pullCounter(2, { delay: 10 });
    const d = throwingDrive<number[], never>(1);
    Stream.zip(src.stream).run(makeRootEnv(), d.sink);

    d.pull();
    expect(() => vi.advanceTimersByTime(10)).toThrow('sink boom');
    expect(vi.getTimerCount()).toBe(0);
    d.pull();
    vi.runAllTimers();
    expect(d.values).toEqual([[0], [1]]);
    expect(d.exits.map(e => e._tag)).toEqual(['Success']);
    expect(d.thrown).toEqual([]);
  });
});

describe('zip — 끝난 멤버에는 Cancel을 보내지 않는다', () => {
  /** 첫 Pull에 실패로 끝나고, Cancel을 받으면 그때 자기가 이미 끝났는지 적는 멤버. */
  const recording = (tag: string, log: string[]) =>
    Stream.make<number, string, never>((_env, sink) => {
      let ended = false;
      sink(
        start((signal: TalkbackKind) => {
          if (signal === TalkbackKind.Cancel) {
            log.push(ended ? `cancel-after-terminate:${tag}` : `cancel:${tag}`);
            return;
          }
          ended = true;
          sink(terminate(Exit.fail(`E-${tag}`)));
        })
      );
    });

  it('앞 멤버가 동기로 실패하면 뒤 멤버는 구독하지 않는다', () => {
    let subscribed = 0;
    const tracked = Stream.make<number, never, never>((_env, sink) => {
      subscribed += 1;
      sink(start(() => {}));
    });
    const { exit } = collect(Stream.zip(Stream.fail('boom'), tracked));

    expect(Exit.isFailure(exit) && exit.error).toBe('boom');
    expect(subscribed).toBe(0);
  });

  it('실패한 멤버에는 Cancel을 보내지 않고 살아 있는 형제만 취소한다', () => {
    const log: string[] = [];
    const exits: string[] = [];
    const alive = Stream.make<number, string, never>((_env, sink) => {
      sink(
        start((signal: TalkbackKind) => {
          if (signal === TalkbackKind.Cancel) {
            log.push('cancel:alive');
          }
        })
      );
    });
    Stream.zip(alive, recording('a', log)).subscribe({
      terminate: exit => exits.push(exit._tag),
    });

    expect(exits).toEqual(['Failure']);
    expect(log).toEqual(['cancel:alive']);
  });
});

describe('zip — 재개 시 끝난 멤버의 소진을 다시 본다', () => {
  it('튜플 배달이 던진 뒤 짝이 더 없으면 다음 하류 Pull이 Success로 끝낸다', () => {
    const tail = pullCounter(5);
    const d = throwingDrive<number[], never>(1);
    Stream.zip(Stream.of(9), tail.stream).run(makeRootEnv(), d.sink);

    d.pull();
    expect(d.thrown).toEqual(['sink boom']);
    expect(d.values).toEqual([[9, 0]]);
    d.pull();
    expect(d.exits.map(e => e._tag)).toEqual(['Success']);
    expect(tail.pulls()).toBe(1);
    expect(d.thrown).toEqual(['sink boom']);
  });
});

describe('zip — 떠난 뒤 도착한 멤버의 Start', () => {
  it('형제 실패 뒤 늦게 도착한 멤버의 Start에는 Cancel을 보내고 그 throw는 보고된다', async () => {
    const captured = captureUnhandled();
    try {
      const log: string[] = [];
      const exits: string[] = [];
      let greet: () => void = () => {};
      const late = Stream.make<number, never, never>((_env, sink) => {
        greet = () =>
          sink(
            start((signal: TalkbackKind) => {
              log.push(signal === TalkbackKind.Cancel ? 'cancel' : 'pull');
              if (signal === TalkbackKind.Cancel) {
                throw new Error('late cancel boom');
              }
            })
          );
      });
      Stream.zip(late, Stream.fail('boom')).subscribe({
        terminate: exit => exits.push(exit._tag),
      });

      expect(exits).toEqual(['Failure']);
      // 끊어 주지 않으면 그 멤버는 아무도 취소하지 않는 고아가 된다.
      expect(() => greet()).not.toThrow();
      expect(log).toEqual(['cancel']);
      await captured.flush();
      expect(captured.errors).toEqual([new Error('late cancel boom')]);
    } finally {
      captured.restore();
    }
  });
});

describe('zip — 배달 중에 끝난 멤버는 다시 당기지 않는다', () => {
  /** 첫 Pull에 값 하나를 동기로 내고, Cancel 뒤에 Pull이 오면 log에 남기는 멤버. */
  const recording = <A>(tag: string, value: A, log: string[]) =>
    Stream.make<A, never, never>((_env, sink) => {
      let pulls = 0;
      let cancelled = false;
      sink(
        start((signal: TalkbackKind) => {
          if (signal === TalkbackKind.Cancel) {
            cancelled = true;
            log.push(`cancel:${tag}`);
            return;
          }
          if (cancelled) {
            log.push(`pull-after-cancel:${tag}`);
            return;
          }
          pulls += 1;
          if (pulls === 1) {
            sink(push(value));
          }
        })
      );
    });

  it('하류가 튜플 배달 중에 취소하면 멤버에 Cancel 뒤 Pull을 보내지 않는다', () => {
    const log: string[] = [];
    let talkback: Talkback = noopTalkback;
    const sink: Sink<[number, string], never> = signal => {
      if (signal.tag === SinkSignalKind.Start) {
        talkback = signal.talkback;
        return;
      }
      if (signal.tag === SinkSignalKind.Push) {
        talkback(TalkbackKind.Cancel);
      }
    };
    Stream.zip(recording('a', 1, log), recording('b', 'x', log)).run(
      makeRootEnv(),
      sink
    );

    talkback(TalkbackKind.Pull);
    expect(log).toEqual(['cancel:a', 'cancel:b']);
  });

  it('튜플 배달 중에 그 멤버가 값을 남긴 채 끝나면 끝난 멤버에 Pull을 보내지 않는다', () => {
    const log: string[] = [];
    let emitA: (value: number) => void = () => {};
    let completeA: () => void = () => {};
    const a = Stream.make<number, never, never>((_env, sink) => {
      let ended = false;
      sink(
        start((signal: TalkbackKind) => {
          if (signal === TalkbackKind.Cancel) {
            log.push('cancel:a');
            return;
          }
          if (ended) {
            log.push('pull-after-terminate:a');
          }
        })
      );
      emitA = value => sink(push(value));
      completeA = () => {
        ended = true;
        sink(terminate(Exit.success));
      };
    });
    let emitB: (value: string) => void = () => {};
    const b = Stream.make<string, never, never>((_env, sink) => {
      sink(start(() => {}));
      emitB = value => sink(push(value));
    });
    const values: Array<[number, string]> = [];
    const exits: string[] = [];
    Stream.zip(a, b).subscribe({
      next: tuple => {
        values.push(tuple);
        // 짝 없는 값을 큐에 남긴 채 끝난다 — 소진이 아니라 zip은 아직 끝나지 않는다.
        if (values.length === 1) {
          emitA(2);
          completeA();
        }
      },
      terminate: exit => exits.push(exit._tag),
    });

    emitB('x');
    emitA(1);
    expect(log).toEqual([]);
    emitB('y');
    expect(values).toEqual([
      [1, 'x'],
      [2, 'y'],
    ]);
    expect(exits).toEqual(['Success']);
    expect(log).toEqual([]);
  });
});
