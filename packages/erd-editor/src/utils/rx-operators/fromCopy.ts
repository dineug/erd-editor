import { Stream } from '@dineug/fx';

import { Emitter } from '@/utils/emitter';

export const fromCopy = (emitter: Emitter) =>
  Stream.fromCallback<ClipboardEvent>(push =>
    emitter.on({
      copy: ({ payload: { event } }) => {
        push(event);
      },
    })
  );
