import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vite-plus/test';

const srcDir = fileURLToPath(new URL('.', import.meta.url));
// effect가 값으로 끌어오는 stream 파일이 effect를 값으로 수입하면 순환이 서고,
// Effect의 static withSpan이 진입 순서에 따라 TDZ를 읽는다.
const FOLDER_ORDER = ['core', 'stream', 'effect', 'layer', 'runtime'] as const;

// 지정자를 잡는 세 꼴이다 — import·export … from(type 한정 제외), from 없는 import, import().
const valueImport =
  /^(?:import|export)\s+(?!type\s)[^;]*?from\s+'([^']+)'|^import\s+'([^']+)'|\bimport\(\s*'([^']+)'/gm;

/** 지정자가 가리키는 src 첫 폴더나 바로 밑 파일 — 별칭과 상대 경로를 같은 이름으로 푼다. 패키지 이름은 undefined. */
const folderOf = (specifier: string, file: string): string | undefined => {
  if (specifier.startsWith('@/')) return specifier.slice(2).split('/')[0];
  if (specifier.startsWith('.')) {
    return relative(srcDir, resolve(dirname(file), specifier)).split(sep)[0];
  }
  return undefined;
};

/** 순서 표의 자리 — 표에 없는 src 안의 것(배럴 index 등)은 모든 폴더보다 뒤이고, 패키지는 순서가 없어 -1이다. */
const rankOf = (folder: string | undefined): number => {
  if (folder === undefined) return -1;
  const rank = FOLDER_ORDER.indexOf(folder as (typeof FOLDER_ORDER)[number]);
  return rank === -1 ? FOLDER_ORDER.length : rank;
};

/** file의 폴더보다 뒤에 오는 폴더나 배럴을 값으로 가리키는 줄 번호. */
const upwardImportsIn = (text: string, file: string): number[] => {
  const own = rankOf(relative(srcDir, file).split(sep)[0]);
  return [...text.matchAll(valueImport)]
    .filter(
      match =>
        rankOf(folderOf(match[1] ?? match[2] ?? match[3] ?? '', file)) > own
    )
    .map(match => text.slice(0, match.index).split('\n').length);
};

const sources = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')
      ? [path]
      : [];
  });

describe('fx 폴더 사이의 수입 방향', () => {
  it('검출기는 위쪽 폴더의 값 수입을 찾고 타입 수입과 core 안 수입은 통과시킨다', () => {
    const sample = [
      "import type { Source } from '@/stream/types';",
      "import {\n  execToExit,\n  type Effect,\n} from '@/effect/effect';",
      "import { Exit } from '@/core/exit';",
      "import { SinkSignalKind } from '@/stream/types';",
      "export { run } from '@/stream/x';",
      "export type { T } from '@/stream/types';",
      "import '@/stream';",
      "const lazy = await import('@/effect');",
      "import { x } from '../stream/x';",
    ].join('\n');
    expect(upwardImportsIn(sample, join(srcDir, 'core', 'probe.ts'))).toEqual([
      2, 7, 8, 10, 11, 12,
    ]);
  });

  it('검출기는 제 폴더보다 뒤에 오는 폴더만 잡는다', () => {
    const sample = [
      "import { Exit } from '@/core/exit';",
      "import { closeGenIterator } from '@/stream/_drive';",
      "import { Layer } from '@/layer/layer';",
      "import type { Runtime } from '@/runtime/runtime';",
    ].join('\n');
    expect(upwardImportsIn(sample, join(srcDir, 'effect', 'probe.ts'))).toEqual(
      [3]
    );
  });

  it('검출기는 어느 폴더에서든 배럴의 값 수입을 찾고 배럴의 타입 수입과 패키지 수입은 통과시킨다', () => {
    const sample = [
      "import { Stream } from '@/index';",
      "import type { Env } from '@/index';",
      "import { Exit } from '../index';",
      "import { of } from 'some-package';",
      "import { scope } from './scope';",
    ].join('\n');
    for (const folder of FOLDER_ORDER) {
      expect(upwardImportsIn(sample, join(srcDir, folder, 'probe.ts'))).toEqual(
        [1, 3]
      );
    }
  });

  it.each(FOLDER_ORDER)(
    '%s는 순서 표에서 뒤에 오는 폴더와 배럴을 값으로 수입하지 않는다',
    folder => {
      const files = sources(join(srcDir, folder));
      expect(files.length).toBeGreaterThan(0);
      const found = files.flatMap(path =>
        upwardImportsIn(readFileSync(path, 'utf8'), path).map(
          line => `${relative(srcDir, path)}:${line}`
        )
      );
      expect(found).toEqual([]);
    }
  );
});
