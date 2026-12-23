import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { makeRootEnv } from '@/core/env';
import { Exit } from '@/core/exit';
import { Stream } from '@/stream';
import { noopTalkback, push, start, terminate } from '@/stream/sink-signal';
import {
  type Sink,
  SinkSignalKind,
  type Source,
  type Talkback,
  TalkbackKind,
} from '@/stream/types';
import { collect } from '@/test-utils';

describe('flat operator', () => {
  it('iterable 스트림을 한 단계 평탄화하고 Success로 끝난다', () => {
    const { exit, values } = collect(Stream.of([1, 2], [3], [4, 5]).flat());
    expect(values).toEqual([1, 2, 3, 4, 5]);
    expect(Exit.isSuccess(exit)).toBe(true);
  });

  it('빈 iterable 요소는 건너뛴다', () => {
    const { values } = collect(Stream.of([1], [], [2]).flat());
    expect(values).toEqual([1, 2]);
  });

  it('빈 스트림은 빈 결과로 끝난다', () => {
    const { exit, values } = collect(Stream.of<number[]>().flat());
    expect(values).toEqual([]);
    expect(Exit.isSuccess(exit)).toBe(true);
  });

  it('map과 합성된다(값 → iterable 후 평탄화)', () => {
    const { values } = collect(
      Stream.of(1, 2)
        .map(x => [x, x * 10])
        .flat()
    );
    expect(values).toEqual([1, 10, 2, 20]);
  });

  it('Cold 규칙 1: 재구독 시 상태가 리셋된다', () => {
    const s = Stream.of([1, 2], [3]).flat();
    expect(collect(s).values).toEqual([1, 2, 3]);
    expect(collect(s).values).toEqual([1, 2, 3]); // 공유 오염 없음
  });

  describe('종료/취소 경계', () => {
    it('상류 Failure를 Push 없이 그대로 하류로 전달한다', () => {
      // fail는 Iterable 값을 내지 않고 즉시 Failure이므로,
      // flat은 Push 핸들러를 한 번도 타지 않고 Terminate(Failure)만 투명 전달한다.
      const source = Stream.fail('boom') as Stream<
        Iterable<number>,
        string,
        never
      >;
      const { exit, values } = collect(source.flat());
      expect(values).toEqual([]);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(exit.error).toBe('boom');
      }
    });

    it('iterable 순회 중 하류 cancel 시 잔여 원소 push를 멈추고 종료를 역통지하지 않는다', () => {
      // of([1..5]) → flat. 큰 iterable을 eager-push로 동기 순회하는 도중 두 번째 값에서 하류가
      // talkback(Cancel)을 보내면 if (closed) break가 잔여(3,4,5)를 막고 terminate도 안 보낸다.
      // of는 동기 eager라 반환 dispose가 아직 없으므로, 하류 sink의 push 핸들러 안에서 cancel을 보낸다.
      const seen: number[] = [];
      const terminated: unknown[] = [];
      let talkback: Talkback = noopTalkback;

      const sink: Sink<number, never> = signal => {
        if (signal.tag === SinkSignalKind.Start) {
          talkback = signal.talkback;
          talkback(TalkbackKind.Pull); // 부트스트랩
          return;
        }
        if (signal.tag === SinkSignalKind.Push) {
          seen.push(signal.value);
          if (signal.value === 2) {
            talkback(TalkbackKind.Cancel); // 순회 도중 취소
          }
          return;
        }
        terminated.push(signal.exit);
      };

      Stream.of([1, 2, 3, 4, 5]).flat().run(makeRootEnv(), sink);

      // 1,2까지만 받고 cancel — 3,4,5는 막혀야 한다.
      expect(seen).toEqual([1, 2]);
      // 종료 신호(Success/Failure/Interrupt 어느 것도) 역통지 없음.
      expect(terminated).toEqual([]);
    });

    it('cancel이 상류로 전파되어 다음 iterable을 더 당기지 않는다(비동기 lockstep 소스)', () => {
      vi.useFakeTimers();
      // 한 번에 iterable 하나씩 비동기로 내려주는 커스텀 소스.
      // pull마다 setTimeout으로 다음 iterable을 emit하고, cancel 수신 시
      // 자기 타이머를 정리하고 더는 emit하지 않는다.
      const chunks: Array<number[]> = [[1], [2], [3]];
      const lockstep: Source<Iterable<number>, never, never> = (_env, sink) => {
        let i = 0;
        let closed = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const talkback: Talkback = signal => {
          if (closed) {
            return;
          }
          if (signal === TalkbackKind.Cancel) {
            closed = true;
            if (timer !== undefined) {
              clearTimeout(timer);
              timer = undefined;
            }
            return;
          }
          // Pull: 다음 chunk를 비동기로 내려준다.
          if (i >= chunks.length) {
            sink(terminate(Exit.success)); // 더 줄 게 없으면 Success.
            return;
          }
          const chunk = chunks[i++];
          timer = setTimeout(() => {
            if (closed) {
              return;
            }
            sink(push(chunk));
          }, 100);
        };
        sink(start(talkback));
      };

      const seen: number[] = [];
      const dispose = Stream.make(lockstep)
        .flat()
        .subscribe({
          next: value => seen.push(value),
        });

      vi.advanceTimersByTime(100); // 첫 chunk [1] emit → flat이 1 push 후 상류 Pull
      expect(seen).toEqual([1]);
      // 두 번째 chunk를 위한 타이머가 무장되어 있다.
      expect(vi.getTimerCount()).toBe(1);

      dispose(); // flat 래퍼 talkback → 상류 Cancel → 타이머 정리
      expect(vi.getTimerCount()).toBe(0);

      vi.advanceTimersByTime(1000);
      expect(seen).toEqual([1]); // 추가 emit 없음
    });

    afterEach(() => {
      vi.useRealTimers();
    });
  });
});
