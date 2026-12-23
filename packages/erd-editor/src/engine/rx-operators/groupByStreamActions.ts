import { reportUnhandledError, type Stream } from '@dineug/fx';
import { AnyAction } from '@dineug/r-html';

import { arrayHas } from '@/utils/arrayHas';
import { bHas } from '@/utils/bit';

const NONE_STREAM_KEY = '@@none-stream';

/**
 * A group's key and the types it takes, and optionally a tag that brings any
 * action carrying it into the group whatever its type.
 */
type Regroup = [string, Array<string> | ReadonlyArray<string>, number?];
type HasRegroup = [string, (action: AnyAction) => boolean];

/** Runs on a stream group's batches; each value it emits closes the buffer. */
export type StreamBufferOperator = (
  self: Stream<Array<AnyAction>, never, never>
) => Stream<Array<AnyAction>, never, never>;

const createToKey =
  (has: (type: string) => boolean, hasRegroups: HasRegroup[]) =>
  (action: AnyAction) => {
    const hasRegroup = hasRegroups.find(([, has]) => has(action));
    return hasRegroup
      ? hasRegroup[0]
      : has(action.type)
        ? action.type
        : NONE_STREAM_KEY;
  };

/**
 * Splits a batch into one per key, in the order the keys first come. A batch
 * that throws is reported and leaves none, as safely drops one whole.
 */
const splitByKey =
  (toKey: (action: AnyAction) => string) =>
  (actions: Array<AnyAction>): Array<Array<AnyAction>> => {
    const groups: Record<string, Array<AnyAction>> = {};
    try {
      for (const action of actions) (groups[toKey(action)] ??= []).push(action);
    } catch (error) {
      reportUnhandledError(error);
      return [];
    }
    return Object.values(groups);
  };

const hasTag = (action: AnyAction, tag?: number) =>
  tag !== undefined &&
  typeof action.tags === 'number' &&
  bHas(action.tags, tag);

export const groupByStreamActions = (
  streamActionTypes: Array<string> | ReadonlyArray<string>,
  regroups: Regroup[] = [],
  bufferClosingNotifierOperator: StreamBufferOperator = self =>
    self.debounce(200)
) => {
  const has = arrayHas(streamActionTypes);
  const hasRegroups: HasRegroup[] = regroups.map(([key, types, tag]) => {
    const hasType = arrayHas(types);
    return [key, action => hasType(action.type) || hasTag(action, tag)];
  });
  const toKey = createToKey(has, hasRegroups);

  return (self: Stream<Array<AnyAction>, never, never>) =>
    self
      .map(splitByKey(toKey))
      .flat()
      .groupBy(actions => toKey(actions[0]))
      .flatMap(({ key, stream }) =>
        key === NONE_STREAM_KEY
          ? stream
          : stream
              .buffer(stream.through(bufferClosingNotifierOperator))
              .map(buff => buff.flat())
      );
};
