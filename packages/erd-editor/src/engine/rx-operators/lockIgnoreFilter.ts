import { isSettingLocked } from '@dineug/erd-editor-schema';
import type { Stream } from '@dineug/fx';
import { AnyAction } from '@dineug/r-html';

import { LockSettingActionTypes } from '@/engine/actions';
import { notEmptyActions } from '@/engine/rx-operators/notEmptyActions';
import { safely } from '@/engine/rx-operators/safely';

/**
 * Drops each setting action whose lock is on, read as the batch passes: it
 * moved the screen alone, since the file keeps the value the lock holds.
 */
export const lockIgnoreFilter = (getLockSettings: () => number) => {
  const predicate = (lockSettings: number) => (action: AnyAction) => {
    const lock = Reflect.get(LockSettingActionTypes, action.type);
    return !lock || !isSettingLocked(lockSettings, lock);
  };

  return (self: Stream<Array<AnyAction>, never, never>) =>
    self
      .map(safely(actions => actions.filter(predicate(getLockSettings()))))
      .through(notEmptyActions);
};
