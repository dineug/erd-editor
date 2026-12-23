import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import type { PluginOption } from 'vite-plus';

import { BROWSER_TARGET } from '../build-target.ts';
import {
  assertInlineWorkersEncoded,
  base64UrlLength,
  MAX_URL_LENGTH,
  readStringLiteral,
  rewriteInlineWorkers,
} from './vite/inline-worker.ts';
import {
  createLibraryConfig,
  createLibraryTasks,
  createWorkerOptions,
  type RHtmlPluginLoader,
} from './vite/library-config.ts';
import {
  createExternal,
  loadLibraryMetadata,
} from './vite/package-metadata.ts';
import {
  assertNoUrlWorkers,
  rewriteUrlWorkersToBlob,
} from './vite/same-origin-worker.ts';
import {
  assertWorkerUrlsRewritten,
  relativeWorkerUrl,
  rewriteWorkerUrls,
} from './vite/worker-url.ts';

const workspaceDir = join(import.meta.dirname, '..');
const factorySource = join(import.meta.dirname, 'vite/library-config.ts');
const editorDir = join(workspaceDir, 'packages/erd-editor');
const rHtmlDir = join(workspaceDir, 'packages/r-html');
const replicationStoreWorkerDir = join(
  workspaceDir,
  'packages/replication-store-worker'
);

type CacheInput =
  | string
  | { auto: true }
  | { base?: string | null; pattern: string };
type LibraryTask = {
  command: string[];
  dependsOn?: unknown[];
  cache: { input: CacheInput[]; output?: string[] };
};
type LibraryTasks = { build: LibraryTask; test?: LibraryTask };
type Mutation = [label: string, mutate: (tasks: LibraryTasks) => void];

async function pluginNames(plugins: PluginOption[] | undefined) {
  const names: string[] = [];
  for (const plugin of await Promise.all(plugins ?? [])) {
    if (Array.isArray(plugin)) {
      names.push(...(await pluginNames(plugin)));
    } else if (plugin) {
      names.push(plugin.name);
    }
  }
  return names;
}

function recordingLoader() {
  const calls: Array<{ packageDir: string; options: unknown }> = [];
  const load: RHtmlPluginLoader = async packageDir => ({
    rHtml: options => {
      calls.push({ packageDir, options });
      return [{ name: 'test-r-html' }];
    },
  });
  return { calls, load };
}

test('package metadata derives the external policy', () => {
  const { manifest } = loadLibraryMetadata(rHtmlDir);

  const external = createExternal(manifest);
  assert.ok(external);
  assert.equal(external.test('stylis'), true);
  assert.equal(external.test('stylis/lib/serializer'), true);
  assert.equal(external.test('stylish'), false);
});

test('type-gate inputs come from tsconfig and workspace manifests', () => {
  const metadata = loadLibraryMetadata(editorDir);

  assert.deepEqual(metadata.typeGateInput, [
    { auto: true },
    'src/**',
    'vite.config.ts',
    'vite.umd.config.ts',
    'vitest.config.ts',
    'vitest.setup.ts',
    'tsconfig.build.json',
    'package.json',
    'tsconfig.json',
    { pattern: 'tsconfig.app.json', base: 'workspace' },
    { pattern: 'build-target.ts', base: 'workspace' },
    { pattern: 'tools/vite/**', base: 'workspace' },
    {
      pattern: 'packages/erd-editor-schema/dist/**/*.d.ts',
      base: 'workspace',
    },
    { pattern: 'packages/fx/dist/**/*.d.ts', base: 'workspace' },
    { pattern: 'packages/grid/dist/**/*.d.ts', base: 'workspace' },
    { pattern: 'packages/r-html/dist/**/*.d.ts', base: 'workspace' },
    { pattern: 'packages/r-html-konva/dist/**/*.d.ts', base: 'workspace' },
    {
      pattern: 'packages/schema-sql-parser/dist/**/*.d.ts',
      base: 'workspace',
    },
    { pattern: 'packages/uuid/dist/**/*.d.ts', base: 'workspace' },
    {
      pattern: 'packages/vite-plugin-r-html/dist/**/*.d.ts',
      base: 'workspace',
    },
    '!**/*.tsbuildinfo',
  ]);
  assert.equal(metadata.hasTest, true);
  assert.equal(loadLibraryMetadata(replicationStoreWorkerDir).hasTest, false);
});

