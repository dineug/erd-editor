import type { Env } from '@/core/env';
import { Exit, type UnknownError } from '@/core/exit';
import { reportUnhandledError } from '@/core/report';
import { makeScope, type Scope } from '@/core/scope';
import {
  cancelQuietly,
  deliverAll,
  type FanOutRegistry,
} from '@/stream/_deliver';
import { push, start, terminate } from '@/stream/sink-signal';
import {
  type Sink,
  type SinkSignal,
  SinkSignalKind,
  type Source,
  type Talkback,
  TalkbackKind,
} from '@/stream/types';

/** 상류 구독 1회의 상태. 연결마다 새로 만들어 해제된 연결의 늦은 신호가 다음 세대에 닿지 않게 한다. */
interface Connection<A, E> {
  readonly scope: Scope;
  readonly sink: Sink<A, E>;
  readonly registry: FanOutRegistry<A, E>;
  talkback: Talkback | undefined;
  // 하류 수요가 있다(병합 계약상 대기분 1건). inFlight는 그 수요를 상류에 이미 보냈다는 뜻이다.
  requested: boolean;
  inFlight: boolean;
  // 라운드 중이거나 라운드 뒤 Pull 루프가 스택에 있다 — 이때 온 Pull은 래치만 한다.
  broadcasting: boolean;
  draining: boolean;
  // 해제·종료됐다 — 늦은 Start는 Cancel하고 나머지 신호는 버린다.
  closed: boolean;
}

/** 구독자 1명. released는 Cancel·scope 종료·구독 실패가 세우고 종료 라운드가 생존 판정에 쓴다. */
interface Member {
  released: boolean;
  release(): void;
}

/**
 * lazy refCount multicast — 상류 연결 하나를 여러 하류로 broadcast하고 하류 수요를 상류 Pull 1회로 병합한다.
 * 상류는 R=never이고 연결마다 자기 scope·root span과 연결을 연 구독자의 ambient Reference를 갖는다. 상류가 끝나거나
 * 마지막 구독자가 떠나면 cold로 돌아가고 종료를 replay하지 않는다. 구독 콜백의 throw는 연결도 그 구독도 끊지 않는다.
 *
 * @example
 * ```ts
 * const shared = Stream.interval(100).share();
 * ```
 * ```text
 *    Stream.interval(100).share()   (핫 multicast, refCount)
 * A: ^-0-1-2-3-4-...      (A 구독 → 상류 시작)
 * B: ------^-3-4-...      (B 늦게 구독 → 이전 값 못 받음)
 * ```
 */
