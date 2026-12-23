import { Exit, reportUnhandledError, reportUnhandledFailure } from '@dineug/fx';

import type { Unsubscribe } from '@/internal-types';

/**
 * The terminate handler that runs f once a stream completes, never as it fails.
 * A stream with a terminate handler reports no failure of its own, so the error
 * of one goes to the unhandled error hook from here.
 *
 * @example
 * drag$.subscribe({ next: move, terminate: onComplete(commit) });
 */
export function onComplete(f: () => void): (exit: Exit<void, unknown>) => void {
  return exit => {
    if (Exit.isSuccess(exit)) f();
    else if (Exit.isFailure(exit)) reportUnhandledFailure(exit.error);
  };
}

/**
 * One dispose for several, which run in the order given, once, however often
 * it is called. One that throws is reported and the rest still run.
 *
 * @example
 * addUnsubscribe(joinDispose(move$.subscribe(move), moveEnd$.subscribe(end)));
 */
export function joinDispose(...disposes: Unsubscribe[]): Unsubscribe {
  let disposed = false;

  return () => {
    if (disposed) return;
    disposed = true;

    for (const dispose of disposes) {
      try {
        dispose();
      } catch (error) {
        reportUnhandledError(error);
      }
    }
  };
}