test('standard library factory preserves build policies', () => {
  const config = createLibraryConfig(rHtmlDir, {
    dts: () => ({ name: 'test-dts' }),
    server: { open: false },
  });
  const tasks = config.run?.tasks as LibraryTasks | undefined;
  const metadata = loadLibraryMetadata(rHtmlDir);

  assert.deepEqual(tasks?.build.command, ['tsc --noEmit', 'vp build']);
  assert.deepEqual(tasks?.test?.command, ['tsc --noEmit', 'vp test run']);
  assert.deepEqual(tasks?.build.dependsOn, tasks?.test?.dependsOn);
  assert.deepEqual(tasks?.build.cache.output, ['dist/**']);
  assert.deepEqual(tasks?.build.cache.input, [
    ...metadata.typeGateInput,
    '!dist/**',
  ]);
  assert.deepEqual(tasks?.test?.cache.input, metadata.typeGateInput);
  assert.deepEqual(config.build?.target, BROWSER_TARGET);
  assert.deepEqual(config.build?.lib, {
    entry: ['./src/index.ts'],
    formats: ['es'],
  });
  assert.equal(config.build?.rolldownOptions?.output, undefined);

  const preserved = createLibraryConfig(rHtmlDir, {
    dts: () => ({ name: 'test-dts' }),
    minify: false,
    preserveModules: true,
  });
  assert.deepEqual(preserved.build?.rolldownOptions?.output, {
    preserveModules: true,
    preserveModulesRoot: join(rHtmlDir, 'src'),
  });
  assert.equal(preserved.build?.minify, false);
  const external = config.build?.rolldownOptions?.external;
  assert.ok(external instanceof RegExp);
  assert.equal(external.test('stylis'), true);
  assert.equal(external.test('stylis/lib/serializer'), true);
  assert.deepEqual(config.server, { open: false });
  assert.equal(config.worker, undefined);
});

test('a jsx library loads the r-html plugin through its own package', async () => {
  const jsx = { konvaImportSource: '@/host' };
  const loader = recordingLoader();
  const config = createLibraryConfig(
    rHtmlDir,
    { dts: () => ({ name: 'test-dts' }), jsx },
    loader.load
  );

  assert.deepEqual((await pluginNames(config.plugins)).sort(), [
    'test-dts',
    'test-r-html',
  ]);
  assert.deepEqual(loader.calls, [
    { packageDir: rHtmlDir, options: { jsx, refresh: false } },
  ]);

  const plain = recordingLoader();
  const withoutJsx = createLibraryConfig(
    rHtmlDir,
    { dts: () => ({ name: 'test-dts' }) },
    plain.load
  );
  assert.deepEqual(await pluginNames(withoutJsx.plugins), ['test-dts']);
  assert.deepEqual(plain.calls, []);
});

test('reading task metadata never loads the jsx plugin', () => {
  const saved = process.env['VP_RESOLVING_CONFIG_METADATA'];
  let loads = 0;
  process.env['VP_RESOLVING_CONFIG_METADATA'] = '1';
  try {
    const config = createLibraryConfig(
      rHtmlDir,
      {
        dts: () => ({ name: 'test-dts' }),
        jsx: { konvaImportSource: '@/host' },
        workers: true,
      },
      async () => {
        loads += 1;
        return { rHtml: () => [] };
      }
    );
    assert.equal(config.plugins, undefined);
    assert.deepEqual(config.worker?.plugins?.(), [undefined]);
    assert.ok(config.run?.tasks?.build);
  } finally {
    if (saved === undefined) {
      delete process.env['VP_RESOLVING_CONFIG_METADATA'];
    } else {
      process.env['VP_RESOLVING_CONFIG_METADATA'] = saved;
    }
  }
  assert.equal(loads, 0);
});

test('a node library keeps its builtins as imports and targets node', () => {
  const config = createLibraryConfig(rHtmlDir, {
    dts: () => ({ name: 'test-dts' }),
    node: true,
  });
  const external = config.build?.rolldownOptions?.external;

  assert.equal(config.build?.target, 'node22');
  assert.ok(external instanceof RegExp);
  for (const specifier of ['node:net', 'net', 'node:fs/promises', 'stylis']) {
    assert.equal(external.test(specifier), true, specifier);
  }
  for (const specifier of ['netx', 'node:netx', 'stylish']) {
    assert.equal(external.test(specifier), false, specifier);
  }

  const browser = createLibraryConfig(rHtmlDir, {
    dts: () => ({ name: 'test-dts' }),
  }).build?.rolldownOptions?.external;
  assert.ok(browser instanceof RegExp);
  assert.equal(browser.test('node:net'), false);
  assert.equal(browser.test('net'), false);
});

