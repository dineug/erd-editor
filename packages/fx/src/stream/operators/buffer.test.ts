import { describe, expect, it } from 'vite-plus/test';

import { Exit, Stream, Subject } from '@/index';
import { countedHub } from '@/test-utils';

describe('buffer operator', () => {
  it('notifier emit마다 수집된 배열을 방출하고 버퍼를 리셋한다', () => {
    const src = Subject.make<number>();
    const notif = Subject.make<void>();
    const out: number[][] = [];
    src
      .asStream()
      .buffer(notif.asStream())
      .subscribe({ next: a => out.push(a) });
    src.push(1);
    src.push(2);
    notif.push(); // [1, 2]
    src.push(3);
    notif.push(); // [3]
    expect(out).toEqual([[1, 2], [3]]);
  });

  it('빈 윈도우는 빈 배열을 방출한다(RxJS 충실)', () => {
    const src = Subject.make<number>();
    const notif = Subject.make<void>();
    const out: number[][] = [];
    src
      .asStream()
      .buffer(notif.asStream())
      .subscribe({ next: a => out.push(a) });
    notif.push(); // [] — 수집된 값 없음
    src.push(1);
    notif.push(); // [1]
    expect(out).toEqual([[], [1]]);
  });

  it('소스 완료 시 잔여 버퍼를 flush하고 완료한다', () => {
    const src = Subject.make<number>();
    const notif = Subject.make<void>();
    const out: number[][] = [];
    let success = false;
    src
      .asStream()
      .buffer(notif.asStream())
      .subscribe({
        next: a => out.push(a),
        terminate: e => {
          success = Exit.isSuccess(e);
        },
      });
    src.push(1);
    notif.push(); // [1]
    src.push(2);
    src.push(3);
    src.terminate(Exit.success); // 잔여 [2, 3] flush + 완료
    expect(out).toEqual([[1], [2, 3]]);
    expect(success).toBe(true);
  });

  it('notifier 완료는 무시한다 — 소스가 계속 모이고 완료 때 잔여를 낸다', () => {
    const src = Subject.make<number>();
    const notif = Subject.make<void>();
    const out: number[][] = [];
    let success = false;
    const { hub, counter } = countedHub(src);
    hub.buffer(notif.asStream()).subscribe({
      next: a => out.push(a),
      terminate: e => {
        success = Exit.isSuccess(e);
      },
    });
    src.push(1);
    src.push(2);
    expect(counter.subscribers).toBe(1);
    notif.terminate(Exit.success);
    expect(out).toEqual([]);
    expect(counter.subscribers).toBe(1); // 소스는 살아 있다
    expect(success).toBe(false);

    src.push(3);
    src.terminate(Exit.success);
    expect(out).toEqual([[1, 2, 3]]);
    expect(success).toBe(true);
  });

  it('소스 완료 때 남은 것이 없으면 빈 배열을 내고 완료한다', () => {
    const src = Subject.make<number>();
    const notif = Subject.make<void>();
    const log: unknown[] = [];
    src
      .asStream()
      .buffer(notif.asStream())
      .subscribe({
        next: a => log.push(a),
        terminate: exit => log.push(exit._tag),
      });
    src.push(1);
    notif.push();
    src.terminate(Exit.success);
    expect(log).toEqual([[1], [], 'Success']);
  });

  it('cold 소스 + emit 안 하는 notifier → 소스 완료 시 전체를 한 배열로', () => {
    const notif = Subject.make<void>();
    const out: number[][] = [];
    Stream.of(1, 2, 3)
      .buffer(notif.asStream())
      .subscribe({ next: a => out.push(a) });
    expect(out).toEqual([[1, 2, 3]]); // notifier 미emit → 소스 완료 시 전체 flush
  });

  it('소스 실패는 잔여를 버리고 전파한다', () => {
    const src = Subject.make<number, string>();
    const notif = Subject.make<void>();
    const out: number[][] = [];
    let err: string | undefined;
    src
      .asStream()
      .buffer(notif.asStream())
      .subscribe({
        next: a => out.push(a),
        terminate: e => {
          if (Exit.isFailure(e)) {
            err = e.error as string;
          }
        },
      });
    src.push(1);
    src.terminate(Exit.fail('boom')); // 잔여 [1] 버림 + Failure 전파
    expect(out).toEqual([]);
    expect(err).toBe('boom');
  });

  it('notifier 실패는 잔여를 버리고 전파한다', () => {
    const src = Subject.make<number>();
    const notif = Subject.make<void, string>();
    const out: number[][] = [];
    let err: string | undefined;
    src
      .asStream()
      .buffer(notif.asStream())
      .subscribe({
        next: a => out.push(a),
        terminate: e => {
          if (Exit.isFailure(e)) {
            err = e.error as string;
          }
        },
      });
    src.push(1);
    notif.terminate(Exit.fail('boom'));
    expect(out).toEqual([]);
    expect(err).toBe('boom');
  });

  it('dispose 후 추가 push/notify는 무시된다', () => {
    const src = Subject.make<number>();
    const notif = Subject.make<void>();
    const out: number[][] = [];
    const dispose = src
      .asStream()
      .buffer(notif.asStream())
      .subscribe({ next: a => out.push(a) });
    src.push(1);
    dispose();
    src.push(2);
    notif.push();
    expect(out).toEqual([]);
  });

  it('operator 체인과 합성된다(.map으로 길이)', () => {
    const src = Subject.make<number>();
    const notif = Subject.make<void>();
    const out: number[] = [];
    src
      .asStream()
      .buffer(notif.asStream())
      .map(a => a.length)
      .subscribe({ next: n => out.push(n) });
    src.push(1);
    src.push(2);
    notif.push(); // len 2
    src.push(3);
    notif.push(); // len 1
    expect(out).toEqual([2, 1]);
  });
});