export function share() {
  return <A, E>(source: Source<A, E, never>): Source<A, E, never> => {
    const members = new Map<Sink<A, E>, Member>();
    let conn: Connection<A, E> | undefined;
    // 연결 전 창(첫 구독자의 Start 배달 중)에 온 수요 — 연결이 열리면 그 연결로 옮긴다.
    let pendingPull = false;

    const send = (c: Connection<A, E>) => {
      c.inFlight = true;
      try {
        c.talkback!(TalkbackKind.Pull);
      } catch (error) {
        // 관통 throw는 마커만 되돌리고 Pull을 보낸 쪽으로 넘긴다 — 연결을 죽일지는 상류가 정한다.
        c.requested = false;
        c.inFlight = false;
        throw error;
      }
    };

    const request = (c: Connection<A, E>) => {
      // 수요 병합 — 대기·in-flight 수요에 합친다.
      if (c.requested) return;
      c.requested = true;
      if (c.broadcasting || c.draining || c.talkback === undefined) return;
      send(c);
    };

    /**
     * 라운드 중 래치된 수요를 라운드 뒤에 보낸다. 동기로 응답하는 상류의 다음 라운드는 이 루프가 이어
     * 가므로 형제는 원천 순서로 받고 스택은 값 수만큼 깊어지지 않는다.
     */
    const drain = (c: Connection<A, E>) => {
      if (c.draining) return;
      c.draining = true;
      try {
        while (!c.closed && c.requested && !c.inFlight) send(c);
      } finally {
        c.draining = false;
      }
    };

    const broadcast = (c: Connection<A, E>, value: A) => {
      c.requested = false;
      c.inFlight = false;
      c.broadcasting = true;
      try {
        deliverAll([...members.keys()], push(value), c.registry);
      } finally {
        c.broadcasting = false;
      }
      drain(c);
    };

    /** 연결을 닫힌 세대로 돌리고 남은 talkback을 돌려준다. 두 번 불려도 무해하다. */
    const close = (c: Connection<A, E>): Talkback | undefined => {
      if (conn === c) {
        conn = undefined;
      }
      c.closed = true;
      c.requested = false;
      c.inFlight = false;
      const talkback = c.talkback;
      c.talkback = undefined;
      return talkback;
    };

    /** 마지막 구독자 이탈. 연결은 누구의 것도 아니므로 이탈자의 Exit이 아니라 Interrupt로 닫는다. */
    const teardown = (c: Connection<A, E>) => {
      const talkback = close(c);
      // scope 해제는 상류 Cancel의 throw와 무관하게 돈다 — 아니면 finalizer가 통째로 샌다.
      try {
        talkback?.(TalkbackKind.Cancel);
      } finally {
        c.scope.close(Exit.interrupt);
      }
    };

    /**
     * 연결이 끝났다 — 구독자 전원과 연결 scope를 exit으로 닫는다. 구독자는 배달 전에 목록에서 떼어
     * 종료 통지 안의 재구독이 새 연결을 얻게 하고, 라운드 중 Cancel한 구독자는 건너뛴다.
     */
    const finish = (
      c: Connection<A, E>,
      exit: Exit<void, E | UnknownError>,
      except?: Sink<A, E>
    ) => {
      close(c);
      const round = new Map(members);
      members.clear();
      if (except !== undefined) {
        round.delete(except);
      }
      try {
        deliverAll([...round.keys()], terminate(exit), {
          isLive: target => !round.get(target)!.released,
          // 종료 라운드에서 던진 sink는 보고로 끝나 drop이 불리지 않는다 — 목록은 이미 비웠다.
          drop: () => {},
        });
      } finally {
        c.scope.close(exit);
      }
    };

    /** 연결 중 동기 throw — 연결을 되돌리고 합류자는 Failure로 끝낸다. 연결자는 run 호출부가 받는다. */
    const abort = (
      c: Connection<A, E>,
      error: unknown,
      connector: Sink<A, E>
    ) => {
      const talkback = close(c);
      // 되던질 오류는 연결 throw다 — Cancel 오류로 갈아치우지 않는다.
      if (talkback !== undefined) {
        cancelQuietly(talkback);
      }
      const exit: Exit<void, E | UnknownError> = Exit.fail(
        Exit.unknownError(error)
      );
      finish(c, exit, connector);
    };

    const onUpstream = (c: Connection<A, E>, signal: SinkSignal<A, E>) => {
      if (signal.tag === SinkSignalKind.Start) {
        if (c.closed) {
          // Start 전에 해제된 연결 — 늦은 Start에 Cancel 1회.
          cancelQuietly(signal.talkback);
          return;
        }
        c.talkback = signal.talkback;
        // 비동기 greet 전에 온 하류 Pull — 여기서 소화하지 않으면 마커가 latch돼 영구 정지한다.
        if (c.requested) {
          send(c);
        }
        return;
      }
      // 해제·종료된 세대의 신호는 버린다.
      if (c.closed) return;
      if (signal.tag === SinkSignalKind.Push) {
        broadcast(c, signal.value);
        return;
      }
      finish(c, signal.exit);
    };

    const open = (): Connection<A, E> => {
      const c: Connection<A, E> = {
        scope: makeScope(),
        sink: signal => onUpstream(c, signal),
        registry: {
          isLive: target => !c.closed && members.has(target),
          drop: target => {
            // drop 자리에는 teardown의 상류 Cancel throw를 받을 호출부가 없다 — 보고하고 라운드를 잇는다.
            try {
              members.get(target)?.release();
            } catch (error) {
              reportUnhandledError(error);
            }
          },
        },
        talkback: undefined,
        requested: false,
        inFlight: false,
        broadcasting: false,
        draining: false,
        closed: false,
      };
      return c;
    };

    const connect = (env: Env<never>, connector: Sink<A, E>) => {
      const c = open();
      c.requested = pendingPull;
      pendingPull = false;
      conn = c;
      try {
        // 상류 env는 어느 구독자의 것도 아니다 — scope는 연결 scope, span은 root다.
        // context는 연결을 연 구독자의 것이고, R=never라 남는 것은 ambient Reference뿐이다.
        source(
          { context: env.context, scope: c.scope, span: undefined },
          c.sink
        );
      } catch (error) {
        if (conn === c) {
          abort(c, error, connector);
        }
        throw error;
      }
    };

    return (env, sink) => {
      const member: Member = {
        released: false,
        release: () => {
          if (member.released) return;
          member.released = true;
          // 종료 라운드가 이미 걷었거나 같은 sink가 다시 등록됐으면 공유 상태를 건드리지 않는다.
          if (members.get(sink) !== member) return;
          members.delete(sink);
          if (members.size > 0) return;
          if (conn !== undefined) {
            teardown(conn);
          } else {
            // 연결 없이 남은 수요가 다음 구독자에게 새지 않게 한다.
            pendingPull = false;
          }
        },
      };
      members.set(sink, member);
      env.scope.addFinalizer(member.release);
      const talkback: Talkback = signal => {
        if (signal === TalkbackKind.Cancel) {
          member.release();
          return;
        }
        // 해제·종료된 구독자의 Pull은 inert다 — 공유 수요를 세우면 남이 요청 없는 값을 받는다.
        if (members.get(sink) !== member) return;
        if (conn === undefined) {
          pendingPull = true;
          return;
        }
        request(conn);
      };
      // greet가 먼저다 — 동기 방출 상류의 신호가 하류 Start를 앞지르면 handshake 계약이 깨진다.
      // 배달이나 연결이 던지면 이 구독은 실패다 — 등록을 걷어 유령이 refCount를 붙잡지 않게 한다.
      try {
        sink(start(talkback));
        if (conn === undefined && members.size > 0) {
          connect(env, sink);
        }
      } catch (error) {
        try {
          member.release();
        } catch (second) {
          // 되던질 오류는 구독 실패다 — 등록을 걷다 난 상류 Cancel 오류로 갈아치우지 않는다.
          reportUnhandledError(second);
        }
        throw error;
      }
    };
  };
}
