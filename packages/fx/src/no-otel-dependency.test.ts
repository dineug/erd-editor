import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vite-plus/test';

describe('OTel 무의존 가드', () => {
  it('어떤 dependency 필드에도 OTel 패키지가 없다', () => {
    const pkgUrl = new URL('../package.json', import.meta.url); // src/ 기준 한 단계 위 = 패키지 루트
    const pkg = JSON.parse(readFileSync(pkgUrl, 'utf8')) as {
      dependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const all = {
      ...pkg.dependencies,
      ...pkg.peerDependencies,
      ...pkg.devDependencies,
    };
    const otelPrefix = '@opentelemetry/';
    expect(Object.keys(all).filter(k => k.startsWith(otelPrefix))).toEqual([]);
  });
});
