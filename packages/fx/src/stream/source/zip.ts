import { Exit } from '@/core/exit';
import { reportUnhandledError } from '@/core/report';
import { makeLazyChildScope, type Scope } from '@/core/scope';
import { cancelQuietly, cleanupThen } from '@/stream/_deliver';
import {
  noopTalkback,
  push,
  start,
  terminate as terminateSignal,
} from '@/stream/sink-signal';
import { endAtOnce } from '@/stream/source/fail';
import { Stream } from '@/stream/stream';
import {
  type Sink,
  SinkSignalKind,
  type Talkback,
  TalkbackKind,
} from '@/stream/types';

type AnyStream = Stream<any, any, any>;

/**
 * 여러 스트림을 인덱스 기준으로 묶는다(RxJS zip) — 각 입력의 i번째 값끼리 위치 튜플로 emit한다.
 * i번째 짝이 모두 도착해야 i번째 튜플이 나간다. 짧은 입력이 끝나면(큐가 비면) 전체가 끝난다.
 * 인자가 없으면 emit 없이 즉시 Success로 끝난다.
 *
 * @example
 * ```ts
 * Stream.zip(Stream.of(1, 2, 3), Stream.of('a', 'b', 'c')).subscribe({
 *   next: ([n, s]) => console.log(n, s), // [1, 'a'], [2, 'b'], [3, 'c']
 * });
 * ```
 * ```text
 * a:   -1---2---3-|
 * b:   ---a---b---c|
 *      zip(a, b)
 * out: ---[1,a]-[2,b]-[3,c]|
 * ```
 */
export function zip(): Stream<[], never, never>;
export function zip<A1, E1, R1>(s1: Stream<A1, E1, R1>): Stream<[A1], E1, R1>;
export function zip<A1, E1, R1, A2, E2, R2>(
  s1: Stream<A1, E1, R1>,
  s2: Stream<A2, E2, R2>
): Stream<[A1, A2], E1 | E2, R1 | R2>;
export function zip<A1, E1, R1, A2, E2, R2, A3, E3, R3>(
  s1: Stream<A1, E1, R1>,
  s2: Stream<A2, E2, R2>,
  s3: Stream<A3, E3, R3>
): Stream<[A1, A2, A3], E1 | E2 | E3, R1 | R2 | R3>;
// prettier-ignore
export function zip<A1, E1, R1, A2, E2, R2, A3, E3, R3, A4, E4, R4>(
  s1: Stream<A1, E1, R1>,
  s2: Stream<A2, E2, R2>,
  s3: Stream<A3, E3, R3>,
  s4: Stream<A4, E4, R4>
): Stream<[A1, A2, A3, A4], E1 | E2 | E3 | E4, R1 | R2 | R3 | R4>;
// prettier-ignore
export function zip<A1, E1, R1, A2, E2, R2, A3, E3, R3, A4, E4, R4, A5, E5, R5>(
  s1: Stream<A1, E1, R1>,
  s2: Stream<A2, E2, R2>,
  s3: Stream<A3, E3, R3>,
  s4: Stream<A4, E4, R4>,
  s5: Stream<A5, E5, R5>
): Stream<[A1, A2, A3, A4, A5], E1 | E2 | E3 | E4 | E5, R1 | R2 | R3 | R4 | R5>;
// 6개 이상은 동질 배열로 추론한다(요구서비스 R이 동일해야 정밀하다).
export function zip<A, E, R>(...streams: Stream<A, E, R>[]): Stream<A[], E, R>;

