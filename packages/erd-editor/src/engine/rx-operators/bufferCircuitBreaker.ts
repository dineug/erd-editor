import { Exit, Stream } from '@dineug/fx';
import { AnyAction } from '@dineug/r-html';

/**
 * Holds the source's batches while the circuit is open, flushes them when it
 * closes and lets batches straight through until it opens again. The source is
 * subscribed once, so a cold upstream's timers cannot flush ahead of its value.
 */
export const bufferCircuitBreaker = (
  openingNotifier$: Stream<unknown, never, never>,
  closingNotifier$: Stream<unknown, never, never>
) => {
  return (
    self: Stream<Array<AnyAction>, never, never>
  ): Stream<Array<AnyAction>, never, never> =>
    Stream.make((env, sink) => {
      let watchNotifiers = () => {};

      const gate = Stream.operator<Array<AnyAction>, Array<AnyAction>>(ctx => {
        let isConnection = false;
        let pending: Array<Array<AnyAction>> = [];

        const flush = () => {
          const actions = pending.flat();
          pending = [];
          actions.length && ctx.push(actions);
        };

        ctx.subscribe({
          mode: 'eager',
          next: actions => {
            pending.push(actions);
            isConnection && flush();
          },
          terminate: exit => {
            Exit.isSuccess(exit) && flush();
            ctx.terminate(exit);
          },
        });

        watchNotifiers = () => {
          ctx.observe(openingNotifier$, {
            next: () => {
              if (isConnection) return;

              isConnection = true;
              flush();
            },
          });
          ctx.observe(closingNotifier$, {
            next: () => {
              isConnection = false;
            },
          });
        };
      });

      self.pipe(gate).run(env, sink);

      // An observe made in the setup would subscribe ahead of the source, whose
      // first batches have to be pending before a notifier can flush them.
      watchNotifiers();
    });
};
