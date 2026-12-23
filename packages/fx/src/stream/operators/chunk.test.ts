import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vite-plus/test';

import { Exit } from '@/core/exit';
import { Stream } from '@/stream';
import { push, start, terminate } from '@/stream/sink-signal';
import { type Talkback, TalkbackKind } from '@/stream/types';
import { collect, describeExit } from '@/test-utils';

describe('chunk operator', () => {
  it('값을 size개씩 배열로 묶고 잔여는 마지막 청크로 flush한다', () => {
    const { exit, values } = collect(Stream.of(1, 2, 3, 4, 5, 6, 7).chunk(3));
    expect(values).toEqual([[1, 2, 3], [4, 5, 6], [7]]);
    expect(Exit.isSuccess(exit)).toBe(true);
  });

  it('정확히 나눠떨어지면 잔여 청크가 없다', () => {
    const { exit, values } = collect(Stream.of(1, 2, 3, 4, 5, 6).chunk(3));
    expect(values).toEqual([
      [1, 2, 3],
      [4, 5, 6],
    ]);
    expect(Exit.isSuccess(exit)).toBe(true);
  });

  it('size=1이면 각 값이 singleton 배열이 된다', () => {
    const { values } = collect(Stream.of(1, 2, 3).chunk(1));
    expect(values).toEqual([[1], [2], [3]]);
  });

  it('빈 스트림이면 청크 없이 Success로 끝난다', () => {
    const { exit, values } = collect(Stream.of<number>().chunk(3));
    expect(values).toEqual([]);
    expect(Exit.isSuccess(exit)).toBe(true);
  });

  it('size가 1 이상의 정수가 아니면 생성 시점에 RangeError다', () => {
    for (const size of [0, -5, 2.9, Number.NaN, Infinity]) {
      expect(() => Stream.of(1, 2, 3).chunk(size)).toThrow(RangeError);
    }
    // 정적 경로도 구독 없이 팩토리 호출에서 던진다.
    expect(() => Stream.chunk(0)).toThrow(RangeError);
  });

  it('소수 size는 자르지 않고 RangeError다', () => {
    expect(() => Stream.of(1, 2, 3, 4, 5).chunk(2.9)).toThrow(
      /'chunk' size must be an integer >= 1/
    );
  });

  it('Cold 규칙 1: 재구독 시 buffer가 리셋된다', () => {
    const s = Stream.of(1, 2, 3, 4, 5).chunk(2);
    expect(collect(s).values).toEqual([[1, 2], [3, 4], [5]]);
    expect(collect(s).values).toEqual([[1, 2], [3, 4], [5]]); // 공유 오염 없음
  });

  describe('실패/취소 경계', () => {
    it('상류 Failure 시 미충족 잔여 버퍼를 버리고 Failure를 그대로 전달한다', () => {
      const { exit, values } = collect(
        Stream.concat(Stream.of(1, 2, 3, 4), Stream.fail('boom')).chunk(3)
      );
      // 충족된 청크 [1,2,3]은 Failure보다 먼저 나가고, 잔여 [4]는 flush되지 않는다.
      expect(values).toEqual([[1, 2, 3]]);
      expect(describeExit(exit)).toBe('Failure:boom');
    });

    describe('dispose 경계(fake timer)', () => {
      beforeEach(() => vi.useFakeTimers());
      afterEach(() => vi.useRealTimers());

      it('청크 emit 직후 하류 dispose() 시 후속 next/terminate가 역통지되지 않는다(subscribe.settled + Cold 규칙 3)', async () => {
        // 비동기 소스: 매 pull을 타이머로 한 tick 미뤄 1,2,3,4를 낸 뒤 Success로 종료한다(sync면
        // dispose가 미할당이라 비동기로 설계). chunk(3)의 첫 청크 [1,2,3] 수신 시점에 dispose()를 부르면
        // 상류 talkback(Cancel) + scope.close(Interrupt)로 잔여 값 4도 후속 terminate도 안 흐른다.
        const order: string[] = [];
        const src = Stream.make<number, never, never>((_env, sink) => {
          let i = 0;
          let closed = false;
          const talkback: Talkback = signal => {
            if (closed) return;
            if (signal === TalkbackKind.Cancel) {
              closed = true;
              order.push('cancel');
              return;
            }
            setTimeout(() => {
              if (closed) return; // disposal race 가드(취소 후 도착 신호 드롭)
              if (i < 4) {
                sink(push(i++ + 1)); // 1,2,3,4
              } else {
                closed = true;
                order.push('terminate-sent');
                sink(terminate(Exit.success));
              }
            }, 10);
          };
          sink(start(talkback));
        });

        const nexts: number[][] = [];
        let terminated = false;
        const dispose = src.chunk(3).subscribe({
          next: value => {
            nexts.push(value);
            order.push(`next-${value.join(',')}`);
            dispose(); // 첫 청크 수신 즉시 구독 해제
          },
          terminate: () => {
            terminated = true;
            order.push('terminate');
          },
        });

        // 값 1,2,3은 각자 한 tick씩 — 3 도착 시 chunk가 첫 청크를 emit한다.
        await vi.advanceTimersByTimeAsync(30);
        expect(nexts).toEqual([[1, 2, 3]]);

        // dispose 이후로 시간을 더 진행해도 잔여 값/종료 신호가 새어나오지 않는다.
        await vi.advanceTimersByTimeAsync(100);
        expect(nexts).toEqual([[1, 2, 3]]); // 값 4는 드롭
        expect(terminated).toBe(false); // terminate 역통지 없음
        expect(order).toContain('cancel'); // dispose가 상류로 Cancel 전파
        expect(order).not.toContain('terminate-sent'); // 종료 신호 자체가 발사되지 않음
        // dispose가 settled를 막아 타이머 콜백의 후속 sink 호출이 무력화된다.
        expect(vi.getTimerCount()).toBe(0);
      });
    });
  });
});
