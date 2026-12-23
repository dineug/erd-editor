import { Stream } from '@dineug/fx';

import type { StreamBufferOperator } from '@/engine/rx-operators/groupByStreamActions';

/**
 * Closes a stream buffer when the notifier fires instead of after a quiet
 * period. A group arms only once it holds a value, so a tick with nothing
 * pending emits nothing and an extra tick is harmless.
 */
export const flushOnNotifier =
  (notifier$: Stream<unknown, never, never>): StreamBufferOperator =>
  self =>
    self.switchMap(actions => notifier$.take(1).map(() => actions));

/**
 * Closes a stream buffer after groupByStreamActions' 200 ms quiet period, or
 * at once when the notifier fires: the editor keeps its timing, and a host
 * can still send what is held before it lets the store go.
 */
export const quietPeriodOrNotifier =
  (
    notifier$: Stream<unknown, never, never>,
    quietMs = 200
  ): StreamBufferOperator =>
  self =>
    self.switchMap(actions =>
      Stream.merge(Stream.sleep(quietMs), notifier$)
        .take(1)
        .map(() => actions)
    );
