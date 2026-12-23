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
import { Stream } from '@/stream/stream';
import {
  type Sink,
  SinkSignalKind,
  type Talkback,
  TalkbackKind,
} from '@/stream/types';

type AnyStream = Stream<any, any, any>;

/** "아직 첫 값을 내지 않은 슬롯" sentinel — undefined를 적법한 값으로 허용하기 위해 분리. */
const EMPTY = Symbol('combine.empty');

/**
 * 여러 스트림의 가장 최근 값을 튜플로 묶어 emit한다(RxJS combineLatest). 모든 입력이 첫 값을 낸 뒤부터 어느
 * 입력이든 새 값을 낼 때마다 최신값 튜플을 push한다. 모든 입력이 끝나야 끝나므로 값 없이 완료한 입력이 있으면
 * 나머지가 끝날 때까지 튜플 없이 기다린다. 인자가 없으면 빈 튜플 1개를 내고 끝난다.
 *
 * @example
 * ```ts
 * Stream.combine(Stream.of(1, 2), Stream.of('a', 'b')).subscribe({
 *   next: ([n, s]) => console.log(n, s),
 * });
 * ```
 * ```text
 * a:   -1------2----|
 * b:   ----a------b-|
 *      combine(a, b)
 * out: ----[1,a]-[2,a][2,b]|
 * ```
 */
export function combine(): Stream<[], never, never>;
export function combine<A1, E1, R1>(
  s1: Stream<A1, E1, R1>
): Stream<[A1], E1, R1>;
export function combine<A1, E1, R1, A2, E2, R2>(
  s1: Stream<A1, E1, R1>,
  s2: Stream<A2, E2, R2>
): Stream<[A1, A2], E1 | E2, R1 | R2>;
export function combine<A1, E1, R1, A2, E2, R2, A3, E3, R3>(
  s1: Stream<A1, E1, R1>,
  s2: Stream<A2, E2, R2>,
  s3: Stream<A3, E3, R3>
): Stream<[A1, A2, A3], E1 | E2 | E3, R1 | R2 | R3>;
// prettier-ignore
export function combine<A1, E1, R1, A2, E2, R2, A3, E3, R3, A4, E4, R4>(
  s1: Stream<A1, E1, R1>,
  s2: Stream<A2, E2, R2>,
  s3: Stream<A3, E3, R3>,
  s4: Stream<A4, E4, R4>
): Stream<[A1, A2, A3, A4], E1 | E2 | E3 | E4, R1 | R2 | R3 | R4>;
// prettier-ignore
export function combine<A1, E1, R1, A2, E2, R2, A3, E3, R3, A4, E4, R4, A5, E5, R5>(
  s1: Stream<A1, E1, R1>,
  s2: Stream<A2, E2, R2>,
  s3: Stream<A3, E3, R3>,
  s4: Stream<A4, E4, R4>,
  s5: Stream<A5, E5, R5>
): Stream<[A1, A2, A3, A4, A5], E1 | E2 | E3 | E4 | E5, R1 | R2 | R3 | R4 | R5>;
// 6개 이상은 동질 배열로 추론한다(요구서비스 R이 동일해야 정밀하다).
export function combine<A, E, R>(
  ...streams: Stream<A, E, R>[]
): Stream<A[], E, R>;

export function combine(...streams: AnyStream[]): any {
  return Stream.make((env, sink) => {
    const n = streams.length;

    if (n === 0) {
      // 빈 combine — 빈 튜플 1개 emit 후 Success다. Cancel한 하류에는 더 내지 않는다.
      let cancelled = false;
      sink(
        start(signal => {
          if (signal === TalkbackKind.Cancel) {
            cancelled = true;
          }
        })
      );
      if (!cancelled) {
        sink(push([]));
      }
      if (!cancelled) {
        sink(terminateSignal(Exit.success));
      }
      return;
    }

    let closed = false;
    let started = false;
    let subscribed = 0; // 구독을 시작한 멤버 수 — 부트스트랩이 관통 throw로 끊기면 재개가 잇는다
    let pending = n; // 아직 첫 값을 내지 않은 입력 수 — 0이 되면 튜플 emit 시작
    let active = n; // 아직 종료하지 않은 입력 수 — 0이 되면 전체 Success
    const vals: unknown[] = new Array(n).fill(EMPTY);
    const done: boolean[] = new Array(n).fill(false); // Terminate를 보낸 멤버 — Cancel을 보내지 않는다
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
          if (vals[i] === EMPTY) {
            pending -= 1;
          }
          vals[i] = signal.value;
          if (pending === 0) {
            try {
              sink(push(vals.slice())); // 방어 복사
            } catch (error) {
              stalled[i] = true;
              throw error;
            }
          }
          // 배달 중에 이 멤버가 값을 남긴 채 끝났을 수 있다 — 형제가 살아 있어 closed가 서지 않는다.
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
        // Success — 이 멤버의 scope를 즉시 닫아 finalizer를 LIFO 해제한다. 마지막 값은 vals에 남아 계속 조합에 참여한다.
        active -= 1;
        scopes[i]?.close(Exit.success);
        if (active === 0) {
          closed = true;
          sink(terminateSignal(Exit.success));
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
