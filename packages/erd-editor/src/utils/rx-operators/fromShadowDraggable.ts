import { Stream } from '@dineug/fx';

export const fromShadowDraggable = <R>(
  elements: HTMLElement[],
  prepare: (el: HTMLElement) => R
) =>
  Stream.merge(
    ...elements.map(el =>
      Stream.fromEvent<DragEvent>(el, 'dragover')
        .throttle(300)
        .map(() => prepare(el))
    )
  )
    .debounce(50)
    .takeUntil(
      Stream.merge(
        ...elements.map(el => Stream.fromEvent<DragEvent>(el, 'dragend'))
      )
    );
