import type { Stream } from '@dineug/fx';

import { Open } from '@/constants/open';
import { CanvasType } from '@/constants/schema';
import { RootState } from '@/engine/state';

export const erdShortcutPerformCheck =
  ({ editor, settings }: RootState) =>
  <A, E>(self: Stream<A, E, never>): Stream<A, E, never> =>
    self.filter(() => {
      const showAutomaticTablePlacement =
        editor.openMap[Open.automaticTablePlacement];
      const showTableProperties = editor.openMap[Open.tableProperties];
      const showTimeTravel = editor.openMap[Open.timeTravel];
      const showSearch = editor.openMap[Open.search];
      const showDiffViewer = editor.openMap[Open.diffViewer];
      const showExportImage = editor.openMap[Open.exportImage];
      const showMapColumns = editor.openMap[Open.mapColumns];
      const isCanvasType = settings.canvasType === CanvasType.ERD;

      return (
        isCanvasType &&
        !showAutomaticTablePlacement &&
        !showTableProperties &&
        !showSearch &&
        !showDiffViewer &&
        !showExportImage &&
        !showMapColumns &&
        !showTimeTravel
      );
    });
