import { requireCount } from '@/stream/operators/_count';
import { noopTalkback, push, start } from '@/stream/sink-signal';
import {
  type Sink,
  SinkSignalKind,
  type Source,
  type Talkback,
  TalkbackKind,
} from '@/stream/types';

/**
 * 상류에 답을 기다리는 pull을 최대 n개 띄워 두고 도착 즉시 하류로 push한다(순서 비보존). 하류 작업의 동시 수는
 * 제한하지 않는다 — 그것은 flatMap의 concurrency다.
 *
 * @example
 * ```ts
 * Stream.fromIterable([1, 2, 3, 4]).concurrent(2);
 * ```
 * ```text
 * source: -1-2-3-4-|
 *         concurrent(2)   (상류로 pull 최대 2개 유지)
 * result: -1-2-3-4-|       (값 보존, 완료 순서 비보존)
 * ```
 */
export function concurrent(n: number) {
  requireCount('concurrent', 'n', n, { min: 1, infinite: false });
  return <A, E, R>(source: Source<A, E, R>): Source<A, E, R> =>
    (env, sink) => {
      let closed = false;
      let started = false;
      let upstream: Talkback = noopTalkback;
      let outstanding = 0; // 응답(Push) 전인 상류 Pull 수
      let answered = 0; // 받은 Push 누계 — Pull 시도 중 응답이 왔는지 가른다
      let stalled = false; // 관통 throw가 리필을 끊었다 — 다음 하류 Pull이 윈도우를 다시 채운다

      const pullOne = () => {
        const before = answered;
        outstanding += 1;
        try {
          upstream(TalkbackKind.Pull);
        } catch (error) {
          // 응답 없이 던진 Pull은 잃은 슬롯이다. 응답한 뒤 배달이 던졌으면 Push가 이미 슬롯을 돌려줬다.
          if (answered === before) {
            outstanding -= 1;
          }
          stalled = true;
          throw error;
        }
      };

      const inner: Sink<A, E> = signal => {
        if (closed) return;
        if (signal.tag === SinkSignalKind.Start) {
          upstream = signal.talkback;
          sink(
            start(kind => {
              if (closed) return;
              if (kind === TalkbackKind.Cancel) {
                closed = true;
                upstream(TalkbackKind.Cancel);
                return;
              }
              if (!started) {
                started = true;
                for (let i = 0; i < n && !closed; i += 1) {
                  pullOne(); // 윈도우 프라임
                }
                return;
              }
              // 멈춘 윈도우만 복원한다 — 무조건 채우면 배달 중 재진입 Pull이 윈도우를 n 너머로 넓힌다.
              if (stalled) {
                stalled = false;
                while (!closed && outstanding < n) {
                  pullOne();
                }
              }
            })
          );
          return;
        }
        if (signal.tag === SinkSignalKind.Push) {
          outstanding -= 1;
          answered += 1;
          try {
            sink(push(signal.value));
          } catch (error) {
            stalled = true;
            throw error;
          }
          if (!closed) {
            pullOne(); // 비워진 슬롯 리필
          }
          return;
        }
        closed = true;
        sink(signal); // Terminate 투명 전파
      };

      source(env, inner);
    };
}
