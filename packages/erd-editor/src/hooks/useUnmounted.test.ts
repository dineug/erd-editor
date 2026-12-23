import { Subject } from '@dineug/fx';
import { FC, html } from '@dineug/r-html';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { mountAndFlush, Mounted } from '@/__test-utils__/index';
import { useUnmounted } from '@/hooks/useUnmounted';

type AddUnsubscribe = ReturnType<typeof useUnmounted>['addUnsubscribe'];

type ProbeProps = {
  setup: (addUnsubscribe: AddUnsubscribe) => void;
};

const Probe: FC<ProbeProps> = (props, ctx) => {
  const { addUnsubscribe } = useUnmounted();
  props.setup(addUnsubscribe);

  return () => html`<div class="probe"></div>`;
};

let mounted: Mounted | null = null;

afterEach(() => {
  mounted?.unmount();
  mounted = null;
});

describe('useUnmounted', () => {
  it('does not run registered teardowns while the component is mounted', async () => {
    const unsubscribe = vi.fn();
    mounted = await mountAndFlush(
      html`<${Probe} setup=${(add: AddUnsubscribe) => add(unsubscribe)} />`
    );

    expect(mounted.container.querySelector('.probe')).toBeTruthy();
    expect(unsubscribe).not.toHaveBeenCalled();
  });

  it('calls function teardowns on unmount', async () => {
    const unsubscribe = vi.fn();
    mounted = await mountAndFlush(
      html`<${Probe} setup=${(add: AddUnsubscribe) => add(unsubscribe)} />`
    );

    mounted.unmount();
    mounted = null;

    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('disposes stream subscriptions on unmount', async () => {
    const source$ = Subject.make<number>();
    const teardown = vi.fn();
    const dispose = source$.finalize(teardown).subscribe();

    mounted = await mountAndFlush(
      html`<${Probe} setup=${(add: AddUnsubscribe) => add(dispose)} />`
    );
    expect(source$.observed).toBe(true);

    mounted.unmount();
    mounted = null;

    expect(source$.observed).toBe(false);
    expect(teardown).toHaveBeenCalledTimes(1);
  });

  it('accepts several teardowns in a single call and mixes both kinds', async () => {
    const first = vi.fn();
    const second = vi.fn();
    const source$ = Subject.make<number>();
    const dispose = source$.subscribe();

    mounted = await mountAndFlush(
      html`<${Probe}
        setup=${(add: AddUnsubscribe) => add(first, dispose, second)}
      />`
    );

    mounted.unmount();
    mounted = null;

    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
    expect(source$.observed).toBe(false);
  });

  it('deduplicates the same teardown registered twice', async () => {
    const unsubscribe = vi.fn();

    mounted = await mountAndFlush(
      html`<${Probe}
        setup=${(add: AddUnsubscribe) => {
          add(unsubscribe);
          add(unsubscribe);
          add(unsubscribe);
        }}
      />`
    );

    mounted.unmount();
    mounted = null;

    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('runs the teardowns in registration order', async () => {
    const order: string[] = [];

    mounted = await mountAndFlush(
      html`<${Probe}
        setup=${(add: AddUnsubscribe) => {
          add(() => order.push('first'));
          add(() => order.push('second'));
        }}
      />`
    );

    mounted.unmount();
    mounted = null;

    expect(order).toEqual(['first', 'second']);
  });
});
