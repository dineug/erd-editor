import type { Stream } from '@dineug/fx';
import { AnyAction } from '@dineug/r-html';

import { notEmptyActions } from '@/engine/rx-operators/notEmptyActions';
import { safely } from '@/engine/rx-operators/safely';
import { arrayHas } from '@/utils/arrayHas';

export const actionsFilter = (
  actionTypes: Array<string> | ReadonlyArray<string>
) => {
  const has = arrayHas(actionTypes);

  return (self: Stream<Array<AnyAction>, never, never>) =>
    self
      .map(safely(actions => actions.filter(action => has(action.type))))
      .through(notEmptyActions);
};
