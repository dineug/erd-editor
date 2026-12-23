import { describe, expect, it } from 'vite-plus/test';

import { Exit } from '@/core/exit';
import { Stream } from '@/stream';
import { collect } from '@/test-utils';

describe('tap operator', () => {
  it('각 Push에서 f를 호출하고 원래 값을 그대로 흘린다', () => {
    const seen: number[] = [];
    const { exit, values } = collect(Stream.of(1, 2, 3).tap(v => seen.push(v)));
    expect(seen).toEqual([1, 2, 3]); // 부수효과 호출 순서·값
    expect(values).toEqual([1, 2, 3]); // 다운스트림은 원본과 동일
    expect(Exit.isSuccess(exit)).toBe(true);
  });

  it('값을 변환하지 않는다 — f 반환과 무관하게 원값 push', () => {
    const { values } = collect(
      Stream.of(1, 2, 3).tap(() => {
        // 부수효과만, 반환값 없음
      })
    );
    expect(values).toEqual([1, 2, 3]);
  });

  it('부수효과는 다운스트림 push보다 먼저 일어난다', () => {
    const order: string[] = [];
    collect(
      Stream.of(1, 2)
        .tap(v => order.push(`tap:${v}`))
        .map(v => {
          order.push(`map:${v}`);
          return v;
        })
    );
    expect(order).toEqual(['tap:1', 'map:1', 'tap:2', 'map:2']);
  });

  it('종료를 그대로 전달한다', () => {
    const { exit, values } = collect(Stream.of(1, 2, 3).tap(() => {}));
    expect(values).toEqual([1, 2, 3]);
    expect(Exit.isSuccess(exit)).toBe(true);
  });

  it('take와 합성되어 일부만 흐를 때 부수효과도 그만큼만 일어난다', () => {
    const seen: number[] = [];
    const { values } = collect(
      Stream.of(1, 2, 3, 4, 5)
        .tap(v => seen.push(v))
        .take(2)
    );
    expect(values).toEqual([1, 2]);
    expect(seen).toEqual([1, 2]);
  });

  it('실패 상류(Terminate Failure)를 투명 전달하고 f를 호출하지 않는다', () => {
    // tap는 Push에서만 f를 호출하고 Start/Terminate는 sink(signal)로 투명 전달한다.
    // 실패는 값이 아니라 Terminate라 부수효과 f가 한 번도 일어나지 않아야 하며,
    // Failure('boom')이 그대로 하류로 흘러야 한다.
    const seen: number[] = [];
    const { exit, values } = collect(
      Stream.fail('boom').tap((v: number) => seen.push(v))
    );
    expect(values).toEqual([]);
    expect(seen).toEqual([]); // Push가 없었으니 f 미호출
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      expect(exit.error).toBe('boom');
    }
  });

  it('Cold 규칙 1: 재구독 시 부수효과가 다시 발생한다', () => {
    const seen: number[] = [];
    const s = Stream.of(1, 2).tap(v => seen.push(v));
    expect(collect(s).values).toEqual([1, 2]);
    expect(collect(s).values).toEqual([1, 2]);
    expect(seen).toEqual([1, 2, 1, 2]); // 구독마다 다시 호출(공유 오염 없음)
  });
});
