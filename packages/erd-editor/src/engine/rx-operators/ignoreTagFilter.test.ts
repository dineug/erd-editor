import { Exit, Subject } from '@dineug/fx';
import { AnyAction } from '@dineug/r-html';
import { describe, expect, it, vi } from 'vite-plus/test';

import { ignoreTagFilter } from '@/engine/rx-operators/ignoreTagFilter';
import { Tag } from '@/engine/tag';

const action = (type: string, tags?: number): AnyAction => ({
  type,
  payload: {},
  ...(tags === undefined ? {} : { tags }),
});

describe('ignoreTagFilter', () => {
  it('keeps actions that carry no tags at all', () => {
    const source$ = Subject.make<Array<AnyAction>>();
    const emitted: Array<Array<AnyAction>> = [];
    source$
      .through(ignoreTagFilter([Tag.shared]))
      .subscribe(actions => emitted.push(actions));

    const untagged = action('a');
    source$.push([untagged]);

    expect(emitted).toEqual([[untagged]]);
  });

  it('drops actions whose tag bit matches one of the ignored tags', () => {
    const source$ = Subject.make<Array<AnyAction>>();
    const emitted: Array<Array<AnyAction>> = [];
    source$
      .through(ignoreTagFilter([Tag.changeOnly, Tag.shared]))
      .subscribe(actions => emitted.push(actions));

    const shared = action('a', Tag.shared);
    const changeOnly = action('b', Tag.changeOnly);
    const following = action('c', Tag.following);
    source$.push([shared, changeOnly, following]);

    expect(emitted).toEqual([[following]]);
  });

  it('drops actions carrying an ignored bit inside a composed tag mask', () => {
    const source$ = Subject.make<Array<AnyAction>>();
    const emitted: Array<Array<AnyAction>> = [];
    source$
      .through(ignoreTagFilter([Tag.shared]))
      .subscribe(actions => emitted.push(actions));

    const composed = action('a', Tag.shared | Tag.following);
    const other = action('b', Tag.following | Tag.changeOnly);
    source$.push([composed, other]);

    expect(emitted).toEqual([[other]]);
  });

  it('does not emit when everything is ignored', () => {
    const source$ = Subject.make<Array<AnyAction>>();
    const emitted: Array<Array<AnyAction>> = [];
    source$
      .through(ignoreTagFilter([Tag.shared]))
      .subscribe(actions => emitted.push(actions));

    source$.push([action('a', Tag.shared)]);

    expect(emitted).toEqual([]);
  });

  it('keeps every action when the ignore list is empty', () => {
    const source$ = Subject.make<Array<AnyAction>>();
    const emitted: Array<Array<AnyAction>> = [];
    source$
      .through(ignoreTagFilter([]))
      .subscribe(actions => emitted.push(actions));

    const shared = action('a', Tag.shared);
    source$.push([shared]);

    expect(emitted).toEqual([[shared]]);
  });

  it('propagates errors and completion', () => {
    const error$ = Subject.make<Array<AnyAction>>();
    const err = new Error('boom');
    const onError = vi.fn();
    error$
      .tap(() => {
        throw err;
      })
      .through(ignoreTagFilter([Tag.shared]))
      .subscribe({ terminate: onError });

    error$.push([]);
    expect(onError).toHaveBeenCalledExactlyOnceWith(
      Exit.fail(Exit.unknownError(err))
    );

    const complete$ = Subject.make<Array<AnyAction>>();
    const onComplete = vi.fn();
    complete$
      .through(ignoreTagFilter([Tag.shared]))
      .subscribe({ terminate: onComplete });
    complete$.terminate(Exit.success);
    expect(onComplete).toHaveBeenCalledExactlyOnceWith(Exit.success);
  });
});
