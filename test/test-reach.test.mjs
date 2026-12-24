import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { isTestFile, planEntries, planRun, relatedTests } from '../lib/test-changed.mjs';
import { pathsOf, reachOf, stringsOf } from '../lib/test-reach.mjs';

// v0.13.2, H6-12 of the hunt of 2026-12-24: which files lead to a changed file. Every case is asked of planRun, as a merge asks.
const T = "import { test } from 'node:test'; ";
const plan = (files, changed, { script = 'node --test', ...extra } = {}) => planRun({
  changed: [changed].flat(), testFiles: Object.keys(files).filter(isTestFile), sourceFiles: Object.keys(files).filter((f) => /\.([cm]?[jt]sx?|vue|html)$/.test(f)), allFiles: Object.keys(files),
  packages: [{ dir: '', testScript: script, hooks: [], main: '', name: 'my-pkg' }], readFile: (f) => files[f] ?? '', marker: { fullSha: 'X', targetedSince: 0 }, head: 'H', forceFull: false, fullCommand: 'npm test', ...extra,
});
const filesOf = (r) => (r.mode === 'targeted' ? r.groups.flatMap((g) => g.args.slice(g.args.indexOf('--test') + 1)) : `${r.mode}: ${r.reason}`);
const chosen = (files, changed, extra) => filesOf(plan(files, changed, extra));
// the same under vitest: the files stand in the command line of npx
const vitestOf = (files, changed) => {
  const r = plan(files, changed, { script: 'vitest run' });
  return r.mode === 'targeted' ? r.groups.flatMap((g) => [...g.args[1].matchAll(/'([^']+)'/g)].map((m) => m[1])) : `${r.mode}: ${r.reason}`;
};

test('a bare word is no link: a property, a title, a route, an installed package or a path in a comment ties nothing', () => {
  const files = {
    'src/a.js': 'export const a = 1;',
    'src/state.js': "import { a } from './a.js'; export const s = a;",
    'src/menu.js': "export const pick = (o) => o['state']; // as src/state.js does, see './state.js'",
    'src/nav.js': "export const go = () => fetch('/state'); /* in './state.js' */",
    'src/hash.js': "import { createHash } from 'crypto'; export const h = createHash;",
    'src/crypto.js': "import './a.js';",
    'test/state.test.js': `${T}import '../src/state.js'`, 'test/menu.test.js': `${T}import '../src/menu.js'`,
    'test/nav.test.js': `${T}import '../src/nav.js'`, 'test/hash.test.js': `${T}import '../src/hash.js'`,
    'test/title.test.js': `${T}test('keeps the state', () => {})`,
  };
  assert.deepEqual(chosen(files, 'src/a.js'), ['test/state.test.js'], 'all five until v0.13.2');
});

test('a title or a word never covers a changed file: the run is full, for the test that loads it by a name nobody can read', () => {
  const files = {
    'src/config.js': 'export const x = 1;', 'src/boot.js': "const dir = './'; const m = await import(dir + 'conf' + 'ig.js');",
    'test/boot.test.js': `${T}import '../src/boot.js'`, 'test/math.test.js': `${T}test('reads no config', () => {})`,
  };
  assert.equal(chosen(files, 'src/config.js'), 'full: no related test for src/config.js', 'test/math.test.js alone until v0.13.2, green');
});

test('H6-9: an import with a query or a hash names its file', () => {
  const files = {
    'src/config.js': '', 'test/plain.test.js': `${T}import '../src/config.js'`, 'test/quoted.test.js': `${T}await import('../src/config.js?fresh=1')`,
    'test/template.test.js': `${T}await import(\`../src/config.js?t=\${Date.now()}\`)`, 'test/raw.test.js': `${T}import text from '../src/config.js?raw'`, 'test/other.test.js': T,
  };
  const want = ['test/plain.test.js', 'test/quoted.test.js', 'test/raw.test.js', 'test/template.test.js'];
  assert.deepEqual(chosen(files, 'src/config.js'), want);
  assert.deepEqual(relatedTests(['src/config.js'], Object.keys(files), (f) => files[f]), ['src/config.js', ...want]);
});

test('a path put together from the file\'s own directory names one file, also through constants; from an unknown start, every file it ends in', () => {
  const files = {
    'src/state.js': '', 'lib/state.js': '',
    'test/const.test.js': `${T}const ROOT = path.join(__dirname, '..');\nconst SRC = path.join(ROOT, 'src');\nrequire(path.join(SRC, 'state.js'));`,
    'test/url.test.js': `${T}const SRC = fileURLToPath(new URL('../src/', import.meta.url));\nspawn(process.execPath, [path.join(SRC, 'state.js')]);`,
    'test/here.test.js': `${T}const HERE = path.dirname(fileURLToPath(import.meta.url));\nawait import(path.join(HERE, '..', 'lib', 'state.js'));`,
    'test/unknown.test.js': `${T}spawn('node', [path.join(process.env.APP, 'state.js')]);`,
    'test/command.test.js': `${T}execSync('node src/state.js --once');`,
  };
  assert.deepEqual(chosen(files, 'src/state.js'), ['test/command.test.js', 'test/const.test.js', 'test/unknown.test.js', 'test/url.test.js']);
  assert.deepEqual(chosen(files, 'lib/state.js'), ['test/here.test.js', 'test/unknown.test.js']);
});

test('a path with a part only the run knows leads to every file that fits it', () => {
  const files = {
    'src/programs/one.js': "import '../util.js'", 'src/programs/two.js': '', 'src/one-tap.js': '', 'src/one-dm.js': '', 'src/util.js': '', 'src/views/home.js': "import '../util.js'",
    'src/runner.js': 'export const run = (name) => import(`./programs/${name}.js`);',
    'src/taps.js': 'const p = `./${platform}-tap`; export const tap = () => require(p);',
    'src/views.js': "export const views = import.meta.glob('./views/*.js');",
    'test/runner.test.js': `${T}import '../src/runner.js'`, 'test/taps.test.js': `${T}import '../src/taps.js'`, 'test/views.test.js': `${T}import '../src/views.js'`,
    // data is read by a name: only a file whose name the test holds
    'src/data/a.json': '', 'src/data/b.json': '', 'test/data.test.js': `${T}const read = (n) => fs.readFileSync(path.join(__dirname, '..', 'src', 'data', n + '.json')); read('a');`,
  };
  assert.deepEqual(chosen(files, 'src/programs/two.js'), ['test/runner.test.js']);
  assert.deepEqual(chosen(files, 'src/one-tap.js'), ['test/taps.test.js']);
  assert.match(chosen(files, 'src/one-dm.js'), /^full: no related test/);
  assert.deepEqual(chosen(files, 'src/util.js'), ['test/runner.test.js', 'test/views.test.js'], 'through a file loaded by its name');
  assert.deepEqual(chosen(files, 'src/data/a.json'), ['test/data.test.js']);
  assert.match(chosen(files, 'src/data/b.json'), /^full: no related test/);
});

test('a helper that reads by a name leads to the files whose names its users hold', () => {
  const files = {
    'test/fixtures/rules.json': '', 'test/fixtures/users.json': '', 'test/helpers/fixture.js': "export const fixture = (name) => JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '..', 'fixtures', `${name}.json`)));",
    'test/helpers/index.js': "export * from './fixture.js'", 'test/a.test.js': `${T}import { fixture } from './helpers/index.js'; fixture('rules');`, 'test/b.test.js': `${T}import { fixture } from './helpers/index.js'; fixture('users');`,
    'test/c.test.js': `${T}fs.readFileSync('test/fixtures/rules.json')`, 'test/d.test.js': `${T}const read = (n) => fs.readFileSync(path.join(root, 'fixtures', n)); read('rules.json');`,
  };
  assert.deepEqual(chosen(files, 'test/fixtures/rules.json'), ['test/a.test.js', 'test/c.test.js', 'test/d.test.js']);
  assert.deepEqual(chosen(files, 'test/fixtures/users.json'), ['test/b.test.js']);
});

// The read before the release: with another test on the fixture the ones that read it so were passed by; v0.13.1 took the held word
test('a fixture read by a name put together leads to the tests that hold the name, wherever its folder is written', () => {
  const files = { 'test/fixtures/rules.json': '', 'test/fixtures/users.json': '', 'test/fixtures/cases/rules.input.json': '', 'src/rules.js': '', 'test/helpers/paths.js': "export const FIXTURES = new URL('../fixtures/', import.meta.url).pathname;", 'test/direct.test.js': `${T}import '../src/rules.js'; read('test/fixtures/rules.json'); read('test/fixtures/users.json'); read('test/fixtures/cases/rules.input.json');` };
  const uses = "\nfor (const n of ['rules', 'more']) test(n, () => read(n));";
  for (const say of [
    'const FIX = new URL(\'./fixtures/\', import.meta.url);\nconst read = (n) => readFileSync(new URL(`${n}.json`, FIX));', "const FIX = new URL('./fixtures/', import.meta.url);\nconst read = (n) => readFileSync(new URL(n + '.json', FIX));",
    "const DIR = path.join(__dirname, 'fixtures');\nconst read = (n) => readFileSync(DIR + '/' + n + '.json');", 'const DIR = path.join(__dirname, \'fixtures/\');\nconst read = (n) => readFileSync(`${DIR}${n}.json`);',
    'import { FIXTURES } from \'./helpers/paths.js\';\nconst read = (n) => readFileSync(path.join(FIXTURES, `${n}.json`));', "const DIR = 'test/fixtures';\nconst read = (n) => readFileSync(path.join(DIR, n + '.json'));",
    "const DIR = path.join(\n  path.dirname(fileURLToPath(import.meta.url)),\n  'fixtures',\n);\nconst read = (n) => readFileSync(path.join(DIR, n + '.json'));", "const DIR: string = path.join(__dirname, 'fixtures');\nconst read = (n) => readFileSync(path.join(DIR, n + '.json'));",
  ]) {
    const all = { ...files, 'test/x.test.js': T + say + uses };
    assert.deepEqual(chosen(all, 'test/fixtures/rules.json'), ['test/direct.test.js', 'test/x.test.js'], say);
    assert.deepEqual(chosen(all, 'test/fixtures/users.json'), ['test/direct.test.js'], `${say}: a name it does not hold`);
    assert.deepEqual(chosen(all, 'src/rules.js'), ['test/direct.test.js'], `${say}: another kind of file`);
  }
  const source = { 'src/state.js': '', 'test/state.test.js': `${T}import '../src/state.js'`, 'src/plan.js': 'export const at = (dir, name) => `${dir}${name}.js`;', 'test/plan.test.js': `${T}import { at } from '../src/plan.js'; at('/x/', 'state');` };
  assert.deepEqual(chosen(source, 'src/state.js'), ['test/state.test.js'], 'a source that puts a name of code together');
  // from the folder the tests run in
  assert.deepEqual(chosen({ ...files, 'test/x.test.js': `${T}const read = (n) => readFileSync(\`./test/fixtures/\${n}.json\`);${uses}` }, 'test/fixtures/rules.json'), ['test/direct.test.js', 'test/x.test.js']);
  // the held name is the part that is put in; such a guess never stands for a test of the file's own
  const part = { ...files, 'test/x.test.js': `${T}const read = (n) => readFileSync(new URL(\`\${n}.input.json\`, base())); read('rules');` };
  assert.deepEqual(chosen(part, 'test/fixtures/cases/rules.input.json'), ['test/direct.test.js', 'test/x.test.js']);
  assert.equal(chosen({ 'data/rules.json': '', 'test/x.test.js': `${T}const read = (n) => load(\`\${base}\${n}.json\`); read('rules');` }, 'data/rules.json'), 'full: no related test for data/rules.json');
});

test('a file that loads by a name nobody can read, and names the directory, leads to the files it holds the names of', () => {
  const files = {
    'src/handlers/state.js': "import '../util.js'", 'src/handlers/users.js': '', 'src/util.js': '', 'src/load.js': 'export const load = (dir, name) => require(path.join(dir, name));',
    'src/registry.js': "import { load } from './load.js';\nconst DIR = path.join(import.meta.dirname, 'handlers');\nfor (const n of ['state', 'users']) load(DIR, n);",
    'test/registry.test.js': `${T}import '../src/registry.js'`, 'test/users.test.js': `${T}import '../src/handlers/users.js'`,
  };
  assert.deepEqual(chosen(files, 'src/handlers/users.js'), ['test/registry.test.js', 'test/users.test.js']);
  assert.deepEqual(chosen(files, 'src/util.js'), ['test/registry.test.js'], 'also what a handler imports');
});

test('a test that lists a directory runs for every file under it, and never covers one', () => {
  const files = {
    'src/a.js': '', 'src/deep/b.js': '', 'lib/c.js': '', 'test/a.test.js': `${T}import '../src/a.js'`, 'test/c.test.js': `${T}import '../lib/c.js'`,
    'test/list.test.js': `${T}const SRC = path.join(__dirname, '..', 'src');\nfor (const f of fs.readdirSync(SRC, { recursive: true })) check(f);`,
    'test/helpers/walk.js': 'export const walk = (dir) => fs.readdirSync(dir).flatMap((f) => f);',
    'test/walk.test.js': `${T}import { walk } from './helpers/walk.js'; walk('src');`,
    'test/git.test.js': `${T}execFileSync('git', ['ls-files', '-z', '--', 'src']);`,
    'test/tree.test.js': `${T}execFileSync('git', ['ls-files', '-z'], { cwd: ROOT });`,
    'test/word.test.js': `${T}fs.readdirSync(tmp); assert.equal(process.env.KIND === 'src', false);`,
  };
  assert.deepEqual(chosen(files, 'src/a.js'), ['test/a.test.js', 'test/git.test.js', 'test/list.test.js', 'test/tree.test.js', 'test/walk.test.js'], 'test/a.test.js alone until v0.13.2');
  assert.deepEqual(chosen(files, 'lib/c.js'), ['test/c.test.js', 'test/tree.test.js']);
  assert.equal(chosen(files, 'src/deep/b.js'), 'full: no related test for src/deep/b.js', 'nothing leads to it by a path: an alias may');
});

test('a page leads to its scripts, a snapshot to its test, a build\'s output and an alias to a source of that name', () => {
  const files = {
    'web/index.html': '<script src="js/app.js"></script>', 'web/js/app.js': '', 'test/app.test.js': `${T}import '../web/js/app.js'`, 'test/page.test.js': `${T}run(fs.readFileSync(new URL('../web/index.html', import.meta.url)))`,
    'src/__snapshots__/view.test.ts.snap': '', 'src/view.test.ts': T, 'src/cli.ts': '', 'test/cli.test.js': `${T}spawn('node', ['dist/cli.js'])`,
    'src/lib/date.ts': '', 'server/date.ts': '', 'src/date.test.ts': `${T}import { d } from '@/lib/date'`, 'src/alias.test.ts': `${T}import { d } from '@lib/date'`,
  };
  assert.deepEqual(chosen(files, 'web/js/app.js'), ['test/app.test.js', 'test/page.test.js']);
  assert.deepEqual(chosen(files, 'src/__snapshots__/view.test.ts.snap'), ['src/view.test.ts']);
  assert.deepEqual(chosen(files, 'src/cli.ts'), ['test/cli.test.js']);
  assert.deepEqual(chosen(files, 'src/lib/date.ts'), ['src/alias.test.ts', 'src/date.test.ts']);
  assert.deepEqual(chosen(files, 'server/date.ts'), ['src/alias.test.ts'], "'@lib' may stand for any directory, '@/lib' for one only");
});

// GitHub #61 (a TypeScript project of 153 vitest files: 149 of them for 11 of 17 merges): file names that are everyday words,
// which every file also says in its strings
test('#61: everyday words as file names (page, live, main, account, server, table) tie nothing', () => {
  const words = ['page', 'live', 'main', 'account', 'server', 'table'];
  const said = words.map((w) => `'${w}'`).join(', ');
  const files = Object.fromEntries(words.flatMap((w) => [
    [`src/${w}/${w}.ts`, `export const id = '${w}'; export const all = [${said}]; export const attrs = { 'data-testid': 'main', role: "table" };`],
    [`src/${w}/${w}.test.ts`, `import { id } from './${w}'; test('the live page of an account: server table', () => { fetch('/account'); pick(${said}); });`],
  ]));
  for (const w of words) assert.deepEqual(vitestOf(files, `src/${w}/${w}.ts`), [`src/${w}/${w}.test.ts`]);
});

test('#61: a chain of files of any length leads to a test: a barrel, a type, a dynamic import, a component, a circle', () => {
  const files = {
    'src/a.ts': '', 'src/t.ts': '', 'src/b.ts': "export { a } from './a';", 'src/index.ts': "export * from './b'; import type { X } from './t';", 'src/lazy.ts': "const all = await import('./index');",
    'src/view.vue': "<script setup>import { l } from './lazy'</script>", 'src/view.test.ts': "import V from './view.vue';", 'src/one.ts': "import './two'", 'src/two.ts': "import './one'; import './a.js';", 'src/one.test.ts': "import './one';", 'src/other.test.ts': "test('a', () => {})",
  };
  assert.deepEqual(vitestOf(files, 'src/a.ts'), ['src/one.test.ts', 'src/view.test.ts']);
  assert.deepEqual(vitestOf(files, 'src/t.ts'), ['src/view.test.ts']);
});

// #61: until then a named alias tied every file of the bare name together ('@shared/types' every types.ts), and one that stands
// for a file or a folder of another name led nowhere: with another test on the file, its own were passed by without a word
test('#61: an alias of the project\'s config leads to the file it stands for, and to no other', () => {
  const app = (spec, more) => ({
    'src/shared/types.ts': '', 'src/orders/types.ts': '', 'src/shared/types.test.ts': "import './types';", 'src/orders/orders.ts': "import './types';", 'src/orders/orders.test.ts': "import './orders';",
    'src/cart.ts': `import { T } from '${spec}';`, 'src/cart.test.ts': "import './cart';", ...more,
  });
  const ts = (paths, more = {}) => ({ 'tsconfig.json': `{ // the editor's\n  "compilerOptions": { "paths": ${JSON.stringify(paths)}, },\n}`, ...more });
  const vite = (alias) => ({ 'vitest.config.ts': `import path from 'node:path';\nimport { fileURLToPath } from 'node:url';\nconst SRC = path.resolve(__dirname, 'src');\nexport default defineConfig({ test: { environment: 'node' }, resolve: { alias: ${alias} } });` });
  const jest = (map) => ({ 'jest.config.js': `module.exports = { moduleNameMapper: ${map} };` });
  const cases = [
    ['@shared/types', ts({ '@shared/*': ['./src/shared/*'] })],
    ['$common/types.js', ts({ '$common/*': ['./src/shared/*'] })],
    ['@contract', ts({ '@contract': ['./src/shared/types.ts'] })],
    ['shared/types', { 'tsconfig.json': '{ "compilerOptions": { "baseUrl": "src" } }' }],
    ['kind/types', { 'tsconfig.base.json': '{ "compilerOptions": { "baseUrl": "./src", "paths": { "*": ["./*"], "kind/*": ["gone/*", "shared/*"] } } }' }],
    ['#types', { 'package.json': '{ "imports": { "#types": { "types": "./src/shared/types.d.ts", "default": "./src/shared/types.ts" } } }' }],
    ['#lib/types', { 'package.json': '{ "imports": { "#lib/*": "./src/shared/*.ts" } }' }],
    ['@shared/types', vite("{ react: 'preact/compat', '@shared': path.resolve(__dirname, './src/shared') }")],
    ['@contract', vite("{ '@contract': fileURLToPath(new URL('./src/shared/types.ts', import.meta.url)), }")],
    ['~s/types', vite("[{ find: /^x$/, replacement: 'y' }, { find: '~s', replacement: path.join(SRC, 'shared') }]")],
    ['@shared/types', vite("{ '@shared': '/src/shared' }")],
    ['@shared/types', jest("{ '\\\\.css$': 'x', '^@shared/(.*)$': '<rootDir>/src/shared/$1' }")],
    ['@contract', { 'package.json': '{ "jest": { "moduleNameMapper": { "^@contract$": "<rootDir>/src/shared/types" } } }' }],
  ];
  for (const [spec, more] of cases) {
    const files = app(spec, more);
    const what = `${spec} by ${Object.keys(more)[0]}`;
    assert.deepEqual(vitestOf(files, 'src/shared/types.ts'), ['src/cart.test.ts', 'src/shared/types.test.ts'], what);
    assert.deepEqual(vitestOf(files, 'src/orders/types.ts'), ['src/orders/orders.test.ts'], what);
  }
});

test('#61: an alias for a folder leads to its index; with a part only the run knows, to the files that fit; one to nothing here is what it was', () => {
  const tsconfig = JSON.stringify({ compilerOptions: { paths: { '$lib': ['./src/lib'], '$lib/*': ['./src/lib/*'] } } });
  const files = {
    'tsconfig.json': tsconfig, 'src/lib/index.ts': '', 'src/lib/server/index.ts': '', 'src/lib/words/en.ts': '', 'src/lib/words/ru.ts': '', 'src/lib/all.test.ts': "import './index'; import './server/index'; import './words/en';",
    'src/a.test.ts': "import { x } from '$lib';", 'src/b.test.ts': "import { x } from '$lib/server';", 'src/c.test.ts': 'const w = await import(`$lib/words/${lang}.ts`);', 'src/d.test.ts': "import { g } from '$lib/gone';", 'src/e.test.ts': "import React from 'react';",
  };
  assert.deepEqual(vitestOf(files, 'src/lib/index.ts'), ['src/a.test.ts', 'src/lib/all.test.ts']);
  assert.deepEqual(vitestOf(files, 'src/lib/server/index.ts'), ['src/b.test.ts', 'src/lib/all.test.ts']);
  assert.deepEqual(vitestOf(files, 'src/lib/words/en.ts'), ['src/c.test.ts', 'src/lib/all.test.ts']);
  assert.deepEqual(vitestOf(files, 'src/lib/words/ru.ts'), ['src/c.test.ts']);
  // a file the merge removed still leads to those who import it
  assert.deepEqual(vitestOf(files, 'src/lib/gone.ts'), ['src/d.test.ts']);
});

// The read before the release: the bare name counted for every file but an index, so with another test on that file the ones that
// reach it so were passed by, green, where v0.13.1 had run them: SvelteKit's $lib, whose tsconfig git ignores, a folder of
// components behind an alias of Babel's, and every package tested by what its build makes
test('an index behind a path no file of the project ends in: an alias turbo cannot read, a build\'s output', () => {
  const files = {
    'src/index.ts': "export * from './lib/server';", 'src/lib/server/index.ts': "export * from './db';", 'src/lib/server/db.ts': '', 'src/lib/words/index.ts': '',
    'src/lib/server/db.test.ts': "import './db';", 'src/index.test.ts': "import './index';", 'src/lib/words/words.test.ts': "import './index';", 'src/lib/index.ts': '', 'src/lib/lib.test.ts': "import './index';",
  };
  const own = ['src/index.test.ts', 'src/lib/server/db.test.ts'];
  for (const say of ["import { x } from '$lib/server';", "import { x } from '$lib/server/index.js';", "import x from '@parts/server';", "require('../dist/lib/server/index.js');", "require('../dist/lib/server');", "import '../dist/esm/lib/server/index.js';", "spawnSync('node', ['dist/server/index.js']);", "spawnSync('node', ['dist/server.js']);"]) {
    const all = { ...files, 'test/x.test.ts': say };
    assert.deepEqual(vitestOf(all, 'src/lib/server/db.ts'), [...own, 'test/x.test.ts'], say);
    assert.deepEqual(vitestOf(all, 'src/lib/words/index.ts'), ['src/lib/words/words.test.ts'], `${say}: the folder is named`);
  }
  assert.deepEqual(vitestOf({ ...files, 'test/x.test.ts': "import { x } from '$lib';" }, 'src/lib/index.ts'), ['src/lib/lib.test.ts', 'test/x.test.ts']);
  // dist/index.js is made of any index: it runs for each, and never stands for a test of its own
  for (const say of ["import { x } from '../dist/index.js';", "require('../dist');", "spawnSync('node', ['dist/index.js']);", "const CLI = path.join(__dirname, '..', 'dist', 'index.js');"]) {
    const all = { ...files, 'test/x.test.ts': say };
    assert.deepEqual(vitestOf(all, 'src/lib/server/db.ts'), [...own, 'test/x.test.ts'], say);
    assert.equal(vitestOf({ 'src/page/index.ts': '', 'test/x.test.ts': say }, 'src/page/index.ts'), 'full: no related test for src/page/index.ts', say);
  }
  // './' of a program that is started is the folder the tests run in, not the test's own
  for (const say of ["spawnSync('node', ['./dist/index.js']);", "spawnSync('node', ['./dist/server/index.js']);", "const m = await import(path.resolve('./dist/index.js'));", "execSync('node ./dist/index.js --help');"]) {
    assert.deepEqual(vitestOf({ ...files, 'test/x.test.ts': say }, 'src/lib/server/db.ts'), [...own, 'test/x.test.ts'], say);
  }
  // an installed package's is none of the project's
  const pad = { ...files, 'test/x.test.ts': "const P = path.join(root(), 'app', 'node_modules', 'pad', 'index.js'); say('left-pad/index.js');" };
  assert.deepEqual(filesOf(plan(pad, 'src/index.ts', { packages: [{ dir: '', testScript: 'node --test', hooks: [], deps: ['left-pad'] }] })), ['src/index.test.ts']);
  const main = plan({ ...files, 'test/x.test.ts': "require('..');" }, 'src/index.ts', { script: 'vitest run', packages: [{ dir: '', testScript: 'vitest run', hooks: [], main: './dist/index.js', name: 'my-pkg' }] });
  assert.match(main.groups[0].args[1], /'test\/x\.test\.ts'/, 'the package itself, by its main file');
});

test('a build\'s folder that git tracks elsewhere, a fixture\'s, does not stand for the package\'s own', () => {
  const files = { 'src/index.ts': "import './run'; import './cli';", 'src/run.ts': '', 'src/cli.ts': "import './run';", 'src/run.test.ts': "import './run';", 'test/fixtures/pkg/dist/index.js': '', 'test/fixtures/pkg/dist/cli.js': '', 'test/fixtures/fixture.test.ts': "import './pkg/dist/index.js'; import './pkg/dist/cli.js';" };
  for (const say of ["import { x } from '../dist/index.js';", "import { x } from '../dist/cli.js';", "spawnSync('node', ['dist/index.js']);", "spawnSync('node', ['dist/cli.js']);"]) {
    const all = { ...files, 'test/x.test.ts': say };
    assert.deepEqual(vitestOf(all, 'src/run.ts'), ['src/run.test.ts', 'test/x.test.ts'], say);
  }
  // and the fixture's own still leads to a test that names it so, from a folder nobody can read
  assert.deepEqual(vitestOf({ ...files, 'test/x.test.ts': "read(path.join(FIXTURE, 'dist', 'index.js'));" }, 'test/fixtures/pkg/dist/index.js'), ['test/fixtures/fixture.test.ts', 'test/x.test.ts']);
});

test('what a build makes, named without its extension, leads to its source', () => {
  const files = { 'src/cli.ts': "import './run';", 'src/run.ts': '', 'src/run.test.ts': "import './run';", 'src/menu.ts': '', 'src/menu.test.ts': "import './menu';" };
  for (const say of ["const cli = require('../dist/cli');", "import { main } from '../build/cli';", "require(path.join(__dirname, '..', 'dist', 'cli'));", "spawnSync('node', ['dist/cli']);"]) {
    const all = { ...files, 'test/x.test.ts': say };
    assert.deepEqual(vitestOf(all, 'src/run.ts'), ['src/run.test.ts', 'test/x.test.ts'], say);
    assert.deepEqual(vitestOf(all, 'src/menu.ts'), ['src/menu.test.ts'], say);
  }
});

test('several packages: an index behind an unread alias concerns the package that imports it; one\'s built index is made of its own files', () => {
  const files = {
    'web/src/page.ts': "import { x } from '@core/src';", 'web/src/page.test.ts': "import './page';", 'core/src/index.ts': '', 'core/src/index.test.ts': "import './index';",
    'web/test/built.test.ts': "import '../dist/index.js';", 'web/src/index.ts': '', 'core/test/built.test.ts': "spawnSync('node', ['dist/index.js']);",
  };
  const entries = ['web', 'core'].map((dir) => ({ dir, command: 'npm test' }));
  const of = (changed) => Object.fromEntries(planEntries({
    entries, markers: { web: { fullSha: 'X', targetedSince: 0 }, core: { fullSha: 'X', targetedSince: 0 } }, windows: { web: { changed: [changed] }, core: { changed: [changed] } },
    allFiles: Object.keys(files), packages: entries.map(({ dir }) => ({ dir, testScript: 'vitest run', hooks: [], main: '', name: `${dir}-part` })), readFile: (f) => files[f] ?? '', head: 'H',
  }).plans.map(({ entry, plan: p }) => [entry.dir, p.mode === 'targeted' ? [...p.groups[0].args[1].matchAll(/'([^']+)'/g)].map((m) => m[1]) : p.mode]));
  assert.deepEqual(of('core/src/index.ts'), { web: ['src/page.test.ts'], core: ['src/index.test.ts', 'test/built.test.ts'] }, 'web had nothing to run; v0.13.1 ran all of it');
});

test('#61: two packages with the same alias: each file goes by the config nearest to it', () => {
  const own = JSON.stringify({ compilerOptions: { paths: { '@ui/*': ['./src/*'] } } });
  const files = { 'web/tsconfig.json': own, 'shop/tsconfig.json': own, 'web/src/table.ts': '', 'shop/src/table.ts': '', 'web/src/table.test.ts': "import '@ui/table';", 'shop/src/table.test.ts': "import '@ui/table';" };
  assert.deepEqual(vitestOf(files, 'web/src/table.ts'), ['web/src/table.test.ts']);
  assert.deepEqual(vitestOf(files, 'shop/src/table.ts'), ['shop/src/table.test.ts']);
});

// the read before the release: the config of another package settled the import, and the test of the package's own file was passed by
test('two packages with the same alias, one of them set where turbo cannot read it: the other\'s config does not settle its imports', () => {
  const at = (dir) => JSON.stringify({ compilerOptions: { paths: { '@/*': [`${dir}*`] } } });
  const pages = {
    'web/utils/api.ts': '', 'web/utils/api.test.ts': "import './api';", 'web/pages/home.test.ts': "import { x } from '@/utils/api';", 'web/pages/any.test.ts': 'const m = await import(`@/utils/${name}.ts`);', 'web/utils/words.ts': '', 'web/utils/words.test.ts': "import './words';",
    'admin/utils/api.ts': '', 'admin/utils/api.test.ts': "import './api';", 'admin/pages/list.test.ts': "import { x } from '@/utils/api';",
  };
  const web = ['web/pages/any.test.ts', 'web/pages/home.test.ts', 'web/utils/api.test.ts'];
  // web's lies in a folder git ignores (.nuxt/tsconfig.json)
  const files = { 'admin/tsconfig.json': at('./'), 'web/tsconfig.json': '{ "extends": "./.nuxt/tsconfig.json" }', ...pages };
  assert.deepEqual(vitestOf(files, 'web/utils/api.ts'), web);
  assert.deepEqual(vitestOf(files, 'web/utils/words.ts'), ['web/pages/any.test.ts', 'web/utils/words.test.ts']);
  // the root's config has the same alias for files of its own
  const g = (more) => reachOf({ files: Object.keys(more), packages: [{ dir: '', name: 'all' }, { dir: 'web', name: 'web' }], readFile: (f) => more[f], isTest: isTestFile });
  const root = { 'tsconfig.json': at('./src/'), 'src/utils/api.ts': '', 'src/a.test.ts': "import '@/utils/api';", ...pages };
  assert.deepEqual([...g(root).closure('web/utils/api.ts')].filter(isTestFile).sort(), web);
  assert.ok(g(root).closure('src/utils/api.ts').has('src/a.test.ts'));
  // the root's named alias, read by a package below it, ties no file of the bare name
  const named = { 'tsconfig.base.json': JSON.stringify({ compilerOptions: { paths: { '@shared/*': ['./shared/src/*'] } } }), 'shared/src/types.ts': '', 'web/types.ts': '', 'web/a.test.ts': "import '@shared/types';", 'web/b.test.ts': "import './types';" };
  assert.deepEqual([...g(named).closure('shared/src/types.ts')], ['shared/src/types.ts', 'web/a.test.ts']);
  assert.deepEqual([...g(named).closure('web/types.ts')], ['web/types.ts', 'web/b.test.ts']);
});

test('a part of an import only the run knows, behind an alias turbo cannot read or the name of a package', () => {
  const files = { 'src/lib/words/en.ts': '', 'src/lib/words/en.test.ts': "import './en';", 'src/a.test.ts': 'const w = await import(`$lib/words/${lang}.ts`);', 'src/b.test.ts': 'const w = await import(`$lib/tunes/${lang}.ts`);' };
  assert.deepEqual(vitestOf(files, 'src/lib/words/en.ts'), ['src/a.test.ts', 'src/lib/words/en.test.ts']);
  // nothing fixed behind the alias: a guess of a test, which never stands for a test of the file's own, and none of a source
  const bare = { 'src/orphan.ts': '', 'src/state.ts': '', 'src/state.test.ts': "import './state';", 'src/icons.ts': 'export const icon = (set) => import(`@icons/${set}`);', 'src/icons.test.ts': "import './icons'; test('state', () => {}); test('orphan', () => {});" };
  assert.equal(vitestOf(bare, 'src/orphan.ts'), 'full: no related test for src/orphan.ts');
  assert.deepEqual(vitestOf(bare, 'src/state.ts'), ['src/state.test.ts']);
  const own = { ...bare, 'src/icons.ts': '', 'src/icons.test.ts': 'for (const n of [\'state\', \'orphan\']) await import(`@icons/${n}`);' };
  assert.deepEqual(vitestOf(own, 'src/state.ts'), ['src/icons.test.ts', 'src/state.test.ts']);
  assert.equal(vitestOf(own, 'src/orphan.ts'), 'full: no related test for src/orphan.ts');
  const parts = { 'core/src/en.ts': '', 'web/a.test.ts': 'await import(`@me/core/${lang}.js`);' };
  const g = reachOf({ files: Object.keys(parts), packages: [{ dir: '' }, { dir: 'core', name: '@me/core' }], readFile: (f) => parts[f], isTest: isTestFile });
  assert.ok(g.closure('core/src/en.ts').has('web/a.test.ts'));
});

// Every merge of a build writes documents (a SUMMARY at least). Measured on a second project of 123 vitest files: 105 of them for a
// merge of three documents, since a folder of them is called 'site' and a helper of nearly every test says that word.
test('#61: a document runs the tests that name its folder by a path, never the ones that say the folder\'s name as a word', () => {
  const files = {
    'docs/letters/site/one.md': '', 'docs/letters/hub/two.md': '', 'test/helpers/app.ts': "export const channel = { name: 'site' }; export const of = (x) => pick('letters', x);", 'test/a.test.ts': "import './helpers/app';", 'test/b.test.ts': "import './helpers/app'; test('the site', () => open('/site'));",
    'test/path.test.ts': "for (const f of list('docs/letters')) read(f);", 'test/join.test.ts': "walk(path.join(root(), 'docs', 'letters', 'site'));", 'test/top.test.ts': "walk('docs');", 'test/here.test.ts': "const DIR = new URL('../docs/letters/', import.meta.url); walk(DIR);",
    'test/command.test.ts': "execSync('git grep -l TODO docs/letters/');", 'test/hub.test.ts': "walk('docs/letters/hub');", 'test/end.test.ts': "walk(`${ROOT}/letters/site`);", 'test/url.test.ts': "fetch(`${base}/site`); open('/letters/site'); say('the site/');",
  };
  const all = ['test/command.test.ts', 'test/end.test.ts', 'test/here.test.ts', 'test/join.test.ts', 'test/path.test.ts', 'test/top.test.ts'];
  assert.deepEqual(vitestOf(files, 'docs/letters/site/one.md'), all);
  // one the merge took away with its folder is found the same way
  delete files['docs/letters/site/one.md'];
  assert.deepEqual(vitestOf(files, 'docs/letters/site/one.md'), all);
});

// The read before the release: a merge that added an English page without its Russian one was green, with no test run: v0.13.1 took
// any mention of the folder, and the paths that took its place held nothing whose last part only the run knows
test('a document runs the tests and the sources that list its folder, however the folder is written', () => {
  const files = { 'docs/en/setup.md': '', 'docs/ru/setup.md': '', 'src/a.js': '', 'test/a.test.js': `${T}import '../src/a.js'`, 'test/plain.test.js': `${T}if (kind === 'docs' || o['docs']) run();` };
  const reads = [
    "const root = path.resolve(import.meta.dirname, '..');\nfor (const lang of ['en', 'ru']) readdirSync(path.join(root, 'docs', lang));",
    "readdirSync(path.join(process.cwd(), 'docs', lang));", 'readdirSync(`docs/${lang}`);', 'const ROOT = path.join(import.meta.dirname, \'..\');\nreaddirSync(`${ROOT}/docs/${lang}`);', 'readdirSync(`${ROOT}/docs/${lang}`);',
    "import { ROOT } from './paths.js';\nreaddirSync(path.join(ROOT, 'docs'));", "const DOCS = 'docs';\nreaddirSync(DOCS);", "const DIRS = { docs: 'docs' };\nreaddirSync(DIRS.docs);", "const dir = process.env.DOCS || 'docs';\ncheck(dir);",
    "readdirSync('./docs');", "for (const f of globSync('./docs/**/*')) check(f);", "const DOCS = './docs/en';\nreaddirSync(DOCS);", 'readdirSync(`./docs/${lang}`);',
    "globSync('**/*', { cwd: 'docs' });", "globSync('**/*.{md,mdx}');", "globSync(\"**/*.{txt, md}\");",
  ];
  for (const say of reads) assert.deepEqual(chosen({ ...files, 'test/x.test.js': T + say }, 'docs/en/setup.md'), ['test/x.test.js'], say);
  // a site's posts are listed by a source, and its test leads to them
  const site = { 'posts/first.md': '', 'posts/deep/last.md': '', 'test/posts.test.js': `${T}import { all } from '../lib/posts.js'`, 'test/kind.test.js': `${T}import '../lib/kind.js'`, 'lib/kind.js': "export const kinds = ['posts', 'pages'];" };
  for (const say of ["const dir = path.join(process.cwd(), 'posts');\nexport const all = () => fs.readdirSync(dir);", "export const all = () => fs.readdirSync('posts');", "const POSTS = 'posts';\nexport const all = () => fs.readdirSync(POSTS);", "export const all = () => globSync('**/*.md', { cwd: base });"]) {
    for (const f of ['posts/first.md', 'posts/deep/last.md']) assert.deepEqual(chosen({ ...site, 'lib/posts.js': say }, f), ['test/posts.test.js'], `${f}: ${say}`);
  }
});

test('a planning document runs what names its folder or takes its extension in a test, not all that is behind a source that lists such files', () => {
  const files = { 'src/notes.js': "export const notes = (dir) => readdirSync(dir).filter((f) => f.endsWith('.md'));", 'src/app.js': "import './notes.js';", 'test/app.test.js': `${T}import '../src/app.js'`, 'test/more.test.js': `${T}import '../src/app.js'` };
  const plan = '.planning/phases/01-a/01-01-SUMMARY.md';
  assert.deepEqual(chosen({ ...files, [plan]: '' }, plan), []);
  assert.deepEqual(chosen({ ...files, 'notes/one.md': '' }, 'notes/one.md'), ['test/app.test.js', 'test/more.test.js'], 'any other document as before');
  for (const say of ["import { notes } from '../src/notes.js'; notes('.planning');", "check(files.filter((f) => f.endsWith('.md')));"]) assert.deepEqual(chosen({ ...files, [plan]: '', 'test/x.test.js': T + say }, plan), ['test/x.test.js'], say);
  assert.deepEqual(chosen({ ...files, [plan]: '', 'src/plans.js': "export const plans = () => readdirSync(path.join(root, '.planning'));", 'test/x.test.js': `${T}import '../src/plans.js'` }, plan), ['test/x.test.js']);
});

test('a test that lists a folder of code by its name, or one below it by a name only the run knows, runs for the files there', () => {
  const files = { 'src/routes/a.js': '', 'test/a.test.js': `${T}import '../src/routes/a.js'`, 'lib/b.js': '', 'test/b.test.js': `${T}import '../lib/b.js'` };
  for (const say of ["const SRC = 'src';\nfor (const f of readdirSync(SRC)) check(f);", "readdirSync(path.join(process.cwd(), 'src'));", "readdirSync(path.join(ROOT, 'src', part));", 'readdirSync(`src/${part}`);']) {
    assert.deepEqual(chosen({ ...files, 'test/x.test.js': T + say }, 'src/routes/a.js'), ['test/a.test.js', 'test/x.test.js'], say);
    assert.deepEqual(chosen({ ...files, 'test/x.test.js': T + say }, 'lib/b.js'), ['test/b.test.js'], say);
  }
  // from the folder the tests run in, a package's own; a dot or an import is no folder that is listed
  const two = { 'web/src/a.js': '', 'web/lib/b.js': '', 'web/test/x.test.js': "readdirSync('./src');", 'web/test/y.test.js': "readdirSync(tmp); name.split('.'); join('./'); require('../lib/b.js');", 'web/test/z.test.js': "readdirSync(tmp); import '../src/a.js';" };
  const g = reachOf({ files: Object.keys(two), packages: [{ dir: '' }, { dir: 'web' }], readFile: (f) => two[f], isTest: isTestFile });
  assert.deepEqual([[...g.readersOf('web/src/a.js')], [...g.readersOf('web/lib/b.js')]], [['web/test/x.test.js'], []]);
  // a folder has to be named: '..' with an unknown part behind it is not the whole project
  assert.deepEqual(chosen({ ...files, 'test/x.test.js': `${T}readdirSync(path.join(__dirname, '..', part));` }, 'lib/b.js'), ['test/b.test.js']);
});

test('a test that lists every file of a kind runs for one of that kind, of its own package', () => {
  const files = { 'src/a.js': '', 'test/a.test.js': `${T}import '../src/a.js'`, 'src/b.css': '', 'test/b.test.js': `${T}read('src/b.css')` };
  for (const glob of ['**/*.js', '**/*.{js,ts}', './**/*.js', '**/src/*.js', '**/[a-z].js', '**/*.@(js|ts)', '**/?.js']) {
    const all = { ...files, 'test/x.test.js': `${T}for (const f of globSync('${glob}')) check(f);` };
    assert.deepEqual(chosen(all, 'src/a.js'), ['test/a.test.js', 'test/x.test.js'], glob);
    if (!/[[@]/.test(glob)) assert.deepEqual(chosen(all, 'src/b.css'), ['test/b.test.js'], glob); // what is not read stands for anything
  }
  // a pattern that is no list of files (a linter's config) ties nothing
  assert.deepEqual(chosen({ ...files, 'test/x.test.js': `${T}lint({ files: ['**/*.js'] });` }, 'src/a.js'), ['test/a.test.js']);
  const two = { 'web/a.js': '', 'app/a.js': '', 'web/x.test.js': `${T}globSync('**/*.js')` };
  const g = reachOf({ files: Object.keys(two), packages: [{ dir: 'web' }, { dir: 'app' }], readFile: (f) => two[f], isTest: isTestFile });
  assert.deepEqual([[...g.readersOf('web/a.js')], [...g.readersOf('app/a.js')]], [['web/x.test.js'], []]);
});

// what no import leads to (the issue's last point): what turbo sees by itself, and what the project names (test.merge_always)
test('#61: a test that starts a built program is found by the program\'s name, one that reads the tree by the directory it lists; past that nothing is seen', () => {
  const files = {
    'src/cli.ts': "import './run';", 'src/run.ts': '', 'src/run.test.ts': "import './run';",
    'e2e/named.test.ts': "spawnSync('node', ['dist/cli.js']);", 'e2e/other.test.ts': "spawnSync('node', ['build/app.js']);", 'e2e/npm.test.ts': "execSync('npm run start');",
    'guards/lists.test.ts': "for (const f of readdirSync('src')) read(f);", 'guards/git.test.ts': "execSync('git ls-files -z');",
    'guards/helped.test.ts': "import { allSources } from './sources'; allSources();", 'guards/sources.ts': 'export const allSources = () => walk(process.cwd());',
  };
  assert.deepEqual(vitestOf(files, 'src/run.ts'), ['e2e/named.test.ts', 'guards/git.test.ts', 'guards/lists.test.ts', 'src/run.test.ts']);
});

test('a file that was removed or moved still leads to those who import it; a removed test nothing names needs no run', () => {
  const files = { 'src/b.js': '', 'test/a.test.js': `${T}import '../src/a.js'`, 'test/b.test.js': `${T}import '../src/b.js'`, 'test/uses.test.js': `${T}import './shared.test.js'` };
  const gone = (f) => !(f in files);
  assert.deepEqual(chosen(files, ['src/a.js', 'src/b.js'], { gone }), ['test/a.test.js', 'test/b.test.js']);
  assert.deepEqual(chosen(files, ['test/old.test.js', 'src/b.js'], { gone }), ['test/b.test.js'], 'full until v0.13.2');
  assert.deepEqual(chosen(files, ['test/shared.test.js'], { gone }), ['test/uses.test.js']);
  assert.equal(chosen(files, 'src/gone.js', { gone }), 'full: no related test for src/gone.js');
});

test('H6-8: the path arguments of the script say which files are its tests', () => {
  // another runner's test that holds '/login' was run under node at every merge: red there, and in no full run
  const e2e = {
    'src/login.js': '', 'src/page.js': "import './login.js'", 'test/unit/login.test.js': `${T}import '../../src/login.js'`,
    'e2e/login.spec.js': "import { test } from '@playwright/test'; import '../src/page.js'; test('login', ({ page }) => page.goto('/login'))",
  };
  for (const script of ['node --test test/unit', 'node --test "test/**/*.test.js"', 'node --test test/unit/login.test.js']) assert.deepEqual(chosen(e2e, 'src/login.js', { script }), ['test/unit/login.test.js'], script);
  const at = 'C:/work/app';
  for (const script of ['vitest run test', 'jest test/unit']) assert.match(plan(e2e, 'src/login.js', { script, at }).groups[0].args[1], /^npx --no-install (?:vitest run|jest --findRelatedTests) 'test\/unit\/login\.test\.js'$/, script);
  // jest reads the argument over the whole path: a folder above the project may fit it
  assert.match(plan(e2e, 'src/login.js', { script: 'jest test', at: 'C:/test/app' }).groups[0].args[1], /e2e\/login\.spec\.js/);
  // the script never runs that file, so a change of it alone runs nothing, not everything
  assert.deepEqual(chosen(e2e, 'e2e/login.spec.js', { script: 'node --test test/unit' }), []);
  // but a helper that only has a test's name may stand behind an alias
  assert.equal(chosen({ 'src/test-utils.js': '', 'test/a.test.js': `${T}import '#utils'` }, 'src/test-utils.js', { script: 'node --test test/*.test.js' }), 'full: no related test for src/test-utils.js');
  // a program the tests start by its path is no test
  const probe = { 'src/a.js': '', 'test/a.test.js': `${T}spawn('node', [path.join(__dirname, 'fixtures', 'probe-main.js')]); import '../src/a.js'`, 'test/fixtures/probe-main.js': "import '../../src/a.js'" };
  for (const script of ['node --test test/*.test.js', 'node --test']) assert.deepEqual(chosen(probe, 'src/a.js', { script }), ['test/a.test.js'], script);
  // what the script does not cover never passes for the test of a changed file
  assert.equal(chosen({ 'src/x.js': '', 'e2e/x.spec.js': "import '../src/x.js'" }, 'src/x.js', { script: 'node --test test/unit' }), 'full: no related test for src/x.js');
});

test('H6-2: more tests than one command line holds run in parts, each short enough, every file once', () => {
  const files = { 'src/lib/utils.ts': '' };
  for (let i = 0; i < 300; i++) files[`src/components/section-${i}/component-number-${i}.test.ts`] = "import '../../lib/utils'";
  const many = Object.keys(files).filter(isTestFile);
  for (const script of ['vitest run', 'jest']) {
    const r = plan(files, 'src/lib/utils.ts', { script });
    assert.equal(r.mode, 'targeted');
    if (process.platform === 'win32') assert.ok(r.groups.length > 1, 'one line of 17000 characters until v0.13.2: a bash syntax error');
    assert.ok(r.groups.every((g) => g.cmd === 'bash' && g.args[1].length <= (process.platform === 'win32' ? 7000 : 120000)));
    assert.deepEqual(r.groups.flatMap((g) => [...g.args[1].matchAll(/'([^']+)'/g)].map((m) => m[1])).sort(), [...many].sort());
  }
  const deep = { 'src/a.js': '' };
  for (let i = 0; i < 1200; i++) deep[`test/some/deep/folder/of/tests/number-${i}.test.js`] = "import '../../../../../../src/a.js'";
  const r = plan(deep, 'src/a.js');
  assert.ok(r.groups.every((g) => [g.cmd, ...g.args].join(' ').length < 32000 || process.platform !== 'win32'));
  assert.equal(new Set(filesOf(r)).size, 1200);
});

test('the scanner: comments, regular expressions, nested templates and text it cannot follow', () => {
  const texts = (src) => stringsOf(src).strings.map((s) => s.text.replace(/\0/g, '*'));
  assert.deepEqual(texts("// don't\nconst a = 'x'; /* 'y' */ const b = \"z\";"), ['x', 'z']);
  assert.deepEqual(texts("const re = /['\"`]/g; const a = s.split(/\\/'/)[0] / 2; const b = 'x';"), ['x']);
  assert.deepEqual(texts('const a = `one ${two ? `in ${three}` : \'four\'} five`; const b = \'x\';').sort(), ['four', 'in *', 'one * five', 'x']);
  assert.equal(stringsOf("a('x') // b('y')\n").code.trim(), "a('x')");
  // a long comment before a type: 10 s for this one file
  const t0 = performance.now();
  pathsOf(`const x: /* ${'c'.repeat(4000)} */ { a: 1 } = {};`);
  assert.ok(performance.now() - t0 < 1000, `${Math.round(performance.now() - t0)} ms`);
  // a template that never ends: read as all that stands between two quote characters, so nothing is lost
  assert.ok(texts("const a = `never; import x from './x.js';").includes('./x.js'));
});

test('reachOf: the root package by its own name, a nested one by its folder or its name', () => {
  const files = { 'src/a.js': '', 'pkg/src/b.js': '', 'test/self.test.js': "import { a } from 'my-pkg'", 'test/dir.test.js': "require('../pkg')", 'test/named.test.js': "import '@me/pkg/deep'", 'test/npm.test.js': "import 'left-pad'", 'src/left-pad.js': '' };
  const g = reachOf({ files: Object.keys(files), packages: [{ dir: '', name: 'my-pkg', deps: ['left-pad', '@me/pkg'] }, { dir: 'pkg', name: '@me/pkg' }], readFile: (f) => files[f], isTest: isTestFile });
  assert.deepEqual([...g.closure('src/a.js')], ['src/a.js', 'test/self.test.js']);
  assert.deepEqual([...g.closure('pkg/src/b.js')].sort(), ['pkg/src/b.js', 'test/dir.test.js', 'test/named.test.js']);
  assert.deepEqual([...g.closure('src/left-pad.js')], ['src/left-pad.js', 'test/self.test.js']);
});

// the net under the rules above, over this repository itself: no test that imports a file, directly or through others, is ever
// left out for it
test('every test of this repository that imports a file, through any number of files, is in the choice for that file', () => {
  const root = path.resolve(import.meta.dirname, '..');
  const files = ['bin', 'lib', 'mod', 'scripts', 'test'].flatMap((d) => fs.readdirSync(path.join(root, d), { recursive: true }).map((f) => `${d}/${String(f).split(path.sep).join('/')}`)).filter((f) => /\.m?jsx?$/.test(f) && !f.includes('node_modules'));
  const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
  const importers = new Map(files.map((f) => [f, new Set()]));
  for (const f of files) for (const [, p] of read(f).matchAll(/^(?:import|export)\b[^'"`]*['"](\.[^'"]+)['"]/gm)) importers.get(path.posix.join(path.posix.dirname(f), p))?.add(f);
  const g = reachOf({ files, readFile: read, isTest: isTestFile });
  let pairs = 0;
  for (const c of files) {
    const seen = new Set([c]);
    for (const y of seen) for (const f of importers.get(y)) seen.add(f);
    const got = g.closure(c);
    const missed = [...seen].filter((f) => !got.has(f));
    assert.deepEqual(missed, [], c);
    pairs += seen.size;
  }
  assert.ok(pairs > 5000, String(pairs));
});
