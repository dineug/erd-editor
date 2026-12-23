import { Stream } from '@dineug/fx';
import {
  createRef,
  FC,
  observable,
  onMounted,
  onUpdated,
  ref,
} from '@dineug/r-html';

import { useAppContext } from '@/components/appContext';
import {
  getContentCompass,
  scrollToNearestContent,
} from '@/components/erd/content-compass/compassGeometry';
import * as floating from '@/components/erd/floating-toolbar/FloatingToolbar.styles';
import { useNameViewDropdown } from '@/components/erd/view-controls/nameViewDropdown';
import { toolbarCompass } from '@/components/erd/view-controls/ToolbarCompass.template';
import {
  canStepFlowView,
  showAllFlowView,
  stepFlowView,
} from '@/components/flowCenters';
import { useI18n } from '@/components/localeContext';
import ContextMenuContent from '@/components/primitives/context-menu/context-menu-content/ContextMenuContent';
import ContextMenu from '@/components/primitives/context-menu/ContextMenu';
import Icon from '@/components/primitives/icon/Icon';
import {
  ensureFlowPlaced,
  fitFlowView,
} from '@/components/visualization/flowLayout';
import {
  getGraphView,
  updateGraphView,
} from '@/components/visualization/graphViewHandle';
import {
  centerGraphView,
  fitGraphView,
  graphCompass,
} from '@/components/visualization/visualizationView';
import {
  setVisualizationZoom,
  stepVisualizationZoom,
} from '@/components/visualization/zoomVisualization';
import { Open } from '@/constants/open';
import { ZOOM_RESET, ZOOM_STEP } from '@/constants/zoom';
import {
  CenterStep,
  ShowMode,
  ViewKind,
  VisualizationMode,
} from '@/engine/modules/editor/state';
import {
  changeVisualizationModeAction,
  viewChangeShowModeAction,
} from '@/engine/modules/editor/view.actions';
import { useUnmounted } from '@/hooks/useUnmounted';
import type { PlainMessageKey } from '@/i18n/translate';
import { getSceneTransform } from '@/konva/scene/viewport';
import { middlePanPress$ } from '@/utils/globalEventObservable';
import { KeyBindingName, toShortcutTitle } from '@/utils/keyboard-shortcut';
import { toZoomFormat } from '@/utils/validation';

import * as styles from './VisualizationToolbar.styles';

export type VisualizationToolbarProps = {};

const ICON_SIZE = 16;
const CHEVRON_SIZE = 12;
const MENU_ICON_SIZE = 14;

/** Between the top of the trigger and the bottom of the menu it opens. */
const MENU_GAP = 8;

/** The three steps of a card, in the order the menu offers them. */
const SHOW_MODES = [
  { value: ShowMode.nameOnly, titleKey: 'visualization.showMode.nameOnly' },
  { value: ShowMode.keysOnly, titleKey: 'visualization.showMode.keysOnly' },
  { value: ShowMode.allFields, titleKey: 'visualization.showMode.allFields' },
] as const satisfies ReadonlyArray<{
  value: ShowMode;
  titleKey: PlainMessageKey;
}>;

/** What each step is named and which chord its title names. */
const STEP_TOOLS = {
  [CenterStep.previous]: {
    titleKey: 'visualization.previousTable',
    keyBindingName: KeyBindingName.undo,
  },
  [CenterStep.next]: {
    titleKey: 'visualization.nextTable',
    keyBindingName: KeyBindingName.redo,
  },
} as const satisfies Record<
  CenterStep,
  { titleKey: PlainMessageKey; keyBindingName: KeyBindingName }
>;

/** The two arrows in the order the bar draws them, left to right in every language. */
const STEP_ARROWS = ['arrow-left', 'arrow-right'] as const;

/**
 * The steps in the order of those arrows. The bar never mirrors, so a
 * right-to-left reader's pair keeps its arrows and swaps what they do: back
 * points right, as a browser's back and the top toolbar's undo do for them.
 */
const stepsOf = (dir: string): CenterStep[] =>
  dir === 'rtl'
    ? [CenterStep.next, CenterStep.previous]
    : [CenterStep.previous, CenterStep.next];

const showModeOf = (value?: ShowMode) =>
  SHOW_MODES.find(mode => mode.value === value) ?? SHOW_MODES[0];

/**
 * The bar over the bottom of the Visualization tab: which of the two modes is
 * up, the steps through the centers the Flow stood on, the zoom, its placement
 * tools, how much of a card it draws, the way back to the whole document, and which way the content lies and how far once the screen holds none.
 */
