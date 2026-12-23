import { Exit, Subject } from '@dineug/fx';
import { AnyAction } from '@dineug/r-html';
import { describe, expect, it, vi } from 'vite-plus/test';

import { LockSettingType } from '@/constants/schema';
import { lockIgnoreFilter } from '@/engine/rx-operators/lockIgnoreFilter';

const action = (type: string): AnyAction => ({ type, payload: {} });

const { viewport, language } = LockSettingType;

function run(getLockSettings: () => number) {
  const source$ = Subject.make<Array<AnyAction>>();
  const emitted: Array<Array<AnyAction>> = [];
  source$
    .through(lockIgnoreFilter(getLockSettings))
    .subscribe(actions => emitted.push(actions));
  return { source$, emitted };
}

describe('lockIgnoreFilter', () => {
  it('drops the change of a locked setting and keeps every other action', () => {
    const { source$, emitted } = run(() => viewport);
    const edit = action('table.add');
    const code = action('settings.changeLanguage');

    source$.push([action('settings.scrollTo'), edit, code]);

    expect(emitted).toEqual([[edit, code]]);
  });

  it('lets every change through with nothing locked', () => {
    const { source$, emitted } = run(() => 0);
    const batch = [
      action('settings.scrollTo'),
      action('settings.changeLanguage'),
    ];

    source$.push(batch);

    expect(emitted).toEqual([batch]);
  });

  it('emits nothing for a batch the locks empty', () => {
    const { source$, emitted } = run(() => viewport | language);

    source$.push([
      action('settings.changeZoomLevel'),
      action('settings.changeLanguage'),
    ]);

    expect(emitted).toEqual([]);
  });

  it('reads the name view bit the other way round, dropping its switch while the bit is clear', () => {
    const { unlockNameViewMode } = LockSettingType;
    let locks = 63;
    const { source$, emitted } = run(() => locks);
    const view = action('settings.changeNameViewMode');
    const scroll = action('settings.scrollTo');

    source$.push([view, scroll]);
    locks = 63 | unlockNameViewMode;
    source$.push([view, scroll]);
    locks = unlockNameViewMode;
    source$.push([view, scroll]);

    expect(emitted).toEqual([[view], [view, scroll]]);
  });

  it('reads the locks again for each batch', () => {
    let locks: number = viewport;
    const { source$, emitted } = run(() => locks);
    const scroll = action('settings.scrollTo');

    source$.push([scroll]);
    locks = 0;
    source$.push([scroll]);

    expect(emitted).toEqual([[scroll]]);
  });

  it('forwards an error and the completion from its source', () => {
    const failure = new Error('boom');
    const source$ = Subject.make<Array<AnyAction>>();
    const error = vi.fn();
    const complete = vi.fn();
    source$
      .tap(() => {
        throw failure;
      })
      .through(lockIgnoreFilter(() => 0))
      .subscribe({ terminate: error });
    source$.push([]);

    const done$ = Subject.make<Array<AnyAction>>();
    done$.through(lockIgnoreFilter(() => 0)).subscribe({ terminate: complete });
    done$.terminate(Exit.success);

    expect(error).toHaveBeenCalledExactlyOnceWith(
      Exit.fail(Exit.unknownError(failure))
    );
    expect(complete).toHaveBeenCalledExactlyOnceWith(Exit.success);
  });
});
