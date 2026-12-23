import type { Stream } from '@dineug/fx';
import { AnyAction } from '@dineug/r-html';
import { isNil } from 'es-toolkit';

import { notEmptyActions } from '@/engine/rx-operators/notEmptyActions';
import { safely } from '@/engine/rx-operators/safely';
import { bHas } from '@/utils/bit';

export const ignoreTagFilter = (tags: number[]) => {
  const predicate = (action: AnyAction): boolean => {
    return isNil(action.tags) || !tags.some(tag => bHas(action.tags!, tag));
  };

  return (self: Stream<Array<AnyAction>, never, never>) =>
    self
      .map(safely(actions => actions.filter(predicate)))
      .through(notEmptyActions);
};
