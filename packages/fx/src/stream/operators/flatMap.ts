import { Exit, type UnknownError } from '@/core/exit';
import { reportUnhandledError } from '@/core/report';
import { makeLazyChildScope, type Scope } from '@/core/scope';
import { cancelQuietly, cleanupThen } from '@/stream/_deliver';
import { requireCount } from '@/stream/operators/_count';
import { requireStream } from '@/stream/operators/_stream';
import {
  noopTalkback,
  push,
  start,
  terminate as terminateSignal,
} from '@/stream/sink-signal';
import type { Stream } from '@/stream/stream';
import {
  type Sink,
  SinkSignalKind,
  type Source,
  type Talkback,
  TalkbackKind,
} from '@/stream/types';

interface InnerRecord {
  talkback: Talkback;
  scope: Scope;
  started: boolean;
  done: boolean;
}

/**
 * flatMap 계열의 공용 엔진 — 값마다 f로 만든 inner를 lazy child scope에서 구독하고 inner 값은 도착 즉시 push한다.
 * concurrency는 동시 inner 수 상한이고 그 위로 온 핫 outer 값은 줄을 세운다. switchMode는 새 outer 값에 직전
 * inner를 취소한다. inner 실패는 Failure로 전파하며 나머지 inner를 동반 취소한다.
 */
