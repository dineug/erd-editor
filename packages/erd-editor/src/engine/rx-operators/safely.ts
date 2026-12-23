import { reportUnhandledError } from '@dineug/fx';
import { AnyAction } from '@dineug/r-html';

/**
 * A batch transform whose throw is reported and drops that batch alone. A throw
 * in the chain itself ends it for good, and one malformed action from a peer
 * or a host must not stop the store from taking the next.
 */
export const safely =
  <A>(transform: (value: A) => Array<AnyAction>) =>
  (value: A): Array<AnyAction> => {
    try {
      return transform(value);
    } catch (error) {
      reportUnhandledError(error);
      return [];
    }
  };
