import { describe, expect, it } from 'vite-plus/test';

import { makeRootEnv } from '@/core/env';
import { Exit } from '@/core/exit';
import { Stream } from '@/stream';
import { push, start } from '@/stream/sink-signal';
import { type Talkback, TalkbackKind } from '@/stream/types';
import { collect, drive } from '@/test-utils';

describe('takeWhile operator', () => {
  it('predicate가 true인 동안만 emit하고 첫 false에서 그 값 없이 Success로 끝난다', () => {
    const { exit, values } = collect(
      Stream.of(1, 2, 3, 4, 1).takeWhile(v => v < 3)
    );
    expect(values).toEqual([1, 2]);
    expect(Exit.isSuccess(exit)).toBe(true);
  });

  it('전부 true면 전부 emit하고 Success로 끝난다', () => {
    const { exit, values } = collect(Stream.of(1, 2, 3).takeWhile(() => true));
    expect(values).toEqual([1, 2, 3]);
    expect(Exit.isSuccess(exit)).toBe(true);
  });

  it('첫 값이 false면 빈 결과 + Success', () => {
    const { exit, values } = collect(Stream.of(1, 2, 3).takeWhile(() => false));
    expect(values).toEqual([]);
    expect(Exit.isSuccess(exit)).toBe(true);
  });

  it('map과 합성된다', () => {
    const { values } = collect(
      Stream.of(1, 2, 3, 4)
        .map((v: number) => v * 10)
        .takeWhile(v => v < 30)
    );
    expect(values).toEqual([10, 20]);
  });

  it('Cold 규칙 1: 재구독 시 closed 플래그가 리셋된다', () => {
    const s = Stream.of(1, 2, 3, 4, 1).takeWhile(v => v < 3);
    expect(collect(s).values).toEqual([1, 2]);
    expect(collect(s).values).toEqual([1, 2]); // 공유 오염 없음
  });

  it('실패 상류(Terminate Failure)를 투명하게 그대로 전달한다', () => {
    // takeWhile은 Push만 가로채고 Terminate(에러/Interrupt)는 그대로 전달한다.
    const { exit, values } = collect(Stream.fail('boom').takeWhile(() => true));
    expect(values).toEqual([]);
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      expect(exit.error).toBe('boom');
    }
  });

  it('종료 후 상류 초과분을 드롭한다(closed 멱등) — Cancel 무시 상류여도 새지 않는다', () => {
    // 악성 상류: Cancel을 받아도 멈추지 않고 0..4를 계속 push한다.
    // takeWhile은 첫 false 값(2)에서 closed=true + talkback(Cancel) + terminate(success).
    // closed 가드가 없으면 2를 본 뒤 Cancel을 무시한 상류의 3, 4가 하류로 샌다.
    const upstream = Stream.make<number, never, never>((_env, sink) => {
      const tb: Talkback = signal => {
        if (signal === TalkbackKind.Cancel) {
          // Cancel을 무시하고 남은 값을 모두 밀어붙인다(closed 가드 실효 검증).
          sink(push(3));
          sink(push(4));
          return;
        }
        // 첫 Pull에 0,1,2를 한 번에 burst push한다.
        sink(push(0));
        sink(push(1));
        sink(push(2)); // 여기서 takeWhile이 false → Cancel(위에서 무시) → terminate
      };
      sink(start(tb));
    });

    const d = drive<number, never>();
    upstream.takeWhile(v => v < 2).run(makeRootEnv(), d.sink);
    d.pull(); // 부트스트랩 — 상류가 burst push

    // 2에서 false → 종료. 그 이전(0,1)만 새고, Cancel 무시 상류의 2/3/4는 드롭.
    expect(d.values).toEqual([0, 1]);
    expect(d.exits).toEqual([Exit.success]);
  });

  it('inclusive: true면 첫 false 값까지 포함해 emit하고 끝난다', () => {
    const { exit, values } = collect(
      Stream.of(1, 2, 3, 4).takeWhile(v => v < 3, { inclusive: true })
    );
    expect(values).toEqual([1, 2, 3]); // 3은 predicate false지만 inclusive로 포함
    expect(Exit.isSuccess(exit)).toBe(true);
  });

  it('inclusive: true에서 첫 값이 바로 false면 그 값만 emit하고 끝난다', () => {
    const { values } = collect(
      Stream.of(10, 20).takeWhile(() => false, { inclusive: true })
    );
    expect(values).toEqual([10]);
  });
});

function positionalInclusiveIsGone(): void {
  // @ts-expect-error inclusive는 옵션 객체로만 받는다
  Stream.of(1).takeWhile(() => true, true);
}
void positionalInclusiveIsGone;
