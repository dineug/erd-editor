import { Exit, type UnknownError } from '@/core/exit';
import { reportUnhandledError } from '@/core/report';
import { makeScope } from '@/core/scope';
import { cancelQuietly } from '@/stream/_deliver';
import { type Hub, makeHub } from '@/stream/_hub';
import { noopTalkback, push, start, terminate } from '@/stream/sink-signal';
import { Stream } from '@/stream/stream';
import {
  type Sink,
  SinkSignalKind,
  type Source,
  type Talkback,
  TalkbackKind,
} from '@/stream/types';

/** groupBy가 내는 그룹 하나 — stream은 핫이라 구독한 뒤의 값만 받고, 끝난 뒤에는 종료를 replay한다. */
export interface Group<K, A, E> {
  readonly key: K;
  readonly stream: Stream<A, E, never>;
}

/**
 * 값을 key(value)로 나눠 키마다 그룹 하나를 처음 볼 때 낸다. 그룹을 낸 직후 그 값을 그룹에 흘리므로 받는 즉시
 * 구독해야 첫 값을 받는다. 상류 종료는 그룹들에 먼저, 하류에 나중에 전한다. 하류가 떠나도 구독자가 있는 그룹이 남아
 * 있으면 상류를 유지하고, 마지막 그룹 구독자가 떠날 때 끊는다.
 *
 * @example
 * ```ts
 * Stream.of('a1', 'b1', 'a2')
 *   .groupBy(x => x[0])
 *   .flatMap(({ key, stream }) => stream.map(x => `${key}:${x}`));
 * ```
 * ```text
 * source: -a1--b1--a2--|
 *         groupBy(x => x[0])
 * result: -A---B-------|
 * A:      -a1------a2--|
 * B:      -----b1------|
 * ```
 */
export function groupBy<A, K>(key: (value: A) => K) {
  return <E, R>(source: Source<A, E, R>): Source<Group<K, A, E>, E, R> =>
    (env, sink) => {
      const groups = new Map<K, Hub<A, E>>();
      // 상류는 하류보다 오래 살 수 있다 — 하류 scope에 묶으면 하류가 떠날 때 남은 그룹의 소스까지 해제된다.
      const scope = makeScope();
      let upstream: Talkback = noopTalkback;
      let left = false; // 하류가 Cancel했거나 하류 scope가 닫혔다
      let done = false; // 상류가 끝났거나 이쪽이 끊었다
      let started = false;
      let pulling = false;
      let pullPending = false;

      const listened = () => {
        for (const group of groups.values()) {
          if (group.size > 0) return true;
        }
        return false;
      };

      const stopUpstream = () => {
        done = true;
        groups.clear();
        cancelQuietly(upstream); // 뒤에 보낼 신호가 없다
        scope.close(Exit.interrupt);
      };

      /** 듣는 이가 하나도 없으면 상류를 끊는다 — 하류나 그룹 구독자가 떠난 자리마다 부른다. */
      const leaveIfUnheard = () => {
        if (left && !done && !listened()) stopUpstream();
      };

      const leave = () => {
        if (left) return;
        left = true;
        leaveIfUnheard();
      };

      /** 동기 상류가 값을 되돌리며 재진입해도 바깥 루프 하나가 이어 당긴다. */
      const pull = () => {
        pullPending = true;
        if (pulling) return;
        pulling = true;
        try {
          while (pullPending && !done) {
            pullPending = false;
            try {
              upstream(TalkbackKind.Pull);
            } catch (error) {
              pullPending = true; // 관통 throw로 끊긴 구동 — 다음 하류 Pull이 잇는다
              throw error;
            }
          }
        } finally {
          pulling = false;
        }
      };

      const finish = (exit: Exit<void, E | UnknownError>) => {
        done = true;
        try {
          // 허브의 종료 타입은 E지만 상류 결함(UnknownError)도 같은 신호로 흐른다 — Terminate<E>가 둘을 함께 싣는다.
          for (const group of groups.values()) {
            group.terminate(exit as Exit<void, E>);
          }
          if (!left) sink(terminate<E>(exit));
        } finally {
          groups.clear(); // 그룹을 쥔 쪽은 자기 허브를 쥔다 — 여기 남기면 키와 허브가 구독만큼 산다
          scope.close(exit);
        }
      };

      const deliver = (value: A) => {
        let id: K;
        try {
          id = key(value);
        } catch (error) {
          if (done) {
            reportUnhandledError(error); // key의 부수효과가 구독을 끝낸 뒤 던졌다
            return;
          }
          // 저자 콜백의 throw — 상류를 끊고 그룹과 하류를 Failure로 끝낸다.
          done = true;
          cancelQuietly(upstream);
          finish(Exit.fail(Exit.unknownError(error)));
          return;
        }
        if (done) return; // key의 부수효과가 구독을 끝냈다
        let group = groups.get(id);
        if (group === undefined) {
          if (left) return; // 새 그룹을 받을 하류가 없다
          group = makeHub<A, E>(leaveIfUnheard);
          groups.set(id, group);
          sink(push({ key: id, stream: Stream.make(group.source) }));
        }
        group.push(value);
        // 던진 그룹 구독자는 Cancel 없이 빠진다 — 그것이 마지막이었으면 여기서 끊는다.
        leaveIfUnheard();
      };

      const upstreamSink: Sink<A, E> = signal => {
        if (signal.tag === SinkSignalKind.Start) {
          if (done) {
            cancelQuietly(signal.talkback); // 떠난 뒤 도착한 Start
            return;
          }
          upstream = signal.talkback;
          if (started) pull();
          return;
        }
        if (done) return;
        if (signal.tag === SinkSignalKind.Push) {
          try {
            deliver(signal.value);
          } catch (error) {
            pullPending = true;
            throw error;
          }
          if (!done) pull();
          return;
        }
        finish(signal.exit);
      };

      // 백스톱을 상류보다 먼저 건다 — 닫힌 scope면 곧장 발화해 상류를 열지 않는다.
      env.scope.addFinalizer(leave);
      sink(
        start(kind => {
          if (kind === TalkbackKind.Cancel) {
            leave();
            return;
          }
          if (left || done) return;
          if (!started) {
            started = true; // 첫 Pull이 구동 신호다 — 그 뒤는 스스로 당긴다
            pull();
            return;
          }
          if (pullPending) pull();
        })
      );
      if (!done) source({ ...env, scope }, upstreamSink);
    };
}