test('a library that spawns a worker gets the shared worker build', () => {
  const external = /^stylis(?:\/.+)*$/;
  assert.deepEqual(createWorkerOptions(external), {
    format: 'es',
    rolldownOptions: {
      external,
      output: {
        entryFileNames: 'workers/[name].js',
        chunkFileNames: 'workers/[name]-[hash].js',
      },
    },
  });
  assert.deepEqual(createWorkerOptions(undefined).rolldownOptions, {
    output: {
      entryFileNames: 'workers/[name].js',
      chunkFileNames: 'workers/[name]-[hash].js',
    },
  });

  const config = createLibraryConfig(rHtmlDir, {
    dts: () => ({ name: 'test-dts' }),
    workers: true,
  });
  assert.equal(config.worker?.format, 'es');
  assert.ok(config.worker?.rolldownOptions?.external instanceof RegExp);
});

test('a jsx library compiles its workers through the r-html plugin too', async () => {
  const jsx = { konvaImportSource: '@/host' };
  const call = { packageDir: rHtmlDir, options: { jsx, refresh: false } };
  const loader = recordingLoader();
  const config = createLibraryConfig(
    rHtmlDir,
    { dts: () => ({ name: 'test-dts' }), jsx, workers: true },
    loader.load
  );

  assert.deepEqual(await pluginNames(config.worker?.plugins?.()), [
    'test-r-html',
  ]);
  await pluginNames(config.plugins);
  assert.deepEqual(loader.calls, [call, call]);

  const withoutJsx = createLibraryConfig(rHtmlDir, {
    dts: () => ({ name: 'test-dts' }),
    workers: true,
  });
  assert.equal(withoutJsx.worker?.plugins, undefined);
});

