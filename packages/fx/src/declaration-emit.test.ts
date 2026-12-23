import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vite-plus/test';

const packageDir = fileURLToPath(new URL('..', import.meta.url));
const tsc = join(
  dirname(createRequire(import.meta.url).resolve('typescript/package.json')),
  'bin',
  'tsc'
);

/** 픽스처 하나만 든 프로그램을 선언 방출 검사까지 켜고 돌려 진단 줄과 종료 코드를 낸다. */
function declarationDiagnostics(fixture: string): {
  readonly status: number | null;
  readonly errors: readonly string[];
} {
  const dir = mkdtempSync(join(tmpdir(), 'fx-declaration-'));
  try {
    const config = join(dir, 'tsconfig.json');
    writeFileSync(
      config,
      JSON.stringify({
        extends: join(packageDir, 'tsconfig.json'),
        compilerOptions: {
          noEmit: true,
          declaration: true,
          typeRoots: [join(packageDir, 'node_modules', '@types')],
        },
        include: [],
        files: [join(packageDir, 'declaration-fixtures', `${fixture}.ts`)],
      })
    );
    const run = spawnSync(
      process.execPath,
      [tsc, '-p', config, '--pretty', 'false'],
      { encoding: 'utf8' }
    );
    const out = `${run.stdout}${run.stderr}`;
    return {
      status: run.status,
      errors: out.split('\n').filter(line => line.includes('error TS')),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('선언 방출 — Signal.make의 값을 내보낸 모듈', () => {
  it('fx 자신의 프로그램에서 Signal.make의 값과 그것을 돌려주는 함수를 추론 타입으로 내보내도 선언 방출 진단이 0이다', () => {
    const result = declarationDiagnostics('signal');

    expect(result.errors).toEqual([]);
    expect(result.status).toBe(0);
  });
});