const VisualizationToolbar: FC<VisualizationToolbarProps> = (props, ctx) => {
  const app = useAppContext(ctx);
  const i18n = useI18n(ctx);
  const { addUnsubscribe } = useUnmounted();
  const $bar = createRef<HTMLDivElement>();
  const $trigger = createRef<HTMLDivElement>();
  const $menu = createRef<HTMLDivElement>();
  const nameView = useNameViewDropdown(ctx);

  const state = observable({
    showModeOpen: false,
    menuX: 0,
    menuY: 0,
  });

  const isFlow = () =>
    app.value.store.state.editor.visualizationMode === VisualizationMode.flow;

  const handleMode = (value: VisualizationMode) => () => {
    const { store } = app.value;
    state.showModeOpen = false;
    nameView.close();
    store.dispatch(changeVisualizationModeAction({ value }));
  };

  const handleZoom = (step: number) => () => {
    stepVisualizationZoom(app.value, step);
  };

  const handleZoomReset = () => {
    setVisualizationZoom(app.value, ZOOM_RESET);
  };

  const handleFit = () => {
    const { store } = app.value;

    if (isFlow()) {
      fitFlowView(store);
      return;
    }

    const { editor } = store.state;
    updateGraphView(editor.id, ({ nodes }) =>
      fitGraphView(nodes(), editor.viewport)
    );
  };

  const handleTidyUp = () => {
    ensureFlowPlaced(app.value, { force: true });
  };

  /**
   * Anchored to the trigger's own rect and drawn above it, since the bar stands
   * at the bottom edge of the tab and a menu opening downwards from there would
   * hang off the screen.
   */
  const moveMenuToTrigger = () => {
    const trigger = $trigger.value;
    if (!trigger) return;

    const rect = trigger.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.top - MENU_GAP;

    // Written only on a move, or the pass this runs after would schedule the
    // next one and the two would hand the anchor back and forth for ever.
    if (state.menuX !== x) state.menuX = x;
    if (state.menuY !== y) state.menuY = y;
  };

  const handleShowModeTrigger = () => {
    if (state.showModeOpen) {
      state.showModeOpen = false;
      return;
    }

    if (!$trigger.value) return;

    moveMenuToTrigger();
    state.showModeOpen = true;
  };

  const handleShowMode = (value: ShowMode) => () => {
    const { store } = app.value;
    state.showModeOpen = false;
    store.dispatch(viewChangeShowModeAction({ value, kind: ViewKind.flow }));
  };

  /**
   * The press is read off the tree the bar stands in rather than off the
   * window: the element's shadow root is closed, and a window listener is
   * handed the host as the target of everything inside it, composed path included.
   */
  const handlePress = (event: Event) => {
    if (!state.showModeOpen) return;

    const target = event.target as Node | null;
    if (!target) return;
    if ($menu.value?.contains(target) || $trigger.value?.contains(target)) {
      return;
    }

    state.showModeOpen = false;
  };

  // Quick search is the one overlay that stands over this tab, and the chord
  // typed into it belongs to the palette, which is what the tab's own gate
  // says of the same stream.
  const handleShortcut = ({ type }: { type: KeyBindingName }) => {
    if (type !== KeyBindingName.stop) return;
    if (app.value.store.state.editor.openMap[Open.search]) return;
    state.showModeOpen = false;
  };

  const handleShowAll = () => {
    showAllFlowView(app.value);
  };

  const handleStep = (step: CenterStep) => () => {
    stepFlowView(app.value, step);
  };

  const handleCompass = () => {
    const { store } = app.value;

    if (isFlow()) {
      scrollToNearestContent(store, ViewKind.flow);
      return;
    }

    const { editor } = store.state;
    updateGraphView(editor.id, ({ state, nodes }) => {
      const compass = graphCompass(state, nodes(), editor.viewport);

      return compass
        ? centerGraphView(state, compass.target, editor.viewport)
        : null;
    });
  };

  onMounted(() => {
    const root = $bar.value.getRootNode();

    // A middle press on the scene closes the menu as a main press does, though
    // the pan stops it before it bubbles up to the root this listens on.
    addUnsubscribe(
      app.value.shortcut$.subscribe(handleShortcut),
      Stream.fromEvent<MouseEvent>(root, 'mousedown').subscribe(handlePress),
      middlePanPress$(root).subscribe(handlePress)
    );
  });

  // The bar is centred, so a tool joining or leaving it slides the trigger
  // sideways under an open menu. Every such change comes through a pass of
  // this component, which is where the anchor is taken again.
  onUpdated(() => {
    if (!state.showModeOpen) return;
    moveMenuToTrigger();
  });

  return () => {
    const { store, keyBindingMap } = app.value;
    const { t, dir } = i18n.value;
    const { editor } = store.state;
    const title = (labelKey: PlainMessageKey, keyBindingName: KeyBindingName) =>
      toShortcutTitle(keyBindingMap, t(labelKey), keyBindingName);
    const flow = editor.visualizationMode === VisualizationMode.flow;
    const view = editor.views.flow;
    const graph = getGraphView(editor.id);
    const zoomLevel = flow
      ? getSceneTransform(store.state, ViewKind.flow).zoomLevel
      : graph.state.scale;
    const showMode = showModeOf(view?.showMode);
    const showAll = flow && Boolean(view?.centerIds.length);
    const compass = flow
      ? getContentCompass(store.state, ViewKind.flow)
      : graphCompass(graph.state, graph.nodes(), editor.viewport);

    return (
      <>
        <div
          use:ref={ref($bar)}
          class={['visualization-toolbar', floating.root]}
          prop:dir="ltr"
        >
          <div
            class={[floating.menu, { active: !flow }]}
            title={t('visualization.graph')}
            on:click={handleMode(VisualizationMode.graph)}
          >
            <Icon name="atom" size={ICON_SIZE} />
          </div>
          <div
            class={[floating.menu, { active: flow }]}
            title={t('common.placement.flow')}
            on:click={handleMode(VisualizationMode.flow)}
          >
            <Icon name="waypoints" size={ICON_SIZE} />
          </div>
          {flow ? (
            <>
              <div class={floating.divider}></div>
              {stepsOf(dir).map((step, index) => (
                <div
                  class={[
                    floating.menu,
                    { disabled: !canStepFlowView(app.value, step) },
                  ]}
                  title={title(
                    STEP_TOOLS[step].titleKey,
                    STEP_TOOLS[step].keyBindingName
                  )}
                  on:click={handleStep(step)}
                >
                  <Icon name={STEP_ARROWS[index]} size={ICON_SIZE} />
                </div>
              ))}
            </>
          ) : null}
          <div class={floating.divider}></div>
          <div
            class={floating.menu}
            title={title('floatingToolbar.zoomOut', KeyBindingName.zoomOut)}
            on:click={handleZoom(-ZOOM_STEP)}
          >
            <Icon name="minus" size={ICON_SIZE} />
          </div>
          <div
            class={['zoom-level', floating.readout]}
            title={title('floatingToolbar.resetZoom', KeyBindingName.zoomReset)}
            on:click={handleZoomReset}
          >
            {toZoomFormat(zoomLevel)}
          </div>
          <div
            class={floating.menu}
            title={title('floatingToolbar.zoomIn', KeyBindingName.zoomIn)}
            on:click={handleZoom(ZOOM_STEP)}
          >
            <Icon name="plus" size={ICON_SIZE} />
          </div>
          <div class={floating.divider}></div>
          <div
            class={floating.menu}
            title={t('visualization.fit')}
            on:click={handleFit}
          >
            <Icon name="fullscreen" size={ICON_SIZE} />
          </div>
          {flow ? (
            <>
              <div
                class={floating.menu}
                title={t('visualization.tidyUp')}
                on:click={handleTidyUp}
              >
                <Icon name="wand-sparkles" size={ICON_SIZE} />
              </div>
              <div class={floating.divider}></div>
              <div
                use:ref={ref($trigger)}
                class={[styles.showModeTrigger, { active: state.showModeOpen }]}
                title={t('visualization.rowDisplay', {
                  mode: t(showMode.titleKey),
                })}
                on:click={handleShowModeTrigger}
              >
                <div class={styles.showModeLabel}>{t(showMode.titleKey)}</div>
                <Icon name="chevron-down" size={CHEVRON_SIZE} />
              </div>
              {nameView.trigger()}
            </>
          ) : null}
          {showAll ? (
            <>
              <div class={floating.divider}></div>
              <div
                class={floating.menu}
                title={t('visualization.showAll')}
                on:click={handleShowAll}
              >
                <Icon name="funnel-x" size={ICON_SIZE} />
              </div>
            </>
          ) : null}
          {toolbarCompass({
            compass,
            title: t('floatingToolbar.goToContent'),
            onClick: handleCompass,
          })}
        </div>
        {flow ? nameView.menu() : null}
        {flow && state.showModeOpen ? (
          <div
            use:ref={ref($menu)}
            class={['visualization-show-mode-menu', styles.showModeMenu]}
          >
            <ContextMenuContent
              id="visualization-show-mode"
              x={state.menuX}
              y={state.menuY}
              children={
                <>
                  {SHOW_MODES.map(mode => (
                    <ContextMenu.Item
                      onClick={handleShowMode(mode.value)}
                      children={
                        <ContextMenu.Menu
                          icon={
                            showMode.value === mode.value ? (
                              <Icon name="check" size={MENU_ICON_SIZE} />
                            ) : null
                          }
                          name={t(mode.titleKey)}
                        />
                      }
                    />
                  ))}
                </>
              }
            />
          </div>
        ) : null}
      </>
    );
  };
};

export default VisualizationToolbar;
