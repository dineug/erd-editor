import type { Exit } from '@/core/exit';
import { type Hub, makeHub } from '@/stream/_hub';
import { Stream } from '@/stream/stream';

export class SubjectImpl<A, E> extends Stream<A, E, never> {
  private readonly hub: Hub<A, E>;

  constructor(hub: Hub<A, E>) {
    super(hub.source);
    this.hub = hub;
  }

  /** 지금 듣는 구독자가 있는가. */
  get observed(): boolean {
    return this.hub.size > 0;
  }

  /**
   * 현재 구독자 전원에 value를 동기 즉시 fan-out한다(closed면 no-op). 구독자가 던져도 호출부는 던지지
   * 않는다 — subscribe의 구독자는 보고만 하고 계속 받으며, 날것의 sink만 Failure로 끝나 빠진다. 떠난 구독자에는
   * 라운드 도중이라도 보내지 않는다.
   *
   * @example
   * ```ts
   * subj.push(42);
   * ```
   */
  push(value: A): void {
    this.hub.push(value);
  }

  /**
   * exit로 종료를 멀티캐스트하고 close한다(멱등 — 이후 push/terminate는 no-op). 저장된 Exit는 늦은
   * 구독자에 replay된다. 종료 배달의 throw는 형제를 막지 않고 훅으로 보고된다.
   *
   * @example
   * ```ts
   * subj.terminate(Exit.success);
   * subj.terminate(Exit.fail('boom'));
   * ```
   */
  terminate(exit: Exit<void, E>): void {
    this.hub.terminate(exit);
  }

  /**
   * .push 없는 읽기전용 base Stream 뷰를 반환한다(같은 허브를 구독하되 생산자 API는 비노출).
   * 새 래퍼라 subj !== subj.asStream()(동일성이 아니라 뷰).
   *
   * @example
   * ```ts
   * const view = subj.asStream(); // Stream — .push 없음
   * ```
   */
  asStream(): Stream<A, E, never> {
    return Stream.make((env, sink) => this.run(env, sink));
  }
}

/**
 * Subject 네임스페이스 — Subject.make<A, E = never>()로 핫 multicast 허브를 만든다. 값을 replay하지 않는다 —
 * 구독 즉시 현재값이 필요하면 Signal.make를 쓴다.
 */
export const Subject = {
  make: <A, E = never>(): SubjectImpl<A, E> => {
    const subject = new SubjectImpl<A, E>(makeHub<A, E>());
    // 동결한 객체는 상태 관리자의 Proxy가 감싸지 않는다 — 감싸면 원본과 신원이 달라진다.
    Object.freeze(subject);
    return subject;
  },
};

/** Subject.make가 돌려주는 인스턴스 타입(값 Subject와 동명, Stream 상속). */
export type Subject<A, E> = SubjectImpl<A, E>;
