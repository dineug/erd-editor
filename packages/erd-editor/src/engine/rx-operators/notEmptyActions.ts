import type { Stream } from '@dineug/fx';
import { AnyAction } from '@dineug/r-html';

export const notEmptyActions = (self: Stream<Array<AnyAction>, never, never>) =>
  self.filter(actions => actions.length > 0);
