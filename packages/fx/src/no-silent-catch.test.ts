import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vite-plus/test';

const srcDir = fileURLToPath(new URL('.', import.meta.url));
// 문장 없이 주석만 있는 catch 블록 — 전할 곳 없는 오류를 삼키는 모양이다.
const silentCatch =
  /catch\s*(?:\([^)]*\))?\s*\{(?:\s*(?:\/\/[^\n]*|\/\*[\s\S]*?\*\/))*\s*\}/g;

const sources = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return entry.name.endsWith('.ts') &&
      !entry.name.endsWith('.test.ts') &&
      entry.name !== 'test-utils.ts'
      ? [path]
      : [];
  });

const silentCatchesIn = (text: string): number[] =>
  [...text.matchAll(silentCatch)].map(
    match => text.slice(0, match.index).split('\n').length
  );

describe('fx 소스 catch 규율', () => {
  it('검출기는 주석만 있는 catch를 찾고 문장이 있는 catch는 통과시킨다', () => {
    const sample = [
      'try { a(); } catch {}',
      'try { a(); } catch (error) {\n  // 삼킨다\n}',
      'try { a(); } catch { /* 무시 */ }',
      'try { a(); } catch (error) { reportUnhandledError(error); }',
      'try { a(); } catch {\n  // 정지 뒤 신호는 버린다\n  break;\n}',
      'try { a(); } catch (error) {\n  if (stopped) return;\n  fail(error);\n}',
    ].join('\n');
    expect(silentCatchesIn(sample)).toEqual([1, 2, 5]);
  });

  it('문장 없이 끝나는 catch가 없다 — 전할 곳 없는 오류는 훅으로 보고한다', () => {
    const sourceFiles = sources(srcDir);
    expect(sourceFiles.length).toBeGreaterThan(0);
    const found = sourceFiles.flatMap(path =>
      silentCatchesIn(readFileSync(path, 'utf8')).map(
        line => `${relative(srcDir, path)}:${line}`
      )
    );
    expect(found).toEqual([]);
  });
});