function flatMapWith<A, B, E2, R2>(
  f: (value: A) => Stream<B, E2, R2>,
  concurrency: number,
  switchMode: boolean
) {
  return <E, R>(source: Source<A, E, R>): Source<B, E | E2, R | R2> =>
    (env, sink) => {
      let closed = false;
      let started = false;
      let outerTalkback: Talkback = noopTalkback;
      // Success·Failure 무관하게 outer가 Terminate를 보냈다 — 끝난 outer에는 Cancel을 보내지 않는다.
      let outerDone = false;
      let outerPulling = false;
      let outerPullPending = false;
      const active: InnerRecord[] = [];
      // 찬 자리 수 — f를 부르기 전에 차고 inner가 완료해야 빈다. 갈아치움의 취소는 자리를 비우지 않으므로 f 안에서
      // outer가 끝나도 뒤이을 inner를 두고 완료하지 않는다.
      let occupied = 0;
      // 자리가 없을 때 온 outer 값 — Pull을 기다리지 않는 핫 outer만 여기에 쌓인다.
      const waiting: A[] = [];
      let admitting = false;
      // 관통 throw로 재-Pull을 잃은 inner — 하류 Pull이 이 집합만 다시 당긴다.
      const stalled = new Set<InnerRecord>();

      /** inner 1개 취소 — 취소된 inner scope는 Interrupt로 닫는다(Success 완료는 innerSink 몫). */
      const cancelInner = (rec: InnerRecord) => {
        if (rec.done) return;
        rec.done = true;
        try {
          rec.talkback(TalkbackKind.Cancel);
        } finally {
          rec.scope.close(Exit.interrupt); // Cancel 핸들러가 던져도 해제는 finally가 진다
        }
      };

      /** inner 전원 취소 — 하나가 던져도 형제는 완주하고, 첫 throw만 되던지며 나머지는 보고한다. */
      const cancelActive = () => {
        const snapshot = active.slice(0); // 방어 복사(iteration 중 mutation hazard)
        // 비우기를 루프 뒤로 옮기지 마라 — innerSink의 splice가 재진입해 남은 record가 유령이 된다.
        active.length = 0;
        let failed = false;
        let firstError: unknown;
        for (const rec of snapshot) {
          try {
            cancelInner(rec);
          } catch (error) {
            if (failed) {
              reportUnhandledError(error);
            } else {
              failed = true;
              firstError = error;
            }
          }
        }
        if (failed) throw firstError;
      };

      /** 상류·inner 전원 취소 — outer가 던져도 inner 정리는 이어 가고, 첫 throw만 되던지며 둘째는 보고한다. */
      const cancelUpstream = () => {
        let outerFailed = false;
        let outerError: unknown;
        try {
          if (!outerDone) {
            outerTalkback(TalkbackKind.Cancel);
          }
        } catch (error) {
          outerFailed = true;
          outerError = error;
        }
        try {
          cancelActive();
        } catch (error) {
          // finally로 두면 이 throw가 outer의 것을 덮어 흔적이 없다.
          if (!outerFailed) throw error;
          reportUnhandledError(error);
        }
        if (outerFailed) throw outerError;
      };

      const deliverExit = (exit: Exit<void, E | E2 | UnknownError>) => {
        sink(terminateSignal<E | E2>(exit));
      };

      const terminate = (exit: Exit<void, E | E2 | UnknownError>) => {
        if (closed) return;
        closed = true;
        // 뒤에 보낼 신호가 남았다 — 정리가 던져도 배달한다.
        cleanupThen(exit, cancelUpstream, deliverExit);
      };

      const complete = () => {
        if (!closed && outerDone && occupied === 0 && waiting.length === 0) {
          closed = true;
          sink(terminateSignal(Exit.success));
        }
      };

      const pullOuter = () => {
        if (closed || outerDone || outerPulling) return;
        // switchMode는 outer를 eager하게 본다(직전 inner를 갈아치우기 위해).
        if (!switchMode && (occupied >= concurrency || waiting.length > 0)) {
          return;
        }
        outerPulling = true;
        outerPullPending = false;
        try {
          outerTalkback(TalkbackKind.Pull);
        } catch (error) {
          // 관통 throw는 마커를 내리고 요청을 되올린다 — 재-Pull 사슬이 끊겼으니 다음 하류 Pull이 잇는다.
          outerPulling = false;
          outerPullPending = true;
          throw error;
        }
      };

      const pullInner = (rec: InnerRecord) => {
        try {
          rec.talkback(TalkbackKind.Pull);
        } catch (error) {
          stalled.add(rec);
          throw error;
        }
      };

      /** 관통 throw로 멈춘 자가구동만 재개한다 — 표식이 없으면 아무것도 당기지 않는다. */
      const resume = () => {
        // 평시 하류 Pull마다 이터레이터를 만들지 않는다.
        if (stalled.size !== 0) {
          // 집합을 직접 돈다 — 표식은 throw로만 다시 서고 그 throw는 이 루프를 빠져나간다.
          for (const rec of stalled) {
            stalled.delete(rec);
            // 표식 뒤에 끝난 inner(갈아치움·종료)는 다시 당기지 않는다 — Cancel·Terminate 뒤 Pull이 된다.
            if (!rec.done) {
              pullInner(rec);
            }
          }
        }
        admitWaiting();
        if (outerPullPending) {
          pullOuter();
        }
      };

      const innerSink =
        (rec: InnerRecord): Sink<B, E2> =>
        signal => {
          if (signal.tag === SinkSignalKind.Start) {
            if (closed || rec.done) {
              // 떠난 뒤 도착한 Start — 끊어 주지 않으면 그 inner는 아무도 취소하지 않는 고아가 된다.
              cancelQuietly(signal.talkback);
              return;
            }
            rec.started = true;
            rec.talkback = signal.talkback;
            pullInner(rec); // inner 구동(eager)
            return;
          }
          if (closed || rec.done) return;
          if (signal.tag === SinkSignalKind.Push) {
            try {
              sink(push(signal.value)); // 도착 즉시 push
            } catch (error) {
              stalled.add(rec);
              throw error;
            }
            if (!closed && !rec.done) {
              // 이 재-Pull이 표식의 몫을 대신한다 — 남기면 다음 하류 Pull이 응답 대기 중인 inner를 겹쳐 당긴다.
              stalled.delete(rec);
              pullInner(rec);
            }
            return;
          }
          rec.done = true;
          const exit = signal.exit;
          if (Exit.isFailure(exit)) {
            // 실패 당사자는 자기 exit로 닫는다 — Interrupt로 닫으면 span·집계가 실패를 정상으로 센다.
            rec.scope.close(exit);
            terminate(exit);
            return;
          }
          rec.scope.close(Exit.success);
          const index = active.indexOf(rec);
          if (index !== -1) {
            active.splice(index, 1);
          }
          occupied -= 1;
          if (closed) return;
          admitWaiting(); // 자리 비었으니 다음 inner
          pullOuter();
          complete();
        };

      /** 빈 자리만큼 줄 선 값을 펼친다. 동기로 끝나는 inner의 재진입은 바깥 루프가 이어 스택이 깊어지지 않는다. */
      const admitWaiting = () => {
        if (admitting) return;
        admitting = true;
        try {
          while (!closed && waiting.length > 0 && occupied < concurrency) {
            subscribeInner(waiting.shift() as A);
          }
        } finally {
          admitting = false;
        }
      };

      /** outer 값 하나를 inner로 펼쳐 구독하고 outer를 다시 당긴다. */
      const subscribeInner = (value: A) => {
        if (closed) return;
        if (!switchMode) {
          occupied += 1;
        }
        let inner: Stream<B, E2, R2>;
        try {
          // 저자 콜백은 scope·record보다 먼저 부른다 — throw해도 유령 record가 안 남는다.
          inner = requireStream(f(value), 'flatMap·concatMap·switchMap: f');
        } catch (error) {
          if (closed) {
            // f의 부수효과가 하류를 끊은 뒤 던졌다 — 종료를 보낼 곳이 없다.
            reportUnhandledError(error);
            return;
          }
          // 저자 f의 throw와 잘못된 반환값은 이 구독의 실패 종료 신호다(operator.ts failFromCallback 동형).
          terminate(Exit.fail(Exit.unknownError(error)));
          return;
        }
        if (closed) return; // f의 부수효과가 하류를 끊었다 — 구독하면 고아가 된다
        const scope = makeLazyChildScope(env.scope);
        const rec: InnerRecord = {
          talkback: noopTalkback,
          scope,
          started: false,
          done: false,
        };
        active.push(rec);
        if (switchMode) {
          occupied = active.length;
        }
        try {
          inner.run({ ...env, scope }, innerSink(rec));
        } catch (error) {
          // Start 뒤의 throw는 접지 않는다 — 동기 inner의 push가 하류 소비자 throw를 같은 프레임으로 되돌린다.
          if (rec.started) throw error;
          if (rec.done) {
            // run 도중 이 inner가 이미 끝났다(하류 Cancel·갈아치움) — 접을 구독도 받을 호출부도 없다.
            reportUnhandledError(error);
            return;
          }
          // Start 전 throw는 f가 돌려준 Stream의 시동 실패라 저자 축이다 — 하류發이 섞일 수 없으니
          // 이 구독을 접는다. 실패 당사자는 자기 exit로 닫는다.
          const exit = Exit.fail(Exit.unknownError(error));
          rec.scope.close(exit);
          terminate(exit);
          return;
        }
        pullOuter(); // concurrency 허용 시 다음 inner 시작
      };

      /** 갈아치움은 R1이다 — 직전 inner의 Cancel이 던져도 대체 inner 구독과 outer 재-Pull은 진다. */
      const switchInner = (value: A) => {
        cleanupThen(value, cancelActive, subscribeInner);
      };

      const outerSink: Sink<A, E> = signal => {
        if (closed) return;
        if (signal.tag === SinkSignalKind.Start) {
          outerTalkback = signal.talkback;
          const downstream: Talkback = kind => {
            if (closed) return;
            if (kind === TalkbackKind.Cancel) {
              // 하류 취소 — root scope는 creator가 닫는다. 여기선 상류만 정리.
              closed = true;
              try {
                cancelUpstream();
              } catch (error) {
                reportUnhandledError(error); // 뒤에 보낼 신호가 없다 — 전할 곳이 없으니 보고한다
              }
              return;
            }
            if (!started) {
              started = true; // 첫 pull이 구동 신호. 이후 pull은 멈춘 자가구동만 재개한다.
              pullOuter();
              return;
            }
            resume();
          };
          sink(start(downstream));
          return;
        }
        if (signal.tag === SinkSignalKind.Push) {
          outerPulling = false;
          try {
            if (switchMode) {
              switchInner(signal.value);
            } else if (occupied >= concurrency || waiting.length > 0) {
              waiting.push(signal.value);
            } else {
              subscribeInner(signal.value);
            }
          } catch (error) {
            // 이 Push가 타이머 같은 호출부 없는 프레임에서 왔으면 pullOuter의 catch가 스택에 없다.
            // 건너뛴 재-Pull을 여기서 되올리되, 응답을 기다리는 outer Pull이 있으면 겹치지 않는다.
            if (!outerPulling) {
              outerPullPending = true;
            }
            throw error;
          }
          return;
        }
        outerPulling = false;
        outerDone = true;
        const exit = signal.exit;
        if (Exit.isFailure(exit)) {
          terminate(exit);
          return;
        }
        complete();
      };

      source(env, outerSink);
    };
}

