import type { Exit } from '@/core/exit';
import { deliverAll, type FanOutRegistry } from '@/stream/_deliver';
import { push, start, terminate } from '@/stream/sink-signal';
import { type Sink, type Source, TalkbackKind } from '@/stream/types';

/** 핫 멀티캐스트 허브 — Subject와 groupBy의 그룹이 함께 쓴다. */
export interface Hub<A, E> {
  /** 구독 — 종료 뒤에 온 구독자는 저장된 Exit를 받는다. */
  readonly source: Source<A, E, never>;
  readonly closed: boolean;
  /** 지금 듣는 구독자 수. */
  readonly size: number;
  push(value: A): void;
  terminate(exit: Exit<void, E>): void;
}

/**
 * 허브 하나를 만든다. onLeave는 구독자가 Cancel로 떠난 직후 불린다. push와 terminate는 던지지 않는다 — 던진 구독자는
 * deliverAll이 그 구독만 정산한다.
 */
export function makeHub<A, E>(onLeave?: () => void): Hub<A, E> {
  const sinks = new Set<Sink<A, E>>();
  /** 종료 Exit — 있으면 닫힌 허브이고 늦은 구독자에 replay한다. */
  let exit: Exit<void, E> | undefined;
  const drop = (sink: Sink<A, E>) => {
    sinks.delete(sink);
  };
  /** push 라운드의 생존 술어 — 종료·Cancel로 떠난 sink에는 보내지 않는다. */
  const live: FanOutRegistry<A, E> = {
    isLive: sink => exit === undefined && sinks.has(sink),
    drop,
  };
  /** 종료 라운드의 생존 술어 — 목록을 라운드 뒤에 비우므로 라운드 중 Cancel한 형제를 건너뛴다. */
  const ending: FanOutRegistry<A, E> = {
    isLive: sink => sinks.has(sink),
    drop,
  };

  /** 늦은 구독자 — 핸드셰이크 뒤 replay한다. Start 중 Cancel했으면 죽은 채널이라 보내지 않는다. */
  const replay = (sink: Sink<A, E>, stored: Exit<void, E>) => {
    let cancelled = false;
    sink(
      start(signal => {
        if (signal === TalkbackKind.Cancel) {
          cancelled = true;
        }
      })
    );
    if (!cancelled) {
      sink(terminate(stored));
    }
  };

  return {
    source: (_env, sink) => {
      if (exit !== undefined) {
        replay(sink, exit);
        return;
      }
      sinks.add(sink);
      // 구독 배달이 던지면 그 sink를 목록에 남기지 마라 — 남으면 구독은 실패했는데 이후
      // push를 계속 받는 유령이 된다. 등록을 배달 뒤로 미루는 것으로는 못 고친다(배달 중
      // 재진입 push가 신규 구독자를 건너뛴다).
      try {
        sink(
          start(signal => {
            // Pull: no-op — 백프레셔를 의도적으로 무시하는 핫 핵.
            if (signal !== TalkbackKind.Cancel || !sinks.delete(sink)) return;
            onLeave?.();
          })
        );
      } catch (error) {
        sinks.delete(sink);
        throw error;
      }
    },
    get closed() {
      return exit !== undefined;
    },
    get size() {
      return sinks.size;
    },
    push(value) {
      if (exit !== undefined) return;
      deliverAll([...sinks], push(value), live);
    },
    terminate(next) {
      if (exit !== undefined) return;
      exit = next;
      deliverAll([...sinks], terminate(next), ending);
      // 라운드 뒤에 비운다 — 앞에서 비우면 라운드 중 Cancel한 형제를 가를 술어가 없다.
      sinks.clear();
    },
  };
}