test('the editor appends both script-tag builds after the standard one', () => {
  // Read as text: node's loader refuses the config's extensionless
  // build-target import, and importing it would also set up dts().
  const config = readFileSync(join(editorDir, 'vite.config.ts'), 'utf8');
  const list = /createLibraryTasks\(packageDir, \{\s*build: \[([^\]]*)\]/.exec(
    config
  )?.[1];
  assert.ok(list, 'vite.config.ts passes a build list to createLibraryTasks');

  const build = [...list.matchAll(/(['"])(.*?)\1/g)].map(match => match[2]);
  const tasks = createLibraryTasks(editorDir, { build }) as LibraryTasks;
  assert.deepEqual(tasks.build.command, [
    'tsc --noEmit',
    'vp build',
    'vp build -c vite.umd.config.ts',
    'vp build -c vite.umd.config.ts --mode viewer',
  ]);
});

test('build-only packages do not grow a test task', () => {
  assert.deepEqual(Object.keys(createLibraryTasks(replicationStoreWorkerDir)), [
    'build',
  ]);
});

test('task metadata does not require generated workspace plugins', () => {
  const config = readFileSync(join(editorDir, 'vite.config.ts'), 'utf8');

  assert.doesNotMatch(config, /from ['"]@dineug\/vite-plugin-r-html['"]/);
  assert.doesNotMatch(config, /import\(['"]@dineug\/vite-plugin-r-html['"]\)/);
  assert.match(
    config,
    /const rHtmlPackage: string = ['"]@dineug\/vite-plugin-r-html['"]/
  );
  assert.match(config, /await import\(rHtmlPackage\)/);

  const factory = readFileSync(factorySource, 'utf8');
  assert.doesNotMatch(factory, /from ['"]@dineug\//);
  assert.doesNotMatch(factory, /import\(['"]@dineug\//);
  assert.match(
    factory,
    /createRequire\(join\(packageDir, 'package\.json'\)\)\.resolve\(\s*'@dineug\/vite-plugin-r-html'\s*\)/
  );
});

test('required task contracts reject cache-gate mutations', () => {
  const mutations: Mutation[] = [
    [
      'factory input',
      tasks => {
        tasks.build.cache.input = tasks.build.cache.input.filter(
          entry =>
            typeof entry === 'string' ||
            !('pattern' in entry) ||
            entry.pattern !== 'tools/vite/**'
        );
      },
    ],
    [
      'workspace declaration input',
      tasks => {
        tasks.build.cache.input = tasks.build.cache.input.filter(
          entry =>
            typeof entry === 'string' ||
            !('pattern' in entry) ||
            entry.pattern !== 'packages/erd-editor-schema/dist/**/*.d.ts'
        );
      },
    ],
    [
      'type gate',
      tasks => {
        tasks.build.command = ['vp build'];
      },
    ],
    [
      'dist exclusion',
      tasks => {
        tasks.build.cache.input = tasks.build.cache.input.filter(
          entry => entry !== '!dist/**'
        );
      },
    ],
    [
      'build output',
      tasks => {
        tasks.build.cache.output = [];
      },
    ],
  ];

  for (const [label, mutate] of mutations) {
    const tasks = createLibraryTasks(editorDir);
    assert.ok(tasks.build);
    assert.ok(tasks.test);
    const typedTasks = tasks as LibraryTasks;
    mutate(typedTasks);
    assert.throws(() => assertRequiredTaskContracts(typedTasks), label);
  }
});

function assertRequiredTaskContracts(tasks: LibraryTasks) {
  const metadataInput = loadLibraryMetadata(editorDir).typeGateInput;
  assert.deepEqual(tasks.test?.cache.input, metadataInput);
  assert.deepEqual(tasks.build.cache.input, [...metadataInput, '!dist/**']);
  assert.equal(tasks.build.command[0], 'tsc --noEmit');
  assert.deepEqual(tasks.build.cache.output, ['dist/**']);
}

test('library worker urls become the one spelling every bundler resolves', () => {
  const emitted = `let e = new SharedWorker(new URL(
			/* @vite-ignore */
			"/workers/exportPng.shared-worker.js",
			"" + import.meta.url
		), { type: "module", name: n });`;

  assert.equal(
    rewriteWorkerUrls(emitted, 'index.js'),
    `let e = new SharedWorker(new URL("./workers/exportPng.shared-worker.js", import.meta.url), { type: "module", name: n });`
  );
  assert.equal(
    relativeWorkerUrl('engine/index.js', '/workers/exportPng.shared-worker.js'),
    '../workers/exportPng.shared-worker.js'
  );
  assert.equal(
    relativeWorkerUrl('assets/iframe-abc.js', '/assets/worker-def.js'),
    './worker-def.js'
  );

  const untouched = `new URL("./local.js", import.meta.url)`;
  assert.equal(rewriteWorkerUrls(untouched, 'index.js'), untouched);
});

test('inline shared workers are re-encoded to base64 under the url cap', () => {
  const chunk = `const jsContent = "self.onconnect = () => {};\\n";
export default function WorkerWrapper(options) {
  return new SharedWorker("data:text/javascript;charset=utf-8," + encodeURIComponent(jsContent), { name: options?.name });
}`;

  const rewritten = rewriteInlineWorkers(chunk);
  assert.ok(rewritten);
  assert.match(
    rewritten,
    /new SharedWorker\(\(\(source\) => \{[\s\S]*?\}\)\(jsContent\)/
  );
  // The encoder is an expression at the url, so nothing is declared beside a
  // umd chunk's wrapper, where it would be a global of the page.
  assert.ok(rewritten.endsWith('}'));
  assert.doesNotMatch(rewritten, /function __toDataUrl/);
  const url = Function(
    'jsContent',
    `return ${rewritten.match(/\(\(source\) => \{[\s\S]*?\}\)\(jsContent\)/)![0]}`
  )('é');
  assert.equal(
    url,
    `data:text/javascript;base64,${Buffer.from('é').toString('base64')}`
  );
  assert.equal(
    readStringLiteral(chunk, 'jsContent'),
    'self.onconnect = () => {};\n'
  );

  const twice = `var jsContent = "a";
var jsContent$1 = "b";
new SharedWorker("data:text/javascript;charset=utf-8," + encodeURIComponent(jsContent), o);
new SharedWorker("data:text/javascript;charset=utf-8," + encodeURIComponent(jsContent$1), o);`;
  const both = rewriteInlineWorkers(twice);
  assert.ok(both);
  assert.equal((both.match(/\(\(source\) => \{/g) ?? []).length, 2);
  assert.doesNotMatch(both, /encodeURIComponent/);

  // A worker module reached through require() is initialized lazily, and
  // rolldown then declares the source apart from where it assigns it.
  const lazy = `var jsContent$3;
var init_worker = __esmMin((() => {
\tjsContent$3 = "self.onconnect = () => {};";
}));
new SharedWorker("data:text/javascript;charset=utf-8," + encodeURIComponent(jsContent$3), o);`;
  assert.equal(
    readStringLiteral(lazy, 'jsContent$3'),
    'self.onconnect = () => {};'
  );
  assert.match(rewriteInlineWorkers(lazy) ?? '', /\}\)\(jsContent\$3\)/);
  assert.equal(
    readStringLiteral('if (jsContent == "a") {}', 'jsContent'),
    null
  );
  assert.equal(
    base64UrlLength('abcd'),
    'data:text/javascript;base64,'.length + 8
  );
  assert.equal(rewriteInlineWorkers('new Worker(url)'), null);
  assert.throws(
    () =>
      rewriteInlineWorkers(
        `new SharedWorker("data:text/javascript;charset=utf-8," + encodeURIComponent(missing))`
      ),
    /could not read/
  );
  assert.throws(
    () =>
      rewriteInlineWorkers(
        `const big = "${'x'.repeat(MAX_URL_LENGTH)}";\nnew SharedWorker("data:text/javascript;charset=utf-8," + encodeURIComponent(big))`
      ),
    /over the/
  );
});

test('an IDE webview reads dependency url workers through the runtime module', () => {
  const id = '/repo/packages/erd-editor/dist/index.js';
  const runtime = '/repo/packages/vscode-webview/src/workerSources.ts';
  assert.ok(
    rewriteUrlWorkersToBlob(
      'new Worker(new URL("./workers/replicationStore.worker.js", import.meta.url), { type: "module" })',
      '/repo/packages/replication-store-worker/dist/index.js',
      runtime
    )
  );
  const code = `let e = new SharedWorker(new URL("./workers/exportPng.shared-worker.js", import.meta.url), { type: "module", name: n });
let w = new Worker(new URL("./workers/other.js", import.meta.url), { type: "module" });`;

  const rewritten = rewriteUrlWorkersToBlob(code, id, runtime);
  assert.ok(rewritten);
  assert.match(
    rewritten,
    /^import \{ registerWorkerSource as __registerWorkerSource, workerBlobUrl as __workerBlobUrl \} from "\/repo\/packages\/vscode-webview\/src\/workerSources\.ts";$/m
  );
  assert.match(
    rewritten,
    /^import __workerUrl0 from "\/repo\/packages\/erd-editor\/dist\/workers\/exportPng\.shared-worker\.js\?sharedworker&url";$/m
  );
  assert.match(
    rewritten,
    /^import __workerUrl1 from "\/repo\/packages\/erd-editor\/dist\/workers\/other\.js\?worker&url";$/m
  );
  assert.match(
    rewritten,
    /^const __workerSource0 = __registerWorkerSource\(__workerUrl0\);$/m
  );
  assert.match(
    rewritten,
    /new SharedWorker\(__workerBlobUrl\(__workerSource0\), \{ type: "module", name: n \}\)/
  );
  assert.match(
    rewritten,
    /new Worker\(__workerBlobUrl\(__workerSource1\), \{ type: "module" \}\)/
  );
  assert.doesNotMatch(rewritten, /import\.meta\.url/);

  assert.equal(
    rewriteUrlWorkersToBlob(code, '/repo/packages/app/src/index.ts', runtime),
    null
  );
  assert.equal(rewriteUrlWorkersToBlob('const x = 1;', id, runtime), null);

  assert.match(
    rewriteUrlWorkersToBlob(
      'new Worker(new URL("./workers/bare.js", import.meta.url))',
      id,
      runtime
    ) ?? '',
    /new Worker\(__workerBlobUrl\(__workerSource0\)\)/
  );
  assert.match(
    rewriteUrlWorkersToBlob(
      `new SharedWorker(new URL("./workers/x.js", import.meta.url), {
\t\t\ttype: "module",
\t\t\tname: n
\t\t})`,
      id,
      runtime
    ) ?? '',
    /new SharedWorker\(__workerBlobUrl\(__workerSource0\), \{\n\t\t\ttype: "module",/
  );
});

test('the rewrite plugins fail a build where their shape stopped matching', () => {
  assert.throws(
    () =>
      assertWorkerUrlsRewritten(
        'index.js',
        'new URL(/* @vite-ignore */ "/workers/x.js", "" + import.meta.url)'
      ),
    /survived the rewrite/
  );
  assert.doesNotThrow(() =>
    assertWorkerUrlsRewritten(
      'index.js',
      'new URL("./workers/x.js", import.meta.url)'
    )
  );
  assert.throws(
    () =>
      assertInlineWorkersEncoded(
        'bundle.js',
        'new SharedWorker(`data:text/javascript;charset=utf-8,${encodeURIComponent(x)}`)'
      ),
    /percent-encoded/
  );
  assert.doesNotThrow(() =>
    assertInlineWorkersEncoded('bundle.js', '"data:text/javascript;base64,"')
  );
  assert.throws(
    () =>
      assertNoUrlWorkers(
        'bundle.js',
        'new SharedWorker(new URL("/static/js/w.js", import.meta.url))'
      ),
    /survived into a host/
  );
  assert.doesNotThrow(() => assertNoUrlWorkers('bundle.js', 'new W(o)'));
});