export function zip(...streams: AnyStream[]): any {
  return Stream.make((env, sink) => {
    const n = streams.length;

    if (n === 0) {
      endAtOnce(sink, Exit.success); // 빈 zip — i번째 값이 없으므로 emit 없이 즉시 Success다
      return;
    }

    let closed = false;
    let started = false;
    let subscribed = 0; // 구독을 시작한 멤버 수 — 부트스트랩이 관통 throw로 끊기면 재개가 잇는다
    const queues: unknown[][] = new Array(n);
    for (let i = 0; i < n; i++) queues[i] = [];
    const done: boolean[] = new Array(n).fill(false);
    // 관통 throw로 재-Pull을 잃은 멤버 — 하류 Pull이 이 멤버만 다시 당긴다.
    const stalled: boolean[] = new Array(n).fill(false);
    const talkbacks: Talkback[] = new Array(n).fill(noopTalkback);
    const scopes: Scope[] = new Array(n);

    /** 멤버 전원 취소(scope는 Interrupt 해제). 끝난 멤버는 건너뛰고, 형제는 완주하며 첫 throw만 되던지고 나머지는 보고한다. */
    const cancelAll = () => {
      let failed = false;
      let firstError: unknown;
      for (let i = 0; i < n; i++) {
        try {
          if (!done[i]) {
            talkbacks[i](TalkbackKind.Cancel);
          }
        } catch (error) {
          if (failed) {
            reportUnhandledError(error);
          } else {
            failed = true;
            firstError = error;
          }
        } finally {
          scopes[i]?.close(Exit.interrupt);
        }
      }
      if (failed) throw firstError;
    };

    const deliverExit = (exit: Exit<void, unknown>) => {
      sink(terminateSignal(exit));
    };

    const terminate = (exit: Exit<void, unknown>) => {
      if (closed) return;
      closed = true;
      // 뒤에 보낼 신호가 남았다 — 정리가 던져도 배달한다.
      cleanupThen(exit, cancelAll, deliverExit);
    };

    /** 이미 끝난 입력의 큐가 비면 더는 짝을 만들 수 없다. 하류 Pull마다 도니 콜백을 할당하지 않는다. */
    const exhausted = () => {
      for (let i = 0; i < n; i++) {
        if (done[i] && queues[i].length === 0) return true;
      }
      return false;
    };

    const tryEmit = () => {
      // 모든 큐가 비지 않은 동안 한 쌍씩 shift해 튜플을 emit한다.
      while (!closed && queues.every(q => q.length > 0)) {
        sink(push(queues.map(q => q.shift())));
        if (closed) return; // emit 중 하류 cancel
        if (exhausted()) {
          terminate(Exit.success);
          return;
        }
      }
    };

    const pullMember = (i: number) => {
      stalled[i] = false;
      try {
        talkbacks[i](TalkbackKind.Pull);
      } catch (error) {
        stalled[i] = true;
        throw error;
      }
    };

    const innerSink =
      (i: number): Sink<unknown, unknown> =>
      signal => {
        if (closed) {
          if (signal.tag === SinkSignalKind.Start) {
            // 떠난 뒤 도착한 Start — 끊어 주지 않으면 그 멤버는 아무도 취소하지 않는 고아가 된다.
            cancelQuietly(signal.talkback);
          }
          return;
        }
        if (signal.tag === SinkSignalKind.Start) {
          talkbacks[i] = signal.talkback;
          pullMember(i); // eager 구동
          return;
        }
        if (signal.tag === SinkSignalKind.Push) {
          queues[i].push(signal.value);
          try {
            tryEmit();
          } catch (error) {
            stalled[i] = true;
            throw error;
          }
          if (!closed && !done[i]) {
            pullMember(i); // 자기 소스 계속 구동
          }
          return;
        }
        done[i] = true;
        const exit = signal.exit;
        if (Exit.isFailure(exit)) {
          // 실패 당사자는 자기 exit로 닫는다 — Interrupt로 닫으면 span·집계가 실패를 정상으로 센다.
          scopes[i]?.close(exit);
          terminate(exit);
          return;
        }
        // Success — 이 멤버의 scope를 즉시 닫아 finalizer를 LIFO 해제한다. 큐에 남은 값은 계속 짝을 이룬다.
        scopes[i]?.close(Exit.success);
        if (queues[i].length === 0) {
          terminate(Exit.success);
        }
      };

    /** 아직 구독하지 않은 멤버를 순서대로 구독한다 — 앞 멤버가 전체를 끝냈으면 멈춘다. */
    const subscribeRest = () => {
      while (subscribed < n && !closed) {
        const i = subscribed;
        subscribed += 1;
        streams[i].run({ ...env, scope: scopes[i] }, innerSink(i));
      }
    };

    /** 관통 throw로 멈춘 자가구동만 재개한다 — 표식이 없으면 아무것도 당기지 않는다. */
    const resume = () => {
      subscribeRest();
      // 튜플 배달이 던지면 그 뒤의 소진 검사가 건너뛰어진다 — 짝이 더 없으면 여기서 끝낸다.
      if (exhausted()) {
        terminate(Exit.success);
        return;
      }
      for (let i = 0; i < n && !closed; i++) {
        // 표식 뒤에 끝난 멤버는 다시 당기지 않는다 — Terminate 뒤 Pull이 된다.
        if (stalled[i] && !done[i]) {
          pullMember(i);
        }
      }
    };

    const downstream: Talkback = signal => {
      if (closed) return;
      if (signal === TalkbackKind.Cancel) {
        // 하류 취소 — root scope는 creator가 닫는다. 여기선 멤버만 정리.
        closed = true;
        try {
          cancelAll();
        } catch (error) {
          reportUnhandledError(error); // 뒤에 보낼 신호가 없다 — 전할 곳이 없으니 보고한다
        }
        return;
      }
      if (started) {
        resume(); // 첫 pull 뒤의 pull은 멈춘 자가구동만 재개한다
        return;
      }
      started = true;
      // 모든 scope를 먼저 fork한 뒤 구동 — 동기 실패 시 아직 run 전인 입력의 scope도 안전하게 닫히게.
      for (let i = 0; i < n; i++) scopes[i] = makeLazyChildScope(env.scope);
      subscribeRest();
    };

    sink(start(downstream));
  });
}
