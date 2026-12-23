import { Stream } from '@dineug/fx';

import { Emitter } from '@/utils/emitter';

export const fromPaste = (emitter: Emitter) =>
  Stream.fromCallback<ClipboardEvent>(push =>
    emitter.on({
      paste: ({ payload: { event } }) => {
        push(event);
      },
    })
  );
