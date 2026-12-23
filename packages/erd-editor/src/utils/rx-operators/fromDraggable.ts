import { Stream } from '@dineug/fx';

export const fromDraggable = (elements: Element[]) =>
  Stream.merge(
    ...elements.map(el =>
      Stream.fromEvent<DragEvent>(el, 'dragover').throttle(300)
    )
  )
    .debounce(50)
    .takeUntil(
      Stream.merge(
        ...elements.map(el => Stream.fromEvent<DragEvent>(el, 'dragend'))
      )
    );
