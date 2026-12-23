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
  pullCounter,
  scriptedMember,
  throwingDrive,
} from '@/test-utils';

describe('combine 소스', () => {
  it('동기 입력: 모든 입력의 최신값 튜플을 emit한다', () => {
    const { exit, values } = collect(
      Stream.combine(Stream.of('a'), Stream.of(1, 2, 3))
    );
    // of('a')가 먼저 완주해 vals[0]='a' 고정 → of(1,2,3) 각 값과 결합
    expect(values).toEqual([
      ['a', 1],
      ['a', 2],
      ['a', 3],
    ]);
    expect(Exit.isSuccess(exit)).toBe(true);
  });

  it('모든 입력이 첫 값을 낼 때까지는 아무것도 emit하지 않는다', () => {
    // of()는 값 없이 즉시 끝나므로 첫 값이 영영 없다 → emit 0, 그래도 모두 끝나 Success
    const { exit, values } = collect(
      Stream.combine(Stream.of(1, 2), Stream.of<number>())
    );
    expect(values).toEqual([]);
    expect(Exit.isSuccess(exit)).toBe(true);
  });

  it('단일 입력은 각 값을 1-튜플로 emit한다', () => {
    expect(collect(Stream.combine(Stream.of(1, 2))).values).toEqual([[1], [2]]);
  });

  it('인자가 없으면 빈 튜플 1개를 emit하고 Success로 끝난다', () => {
    const { exit, values } = collect(Stream.combine());
    expect(values).toEqual([[]]);
    expect(Exit.isSuccess(exit)).toBe(true);
  });

  it('Start 중 Cancel한 sink에는 빈 입력에서도 아무것도 보내지 않는다', () => {
    const log: string[] = [];
    const sink: Sink<[], never> = signal => {
      if (signal.tag === SinkSignalKind.Start) {
        signal.talkback(TalkbackKind.Cancel);
      } else {
        log.push(signal.tag === SinkSignalKind.Push ? 'Push' : 'Terminate');
      }
    };
    Stream.combine().run(makeRootEnv(), sink);
    expect(log).toEqual([]);
  });

  it('빈 튜플 배달 중 Cancel한 sink에는 Terminate를 보내지 않는다', () => {
    const log: string[] = [];
    let talkback: Talkback = noopTalkback;
    const sink: Sink<[], never> = signal => {
      if (signal.tag === SinkSignalKind.Start) {
        talkback = signal.talkback;
        return;
      }
      log.push(signal.tag === SinkSignalKind.Push ? 'Push' : 'Terminate');
      if (signal.tag === SinkSignalKind.Push) {
        talkback(TalkbackKind.Cancel);
      }
    };
    Stream.combine().run(makeRootEnv(), sink);
    expect(log).toEqual(['Push']);
  });

  it('한 입력이 실패하면 나머지를 취소하고 실패로 끝난다', () => {
    const { exit, values } = collect(
      Stream.combine(Stream.of(1), Stream.fail('boom'))
    );
    expect(values).toEqual([]);
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      expect(exit.error).toBe('boom');
    }
  });

  it('Cold 규칙 1: 재구독해도 결과가 동일하다', () => {
    const s = Stream.combine(Stream.of('a'), Stream.of(1, 2));
    expect(collect(s).values).toEqual([
      ['a', 1],
      ['a', 2],
    ]);
    expect(collect(s).values).toEqual([
      ['a', 1],
      ['a', 2],
    ]);
  });

  describe('비동기(fake timer)', () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it('한 입력이 끝나도 마지막 값이 튜플에 남아 계속 결합된다', () => {
      const d = drive<[string, number], never>();
      Stream.combine(Stream.of('x'), Stream.interval(100)).run(
        makeRootEnv(),
        d.sink
      );

      d.pull(); // 부트스트랩 — of('x')는 즉시 완주, interval 무장
      expect(d.values).toEqual([]); // interval 첫 tick 전이라 pending 미충족

      vi.advanceTimersByTime(100);
      expect(d.values).toEqual([['x', 0]]);

      vi.advanceTimersByTime(100);
      expect(d.values).toEqual([
        ['x', 0],
        ['x', 1],
      ]);

      // of가 끝났어도 interval은 살아있다(전체 미완료).
      expect(d.exits).toEqual([]);
    });

    it('값 없이 완료한 입력이 있어도 나머지가 모두 끝나야 완료한다', () => {
      const d = drive<[number, number], never>();
      // of()는 값 없이 끝난다 — 그 슬롯이 EMPTY로 남아 튜플이 영영 불가하다.
      Stream.combine(Stream.interval(5).take(2), Stream.of<number>()).run(
        makeRootEnv(),
        d.sink
      );

      d.pull(); // 부트스트랩 — interval이 먼저 무장된 뒤 of()가 값 없이 완료
      vi.advanceTimersByTime(9);
      expect(d.exits).toEqual([]);
      vi.advanceTimersByTime(1);
      expect(d.values).toEqual([]);
      expect(d.exits).toEqual([Exit.success]);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('cancel이 모든 입력으로 전파되어 타이머를 정리한다', () => {
      const d = drive<[number, number], never>();
      Stream.combine(Stream.interval(100), Stream.interval(100)).run(
        makeRootEnv(),
        d.sink
      );

      d.pull();
      expect(vi.getTimerCount()).toBe(2);

      d.cancel();
      expect(vi.getTimerCount()).toBe(0);
      expect(d.exits).toEqual([]); // 역전송 없음
    });
  });

  // 멤버 A의 finalizer가 멤버 B의 다음 tuple 전에 해제되고, A의 마지막 값은 계속 참여한다.
  describe('멤버 scope 경계(addFinalizer)', () => {
    it('멤버 A finalizer가 B의 다음 tuple 전에 해제되고 A의 마지막 값은 남아 계속 참여한다', () => {
      const order: string[] = [];

      // 멤버 A: 값 'a' 1개 emit 후 Success로 끝난다(→ combine이 scopes[0].close(Exit.success)).
      // finalizer는 env.scope(combine 멤버 lazy fork)에 등록된다.
      const memberA = scriptedMember(['a'], {
        exhaust: 'complete',
        onRelease: () => order.push('A-finalizer'),
      });

      // 멤버 B: 0, 1 두 값을 낸 뒤 Success(combine eager-push라 매 pull에 응답; 무한 방지로 2개 한정).
      const memberB = scriptedMember([0, 1], { exhaust: 'complete' });

      const tuples: Array<[string, number]> = [];
      let talkback: Talkback = noopTalkback;
      const sink: Sink<[string, number], never> = signal => {
        if (signal.tag === SinkSignalKind.Start) {
          talkback = signal.talkback;
        } else if (signal.tag === SinkSignalKind.Push) {
          tuples.push(signal.value);
          order.push(`tuple-${signal.value[0]}-${signal.value[1]}`);
        }
      };

      // 부트스트랩 pull: 멤버를 eager 구동. A는 'a' emit 후 다시 pull되면 Success.
      Stream.combine(memberA, memberB).run(makeRootEnv(), sink);
      talkback(TalkbackKind.Pull);

      // A는 부트스트랩에서 'a' emit → 다시 자기 pull → A Success(scopes[0].close → A-finalizer).
      // B는 부트스트랩에서 0 emit → 둘 다 첫 값 → tuple ['a', 0].
      // A가 끝난 뒤에도 vals[0]='a'는 남아, B의 다음 값과 계속 결합된다.
      expect(tuples).toEqual([
        ['a', 0],
        ['a', 1],
      ]);
      // 핵심 순서: A-finalizer가 B의 두 번째 tuple(['a',1]) emit보다 먼저다.
      const aFinIdx = order.indexOf('A-finalizer');
      const secondTupleIdx = order.indexOf('tuple-a-1');
      expect(aFinIdx).toBeGreaterThanOrEqual(0);
      expect(secondTupleIdx).toBeGreaterThanOrEqual(0);
      expect(aFinIdx).toBeLessThan(secondTupleIdx);
      // 그리고 A의 마지막 값 'a'는 두 번째 tuple에도 그대로 참여한다(vals[i] ⫫ scopes[i]).
      expect(tuples[1][0]).toBe('a');
    });

    it('값 없이 완료한 멤버 scope는 곧장 Success로 닫히고, 형제 scope는 취소될 때 Interrupt로 닫힌다', () => {
      const seenAlive: Array<Exit<unknown, unknown>> = [];
      const seenEmpty: Array<Exit<unknown, unknown>> = [];
      const aliveMember = scriptedMember([1], {
        exhaust: 'hang',
        onRelease: e => seenAlive.push(e),
      });
      // 값 없이 곧장 Success로 끝나는 멤버 — 이 슬롯이 EMPTY로 남아 튜플이 영영 불가하다.
      const emptyMember = scriptedMember<number>([], {
        exhaust: 'complete',
        onRelease: e => seenEmpty.push(e),
      });

      const d = drive<[number, number], never>();
      Stream.combine(aliveMember, emptyMember).run(makeRootEnv(), d.sink);
      d.pull();

      expect(d.values).toEqual([]);
      expect(d.exits).toEqual([]);
      // 완료 당사자는 형제를 기다리지 않고 자기 Success를 본다.
      expect(seenEmpty).toEqual([Exit.success]);
      expect(seenAlive).toEqual([]);
      d.cancel();
      // 살아있던 형제는 취소로 Interrupt를 본다.
      expect(seenAlive).toEqual([Exit.interrupt]);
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

      const { exit } = collect(Stream.combine(aliveMember, failingMember));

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

    it('멤버 실패는 나머지 멤버 scope를 Interrupt로 닫는다(finalizer Interrupt)', () => {
      const seen: Array<Exit<unknown, unknown>> = [];
      // 첫 값 1개만 내고 이후 pull은 무시(살아있는 채로 대기, 끝나지 않음).
      const aliveMember = scriptedMember([1], {
        exhaust: 'hang',
        onRelease: exit => seen.push(exit),
      });

      const { exit } = collect(
        Stream.combine(aliveMember, Stream.fail('boom'))
      );
      expect(Exit.isFailure(exit) && exit.error).toBe('boom');
      // 실패 cascade로 aliveMember의 scope가 Interrupt로 닫혀 finalizer가 Interrupt를 본다.
      expect(seen).toHaveLength(1);
      expect(Exit.isInterrupt(seen[0])).toBe(true);
    });
  });
});

describe('combine — 취소 정리 경계(Cancel throw)', () => {
  it('멤버의 Cancel이 던져도 형제 전원이 취소되고 전원 해제된다', async () => {
    const seen = { cancelled: [] as number[], released: [] as number[] };
    const dispose = Stream.combine(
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
    const dispose = Stream.combine(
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
    const dispose = Stream.combine(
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

      const dispose = Stream.combine(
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
      Stream.combine(cancelThrowingMember(1, seen, 1), failing).run(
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

describe('combine — 관통 throw 뒤 자가구동 재개', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('멤버의 첫 Pull이 던져도 다음 하류 Pull이 나머지 멤버 구독과 그 멤버 구동을 잇는다', () => {
    const flaky = pullCounter(2, { failFirstPull: true });
    const steady = pullCounter(2);
    const d = throwingDrive<number[], never>(0);
    Stream.combine(flaky.stream, steady.stream).run(makeRootEnv(), d.sink);

    d.pull();
    expect(d.thrown).toEqual(['pull boom']);
    expect(steady.pulls()).toBe(0);
    d.pull();
    expect(d.values).toEqual([
      [0, 1],
      [1, 1],
    ]);
    expect(d.exits.map(e => e._tag)).toEqual(['Success']);
    // 무-throw 기준선(3·3)보다 던진 멤버의 Pull이 1 많다.
    expect([flaky.pulls(), steady.pulls()]).toEqual([4, 3]);
    expect(d.thrown).toEqual(['pull boom']);
  });

  it('재개는 표식이 선 멤버만 당긴다 — 응답을 기다리는 멤버는 다시 당기지 않는다', () => {
    const waiting = pullCounter(1, { delay: 10 });
    const flaky = pullCounter(1, { failFirstPull: true });
    const d = throwingDrive<number[], never>(0);
    Stream.combine(waiting.stream, flaky.stream).run(makeRootEnv(), d.sink);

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
    Stream.combine(endsThenThrows, slow.stream).run(makeRootEnv(), d.sink);

    d.pull();
    expect(d.thrown).toEqual(['after terminate boom']);
    d.pull(); // 남은 멤버를 구독한다 — 끝난 멤버의 표식은 다시 당기지 않는다
    vi.runAllTimers();
    expect(log).toEqual(['pull', 'pull', 'pull']);
    expect(d.values).toEqual([
      [2, 0],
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
    Stream.combine(flaky('a', 'fail'), flaky('b', 'idle')).run(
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
    Stream.combine(flaky.stream).run(makeRootEnv(), d.sink);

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
    Stream.combine(src.stream).run(makeRootEnv(), d.sink);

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
    Stream.combine(src.stream).run(makeRootEnv(), d.sink);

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

describe('combine — 끝난 멤버에는 Cancel을 보내지 않는다', () => {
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
    const { exit } = collect(Stream.combine(Stream.fail('boom'), tracked));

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
    Stream.combine(alive, recording('a', log)).subscribe({
      terminate: exit => exits.push(exit._tag),
    });

    expect(exits).toEqual(['Failure']);
    expect(log).toEqual(['cancel:alive']);
  });
});

describe('combine — 완료한 멤버에는 Cancel을 보내지 않는다', () => {
  it('값을 낸 뒤 Success로 끝난 멤버는 형제가 실패해도 Cancel을 받지 않는다', () => {
    const log: string[] = [];
    let failLate: () => void = () => {};
    const completing = Stream.make<number, string, never>((_env, sink) => {
      let pulls = 0;
      let ended = false;
      sink(
        start((signal: TalkbackKind) => {
          if (signal === TalkbackKind.Cancel) {
            log.push(ended ? 'cancel-after-terminate:c' : 'cancel:c');
            return;
          }
          pulls += 1;
          if (pulls === 1) {
            sink(push(1));
            return;
          }
          ended = true;
          sink(terminate(Exit.success));
        })
      );
    });
    const late = Stream.make<number, string, never>((_env, sink) => {
      let pulls = 0;
      let ended = false;
      sink(
        start((signal: TalkbackKind) => {
          if (signal === TalkbackKind.Cancel) {
            log.push(ended ? 'cancel-after-terminate:late' : 'cancel:late');
            return;
          }
          pulls += 1;
          if (pulls === 1) {
            sink(push(2));
          }
        })
      );
      failLate = () => {
        ended = true;
        sink(terminate(Exit.fail('E-late')));
      };
    });
    const exits: string[] = [];
    Stream.combine(completing, late).subscribe({
      terminate: exit => exits.push(exit._tag),
    });

    failLate();
    expect(exits).toEqual(['Failure']);
    expect(log).toEqual([]);
  });
});

describe('combine — 떠난 뒤 도착한 멤버의 Start', () => {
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
      Stream.combine(late, Stream.fail('boom')).subscribe({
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

describe('combine — 배달 중에 끝난 멤버는 다시 당기지 않는다', () => {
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

  it('하류가 조합 배달 중에 취소하면 멤버에 Cancel 뒤 Pull을 보내지 않는다', () => {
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
    Stream.combine(recording('a', 1, log), recording('b', 'x', log)).run(
      makeRootEnv(),
      sink
    );

    talkback(TalkbackKind.Pull);
    expect(log).toEqual(['cancel:a', 'cancel:b']);
  });

  it('조합 배달 중에 그 멤버가 끝나면 끝난 멤버에 Pull을 보내지 않는다', () => {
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
    let completeB: () => void = () => {};
    const b = Stream.make<string, never, never>((_env, sink) => {
      sink(start(() => {}));
      emitB = value => sink(push(value));
      completeB = () => sink(terminate(Exit.success));
    });
    const values: Array<[number, string]> = [];
    const exits: string[] = [];
    Stream.combine(a, b).subscribe({
      next: tuple => {
        values.push(tuple);
        // 마지막 값을 남긴 채 끝난다 — 형제가 살아 있어 combine은 아직 끝나지 않는다.
        if (values.length === 1) {
          completeA();
        }
      },
      terminate: exit => exits.push(exit._tag),
    });

    emitB('x');
    emitA(1);
    expect(log).toEqual([]);
    emitB('y');
    completeB();
    expect(values).toEqual([
      [1, 'x'],
      [1, 'y'],
    ]);
    expect(exits).toEqual(['Success']);
    expect(log).toEqual([]);
  });
});