/**
 * 각 값을 inner 스트림으로 펼쳐 동시 병합(mergeMap). concurrency로 동시 inner 수를 제한하고, 자리가 없을 때 온 핫
 * 소스의 값은 잃지 않고 줄을 세운다. concurrency는 1 이상의 정수나 Infinity이고 어기면 생성 시점 RangeError다.
 *
 * @example
 * ```ts
 * Stream.of(1, 2).flatMap(x => Stream.of(x, x * 10))
 * ```
 * ```text
 * source: -1------2------|
 *         flatMap(x => Stream.of(x, x * 10))
 * result: -(1 10)-(2 20)-|
 * ```
 */
export function flatMap<A, B, E2, R2>(
  f: (value: A) => Stream<B, E2, R2>,
  options?: { concurrency?: number }
) {
  const concurrency = requireCount(
    'flatMap',
    'concurrency',
    options?.concurrency ?? Infinity,
    { min: 1, infinite: true }
  );
  return flatMapWith<A, B, E2, R2>(f, concurrency, false);
}

/**
 * inner를 순차로 펼친다(직전 inner 완료 후 다음). concurrency=1. inner가 도는 동안 온 핫 소스의 값은 줄을 선다.
 *
 * @example
 * ```ts
 * Stream.of(1, 2).concatMap(x => Stream.of(x, x))
 * ```
 * ```text
 * source: -1------2------|
 *         concatMap(x => Stream.of(x, x))
 * result: -(1 1)--(2 2)--|
 * ```
 */
export function concatMap<A, B, E2, R2>(f: (value: A) => Stream<B, E2, R2>) {
  return flatMapWith<A, B, E2, R2>(f, 1, false);
}

/**
 * 새 outer 값이 오면 직전 inner를 취소하고 최신 inner만 유지(switchMap).
 *
 * @example
 * ```ts
 * Stream.of(1, 2).switchMap(x => Stream.interval(100).map(() => x))
 * ```
 * ```text
 * source: -a---------b---------|
 *         switchMap(x => interval(t).map(() => x))
 * result: -a-a-a-----b-b-b-...   (a의 inner는 b 도착 시 취소)
 * ```
 */
export function switchMap<A, B, E2, R2>(f: (value: A) => Stream<B, E2, R2>) {
  return flatMapWith<A, B, E2, R2>(f, Infinity, true);
}
