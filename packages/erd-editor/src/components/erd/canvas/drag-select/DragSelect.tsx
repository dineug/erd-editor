/** @jsxHost konva */

import { Stream } from '@dineug/fx';
import { FC, observable, onMounted, Ref } from '@dineug/r-html';

import { useAppContext } from '@/components/appContext';
import { useSceneInteraction } from '@/components/sceneInteractionContext';
import { useSceneSource } from '@/components/sceneSourceContext';
import { useThemeContext } from '@/components/themeContext';
import { dragSelectRectAction } from '@/engine/modules/editor/atom.actions';
import { dragSelectAction$ } from '@/engine/modules/editor/generator.actions';
import { useUnmounted } from '@/hooks/useUnmounted';
import type { Unsubscribe } from '@/internal-types';
import { getSceneTransform, toScenePoint } from '@/konva/scene/viewport';
import { mouseup$ } from '@/utils/globalEventObservable';
import { joinDispose } from '@/utils/subscription';

const STROKE_WIDTH = 1;
const BACKGROUND_OPACITY = 0.3;

/** Three on and three off, which is what the SVG spelled as one dash number. */
const DASH = [3, 3];

export type DragSelectProps = {
  root: Ref<HTMLDivElement>;
};

/**
 * The marquee, drawn in the screen space its own mousemove measures against the
 * erd root. Its home is the overlay layer the canvas leaves untransformed, so
 * these are the numbers the DOM version wrote into left and top.
 */
const DragSelect: FC<DragSelectProps> = (props, ctx) => {
  const app = useAppContext(ctx);
  const themeRef = useThemeContext(ctx);
  const sourceRef = useSceneSource(ctx);
  const interaction = useSceneInteraction(ctx);
  const state = observable({
    active: false,
    width: 0,
    height: 0,
    top: 0,
    left: 0,
  });
  const { addUnsubscribe } = useUnmounted();

  let stopListening: Unsubscribe | null = null;

  /**
   * editor.dragSelect goes to peers verbatim and is drawn on their document
   * scene, so it is the document marquee's field alone: a view neither
   * publishes its own placement there nor clears a rect it never wrote.
   */
  const clearRect = () => {
    if (sourceRef.value !== 'document') return;
    app.value.store.dispatchSync(dragSelectRectAction({ rect: null }));
  };

  const stop = () => {
    stopListening?.();
    stopListening = null;
    state.active = false;
    state.width = 0;
    state.height = 0;
    clearRect();
  };

  const start = (startX: number, startY: number) => {
    const { store } = app.value;
    const $root = props.root.value;
    if (!$root) return;

    stopListening?.();
    state.active = true;
    state.left = startX;
    state.top = startY;
    state.width = 0;
    state.height = 0;

    stopListening = joinDispose(
      mouseup$.subscribe(stop),
      Stream.fromEvent<MouseEvent>($root, 'mousemove').subscribe(event => {
        // A scene turned read mid drag selects nothing more, as an entity drag
        // ends there, so a reader holds no selection but what a jump leaves.
        if (interaction() === 'read') {
          stop();
          return;
        }

        event.preventDefault();
        // The placement the scene this marquee sits in is drawn at, so the
        // rect it selects by is in that scene's own coordinates.
        const source = sourceRef.value;
        const transform = getSceneTransform(store.state, source);
        const rect = $root.getBoundingClientRect();
        const currentX = event.clientX - rect.x;
        const currentY = event.clientY - rect.y;
        const minX = Math.min(startX, currentX);
        const minY = Math.min(startY, currentY);
        const maxX = Math.max(startX, currentX);
        const maxY = Math.max(startY, currentY);

        state.left = minX;
        state.top = minY;
        state.width = maxX - minX;
        state.height = maxY - minY;

        const sceneMin = toScenePoint(transform, { x: minX, y: minY });
        const sceneMax = toScenePoint(transform, { x: maxX, y: maxY });

        const dragRect = {
          ...sceneMin,
          w: sceneMax.x - sceneMin.x,
          h: sceneMax.y - sceneMin.y,
        };

        // The document-only field clearRect explains, published in the same
        // batch as the selection it was measured for.
        if (source === 'document') {
          store.dispatch(
            dragSelectAction$(dragRect, source),
            dragSelectRectAction({ rect: dragRect })
          );
        } else {
          store.dispatch(dragSelectAction$(dragRect, source));
        }
      })
    );
  };

  onMounted(() => {
    const { emitter } = app.value;

    addUnsubscribe(
      emitter.on({
        dragSelectStart: ({ payload: { x, y, source } }) => {
          // The emitter reaches every scene at once, so the gesture names the
          // one it began in and the others sit this drag out.
          if (source !== sourceRef.value) return;
          start(x, y);
        },
      }),
      () => {
        stopListening?.();
        stopListening = null;
        clearRect();
      }
    );
  });

  // Fill and stroke are separate nodes because a konva shape has one opacity
  // for both, and the marquee wants a translucent body under a solid outline.
  return () => {
    if (!state.active) return null;

    return (
      <k-group
        id="drag-select"
        name="drag-select"
        kind="drag-select"
        x={state.left}
        y={state.top}
        listening={false}
      >
        <k-rect
          name="drag-select-background"
          kind="drag-select-background"
          width={state.width}
          height={state.height}
          fill={themeRef.value.dragSelectBackground}
          opacity={BACKGROUND_OPACITY}
        />
        <k-rect
          name="drag-select-border"
          kind="drag-select-border"
          width={state.width}
          height={state.height}
          stroke={themeRef.value.dragSelectBorder}
          strokeWidth={STROKE_WIDTH}
          dash={DASH}
        />
      </k-group>
    );
  };
};

export default DragSelect;
