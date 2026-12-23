import { Exit, Subject } from '@dineug/fx';
import { AnyAction } from '@dineug/r-html';
import { describe, expect, it, vi } from 'vite-plus/test';

import { notEmptyActions } from '@/engine/rx-operators/notEmptyActions';

const action = (type: string): AnyAction => ({ type, payload: {} });

describe('notEmptyActions', () => {
  it('passes arrays that contain at least one action', () => {
    const source$ = Subject.make<Array<AnyAction>>();
    const emitted: Array<Array<AnyAction>> = [];
    source$
      .through(notEmptyActions)
      .subscribe(actions => emitted.push(actions));

    const one = [action('a')];
    const two = [action('a'), action('b')];
    source$.push(one);
    source$.push(two);

    expect(emitted).toEqual([one, two]);
  });

  it('drops empty arrays', () => {
    const source$ = Subject.make<Array<AnyAction>>();
    const emitted: Array<Array<AnyAction>> = [];
    source$
      .through(notEmptyActions)
      .subscribe(actions => emitted.push(actions));

    source$.push([]);
    source$.push([]);

    expect(emitted).toEqual([]);
  });

  it('propagates errors and completion', () => {
    const complete$ = Subject.make<Array<AnyAction>>();
    const onComplete = vi.fn();
    complete$.through(notEmptyActions).subscribe({ terminate: onComplete });
    complete$.terminate(Exit.success);
    expect(onComplete).toHaveBeenCalledExactlyOnceWith(Exit.success);

    const error$ = Subject.make<Array<AnyAction>>();
    const err = new Error('boom');
    const onError = vi.fn();
    error$
      .tap(() => {
        throw err;
      })
      .through(notEmptyActions)
      .subscribe({ terminate: onError });

    error$.push([]);
    expect(onError).toHaveBeenCalledExactlyOnceWith(
      Exit.fail(Exit.unknownError(err))
    );
  });
});
