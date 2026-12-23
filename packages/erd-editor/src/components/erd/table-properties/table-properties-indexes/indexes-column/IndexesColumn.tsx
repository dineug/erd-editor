import { query } from '@dineug/erd-editor-schema';
import { createRef, FC, onUpdated, ref, repeat } from '@dineug/r-html';

import { useAppContext } from '@/components/appContext';
import { useI18n } from '@/components/localeContext';
import Icon from '@/components/primitives/icon/Icon';
import ColumnOption from '@/components/table-view/column/column-option/ColumnOption';
import { OrderType } from '@/constants/schema';
import {
  nameLabelText,
  toNameLabel,
} from '@/engine/modules/editor/utils/nameView';
import {
  changeIndexColumnOrderTypeAction$,
  moveIndexColumnAction$,
} from '@/engine/modules/index-column/generator.actions';
import { attachChangeOnlyTag$ } from '@/engine/tag';
import { Index, IndexColumn } from '@/internal-types';
import { onPrevent } from '@/utils/domEvent';
import { FlipAnimation } from '@/utils/flipAnimation';
import { fromShadowDraggable } from '@/utils/rx-operators/fromShadowDraggable';
import { toOrderName } from '@/utils/schema-sql/utils';
import { onComplete } from '@/utils/subscription';

import * as styles from './IndexesColumn.styles';

export type IndexesColumnProps = {
  index: Index;
  /**
   * The alternate key the index is, 1 for AK1, whose marks each row then
   * carries as the diagram draws them; 0 or left out while it is none.
   */
  alternateKey?: number;
  /** The editor's readonly mode: the rows neither drag nor flip their sort order. */
  readonly?: boolean;
};

const IndexesColumn: FC<IndexesColumnProps> = (props, ctx) => {
  const app = useAppContext(ctx);
  const i18n = useI18n(ctx);
  const root = createRef<HTMLDivElement>();
  // The held row is left out: it snaps to its slot on each move, and only the
  // row it pushes aside slides, so the list never paints out of order.
  const flipAnimation = new FlipAnimation(
    root,
    `.${styles.row}:not(.dragging)`,
    'index-column-order-move'
  );

  const toOrderTitle = (orderType: number) => {
    const { t } = i18n.value;

    switch (orderType) {
      case OrderType.ASC:
        return t('tableProperties.ascending');
      case OrderType.DESC:
        return t('tableProperties.descending');
      default:
        return '';
    }
  };

  const handleMove = (id: string, targetId: string) => {
    const { store } = app.value;

    if (id !== targetId) {
      flipAnimation.snapshot();
      store.dispatch(
        attachChangeOnlyTag$(moveIndexColumnAction$(id, targetId))
      );
    }
  };

  const handleDragstart = (event: DragEvent) => {
    const $root = root.value;
    const $target = event.target as HTMLElement | null;
    if (!$root || !$target) return;

    const id = $target.dataset?.id;
    if (!id) return;

    const elements = Array.from<HTMLElement>(
      $root.querySelectorAll(`.${styles.row}`)
    );
    elements.forEach(el => el.classList.add('none-hover'));
    $target.classList.add('dragging');

    fromShadowDraggable(elements, el => el.dataset.id as string).subscribe({
      next: targetId => {
        handleMove(id, targetId);
      },
      terminate: onComplete(() => {
        $target.classList.remove('dragging');
        elements.forEach(el => el.classList.remove('none-hover'));
      }),
    });
  };

  const handleChangeOrderType = (indexColumn: IndexColumn) => {
    if (props.readonly) return;

    const { store } = app.value;
    store.dispatch(
      attachChangeOnlyTag$(changeIndexColumnOrderTypeAction$(indexColumn.id))
    );
  };

  onUpdated(() => flipAnimation.play());

  return () => {
    const { store } = app.value;
    const { collections, settings } = store.state;
    const { alternateKey = 0, readonly } = props;

    const table = query(collections)
      .collection('tableEntities')
      .selectById(props.index.tableId);
    const tableColumnIds = new Set(table?.columnIds ?? []);
    const indexColumnEntities = query(collections)
      .collection('indexColumnEntities')
      .selectByIds(props.index.indexColumnIds);
    // Numbered as getAlternateKeyMarks numbers them: by key order, a column
    // the table no longer has left out, so each row reads as the canvas does.
    const keyedIds = indexColumnEntities
      .filter(indexColumn => tableColumnIds.has(indexColumn.columnId))
      .map(indexColumn => indexColumn.id);
    const indexColumns = indexColumnEntities.map(indexColumn => {
      const position = keyedIds.indexOf(indexColumn.id) + 1;

      return {
        ...indexColumn,
        column: query(collections)
          .collection('tableColumnEntities')
          .selectById(indexColumn.columnId),
        mark: alternateKey && position ? `AK${alternateKey}.${position}` : '',
      };
    });

    return (
      <div
        class={['scrollbar', styles.root]}
        use:ref={ref(root)}
        on:dragenter={onPrevent}
        on:dragover={onPrevent}
      >
        {repeat(
          indexColumns,
          indexColumn => indexColumn.id,
          indexColumn => (
            <div
              class={styles.row}
              bool:data-readonly={readonly}
              draggable={readonly ? 'false' : 'true'}
              data-id={indexColumn.id}
              on:dragstart={readonly ? null : handleDragstart}
            >
              {readonly ? (
                <div class={['column-col', styles.gripSlot]}></div>
              ) : (
                <Icon
                  class={['column-col', styles.grip]}
                  name="grip-vertical"
                  size={14}
                />
              )}
              <div
                class="column-col"
                on:click={() => handleChangeOrderType(indexColumn)}
              >
                <ColumnOption
                  class={readonly ? null : styles.orderType}
                  checked={true}
                  width={40}
                  text={toOrderName(indexColumn.orderType)}
                  title={toOrderTitle(indexColumn.orderType)}
                />
              </div>
              <div class="column-col">
                {indexColumn.column
                  ? nameLabelText(toNameLabel(settings, indexColumn.column))
                  : ''}
              </div>
              {indexColumn.mark ? (
                <span class={styles.mark}>{indexColumn.mark}</span>
              ) : null}
            </div>
          )
        )}
      </div>
    );
  };
};

export default IndexesColumn;
