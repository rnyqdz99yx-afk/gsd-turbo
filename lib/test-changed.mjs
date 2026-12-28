import fs from 'node:fs';
import path from 'node:path';
import { isUtf8 } from 'node:buffer';
import { execFileSync, spawn } from 'node:child_process';
import nodeModule from 'node:module';
import { fileURLToPath } from 'node:url';
import { DEFAULTS, loadConfig, fullEntries, laneEnv, lanePreflight, mergeTestSettings, testLists } from './config.mjs';
import { PREFLIGHT_FAILED, PREFLIGHT_LOG, checkoutPlace, fillSlot, preflightWords, runPreflight, slotEnv } from './lane-env.mjs';
import { readJson, writeJsonAtomic } from './fsx.mjs';
import { agreed } from './agreed.mjs';
import { isGsdRuntimeFile, literalPath } from './paths.mjs';
import { collectGraph, graphEnv, testsLoading } from './import-graph.mjs';
import { leanDeferral, phaseEndState } from './phase-progress.mjs';
import { maskRegExp } from './slots.mjs';
import { reachOf, stringsOf } from './test-reach.mjs';
import { outsideEnv, resolveBash, wslOnly } from './which.mjs';
import { JOIN_ENV, joinRun } from './win-job.mjs';

// Targeted mode is safe by construction: anything ambiguous runs the full command.
// A false red is acceptable; a false green is a defect.

const TEST_RE = /(\.(test|spec)\.[cm]?[jt]sx?$)|(^|\/)test(-[^/]*)?\.[cm]?[jt]sx?$|[-_]test\.[cm]?[jt]sx?$|(^|\/)(test|tests|__tests__)\/.+\.[cm]?[jt]sx?$|(^|\/)test_[^/]+\.py$|_test\.(py|go)$/;
// Tests by name: *.test.*, *.spec.* and node's default names (test.*, test-*.*, *-test.*, *_test.*). A file that
// is a test only by directory runs as a test when no test imports it by path (a leaf); otherwise it is a support
// file and runs only through its importers.
const RUNNABLE_RE = /(\.(test|spec)\.[cm]?[jt]sx?$)|(^|\/)test(-[^/]*)?\.[cm]?[jt]sx?$|[-_]test\.[cm]?[jt]sx?$|(^|\/)test_[^/]+\.py$|_test\.(py|go)$/;
// *.test.* and *.spec.*: tests under any runner, and all that vitest runs by default.
const NAMED_TEST_RE = /\.(test|spec)\.[cm]?[jt]sx?$/;
// What jest runs by default (testMatch of jest 29; no .mjs/.cjs): the gate a selected test must pass.
const JEST_RE = /(^|\/)__tests__\/.+\.[jt]sx?$|(^|[/.])(test|spec)\.[jt]sx?$/;
// What jest 30 runs by default (testMatch adds .mjs/.cjs): used to select tests, so one that only jest 30
// runs is never left out silently; the narrow gate above then makes the run full.
const JEST_WIDE_RE = /(^|\/)__tests__\/.+\.[mc]?[jt]sx?$|(^|[/.])(test|spec)\.[mc]?[jt]sx?$/;
const NODE_TEST_RE = /['"`]node:test['"`]/;
// Node 22+ reads a `node --test` path argument as a glob: `test/[id].test.js` would match nothing and pass.
const GLOB_RE = /[*?[\]{}()!+@]/;
const JS_EXT_RE = /\.[cm]?[jt]sx?$/;
// Files read to find who imports (or mentions) a changed file.
const SOURCE_RE = /\.([cm]?[jt]sx?|vue|svelte)$/;
// A page leads to a script as well: a test that reads index.html and runs what it names holds no script's own name.
const LINKING_RE = /\.([cm]?[jt]sx?|vue|svelte|html?)$/;
const CONFIG_RE = /(^|\/)(package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb|tsconfig[^/]*\.json|\.nvmrc|pyproject\.toml|requirements[^/]*\.txt)$|(^|\/)[^/]+\.config\.[cm]?[jt]s$|^\.planning\/turbo\/config\.json$/;
// Docs are exempt from the coverage requirement; the tests that mention them still run. A source under
// docs/ or .planning/ (docs/examples/basic.js) is a candidate others reach, so it needs coverage like any source.
const DOC_RE = /(\.md$)|(^docs\/)|(^\.planning\/)/;
// what lib/build.mjs commitOwnPlanning leaves as written: ROADMAP.md, STATE.md, a plan of the phase, GSD's state.json
const LEFT_PLANNING_RE = /^\.planning\/(?:ROADMAP\.md|STATE\.md|(?:workstreams\/[^/]+\/)?(?:state\.json|phases\/[^/]+\/[^/]+-PLAN\.md))$/;
const isDoc = (f) => DOC_RE.test(f) && !SOURCE_RE.test(f);
// Root files jest and vitest read their config from (package.json "jest" is added separately).
const RUNNER_CONFIG_FILE_RE = /^(jest|vitest|vite)\.config\.[^/]+$|^vitest\.(workspace|projects)\.[^/]+$/;
const SHA_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
// a dependency that is a folder of the project, under any name
const OWN_CODE_RE = /^(?:file|link|portal|workspace):/;
// test.full values that run the root package's test script.
const PACKAGE_TEST = new Set(['npm test', 'npm run test', 'pnpm test', 'pnpm run test', 'yarn test', 'yarn run test']);

export const isTestFile = (f) => TEST_RE.test(f.replace(/\\/g, '/'));
export const isRunnableTest = (f) => RUNNABLE_RE.test(f.replace(/\\/g, '/'));

// Shell syntax a targeted run could not mirror: compound commands, redirections, expansions, escapes,
// brace words (`{--test-coverage-lines=90,}` expands into a flag the targeted run never sees).
const SHELL_SYNTAX_RE = /[;&|<>$`\\{}\r\n]/;
const isFlag = (token) => /^['"]*-/.test(token);
// Prefix flags whose effect depends on the set of files run: a subset could pass where the whole fails.
const FILESET_FLAG_RE = /^--(test-shard|test-coverage-(lines|branches|functions)|(experimental-)?test-isolation)(=|$)/;
const VITEST_SUBCOMMANDS = new Set(['watch', 'dev', 'related', 'bench', 'init', 'list', 'typecheck']);

// Targeted runs mirror only bare runner forms: `node [--flags] --test [paths]`, `jest [paths]`,
// `vitest [run] [paths]`. Env assignments, wrappers and any other flag make the script unknown.
export function classifyScript(script = '') {
  const s = String(script).trim();
  if (SHELL_SYNTAX_RE.test(s)) return { kind: 'unknown' };
  const [cmd, ...rest] = s.split(/\s+/);
  if (cmd === 'node') {
    const i = rest.indexOf('--test');
    if (i < 0) return { kind: 'unknown' };
    const prefix = rest.slice(0, i);
    // quotes and braces would reach the targeted spawn verbatim; only the shell strips or expands them
    const carried = prefix.every((t) => /^--[\w-]+(=[^\s'"\\{}]+)?$/.test(t) && !FILESET_FLAG_RE.test(t));
    return carried && !rest.slice(i + 1).some(isFlag) ? { kind: 'node-test', prefix } : { kind: 'unknown' };
  }
  if (cmd === 'jest' && !rest.some(isFlag)) return { kind: 'jest' };
  if (cmd === 'vitest' && !VITEST_SUBCOMMANDS.has(rest[0]) && !(rest[0] === 'run' ? rest.slice(1) : rest).some(isFlag)) return { kind: 'vitest' };
  if (/(^|\s)(python -m )?pytest(\s|$)/.test(s)) return { kind: 'pytest' };
  return { kind: 'unknown' };
}

const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Whether a text holds a string that ends in the extension of a document ('**/*.md', '.md', '**/*.{md,mdx}'): so documents are read
const takesExtOf = (file) => {
  const ext = escRe(path.posix.extname(file).slice(1));
  const re = ext && new RegExp(`['"\`](?:[^'"\`]*[*/])?(?:\\.${ext}|\\.?\\{(?:[^{}'"\`]*,)?\\s*\\.?${ext}\\s*(?:,[^{}'"\`]*)?\\})['"\`]`);
  return (src) => Boolean(re) && re.test(src);
};

// The files that lead to a changed file c (lib/test-reach.mjs), `files` those whose text is read, `all` every file:
// - proves: c and every file that leads to it by a path, through any number of files;
// - all: also those that read c because they list a directory above it or hold a path that may mean c, and, for a document or
//   a source beside documents, the tests that name its place and the sources that list it; and what leads to them. They run too, and never stand in for a
//   test of c's own.
function linksOf({ files, all, packages, readFile }) {
  const g = reachOf({ files, all, packages, readFile, isTest: isTestFile });
  const seen = new Map();
  const to = (c) => {
    if (!seen.has(c)) {
      const proves = g.closure(c);
      const more = g.readersOf(c);
      if (DOC_RE.test(c)) {
        for (const t of g.placersOf(c)) more.add(t);
        const reads = takesExtOf(c);
        // a source that lists such files from a folder it is given (a site's notes); not for .planning/, which every merge of a build
        // writes to: there it has to name the folder (placersOf), or everything behind such a source ran at every merge
        const given = !c.startsWith('.planning/');
        for (const f of files) if ((isTestFile(f) || (given && g.about.get(f)?.lists)) && reads(readFile(f) ?? '')) more.add(f);
      }
      const all = g.closure(c, more, true);
      seen.set(c, { proves, all: all.size > proves.size ? all : proves });
    }
    return seen.get(c);
  };
  // a file a test names by a path is a support file (or a program the test starts), not a test of its own
  const support = (f) => [...g.namedBy(f)].some((t) => t !== f && isTestFile(t));
  return { to, support, uses: g.uses };
}

// Changed files that are in `files`, plus every file in `files` that depends on a changed file.
export function relatedTests(changed, files, readFile) {
  const { to } = linksOf({ files, all: files, packages: [], readFile });
  const inFiles = new Set(files);
  return [...new Set(changed.flatMap((c) => [...to(c).all]))].filter((f) => inFiles.has(f)).sort();
}

// A file under a package.json below the project root: the root script may not run it the way that package does.
const inNestedPackage = (file, packages) => packages.some((p) => p.dir !== '' && file.startsWith(p.dir + '/'));

// v0.13.2 (H6-8: `node --test test/unit` beside Playwright's e2e/login.spec.js, which holds '/login': at every merge that
// touched src/login.js it ran under node and was red, a fixer and a card each time, though no full run ever runs it): the
// path arguments of a script say which files are its tests. -> a predicate over package-relative paths, or null: it has no
// arguments, or one that cannot be read here (then the runner's default names decide, as before)
function coveredBy(script, kind, at) {
  const words = String(script).trim().split(/\s+/).map((a) => a.replace(/^['"]+|['"]+$/g, '').replace(/^\.\//, ''));
  const args = kind === 'node-test' ? words.slice(words.indexOf('--test') + 1) : words.slice(words[1] === 'run' ? 2 : 1);
  if (!args.length || args.some((a) => !a || path.posix.isAbsolute(a) || /^(?:\.\.(?:\/|$)|[A-Za-z]:)/.test(a))) return null;
  if (kind !== 'node-test') {
    // vitest takes an argument for a part of the path from its root; jest for a regular expression over the whole path, so one
    // that fits a folder above the project (`jest src` in ~/src/app) leaves nothing out
    if (args.some((a) => !/^[\w@./-]+$/.test(a))) return null;
    const res = args.map((a) => new RegExp(kind === 'jest' ? a : escRe(a), 'i'));
    return kind === 'jest' && (!at || res.some((re) => re.test(`${at}/`))) ? null : (f) => res.some((re) => re.test(`/${f}`));
  }
  if (args.some((a) => /[[\]{}()!+@]/.test(a))) return null;
  // node expands * ** and ?; a directory stands for what is under it
  const res = args.map((a) => new RegExp(`^${a.replace(/\/$/, '').split('/').map((s) => (s === '**' ? '**' : escRe(s).replace(/\\\*/g, '[^/]*').replace(/\\\?/g, '[^/]'))).join('/').replace(/\*\*\//g, '(?:.*/)?').replace(/\*\*/g, '.*')}${GLOB_RE.test(a) ? '' : '(?:/.*)?'}$`));
  return (f) => res.some((re) => re.test(f));
}

// What a jest or vitest config sets that a run of some files cannot stand in for: state shared between files (isolate, shard),
// and a type check or a coverage threshold that is in force. v0.13.2: the last two only where something is switched on
// (`enabled`, `collectCoverage`): `vitest run` collects no coverage by itself, whatever thresholds the config holds.
const SHARED_RE = /\b(isolate|shard)\b(?!['"]?\s*:\s*true\b)/i;
const CHECKS_RE = /\w*(?:threshold|typecheck)\w*/i;
const SWITCHED_ON_RE = /\b(?:enabled|collectCoverage)\b(?!['"]?\s*:\s*false\b)/;
const wholeOnly = (config) => SHARED_RE.exec(config)?.[1] ?? (SWITCHED_ON_RE.test(config) ? CHECKS_RE.exec(config)?.[0] : null) ?? null;
// v0.13.11 (the hostile read: two tests red by turns, a third red in every run and never reached, and the phase went on to the push):
// `bail` ends a run at its first red test, and vitest's output need not show it: a file at work then passes, its other tests
// «skipped», and vitest 1 counts the files that never began as skipped. So a red run of an entry that sets it, in its command, the
// script behind it or the runner's config, prints this line, and lib/build-queue.mjs wholeRed wants more of its output.
// `process.env.CI ? 1 : 0` and `isCI ? 1 : 0`, the usual forms, go by the CI of the run; every other condition counts as set
// (`!process.env.CI ? 1 : 0` is the opposite). Not seen: a value from an import that is no relative path.
const BAIL = 'bail: the runner may end this run at its first red test';
const BAIL_FLAG_RE = /(?:^|\s)--bail(?=[\s=]|$)(?![\s=]+(?:0|false)\b)/;
const BAIL_SET_RE = /\bbail\b(?:['"]?\s*[:=]\s*([^,}\n]*))?/g;
const NO_BAIL_RE = /^(?:0|false|undefined)\s*$/;
const BAIL_IN_CI_RE = /^(?:!!\s*)?(?:process\.env\.)?(?:is)?CI(?:\s*===?\s*['"](?:true|1)['"])?\s*\?[^?:]*:\s*(?:0|false|undefined)\s*$/i;
function mayBail(root, e, project, env) {
  // the scripts of its package the command names, as `npm test` does
  const scripts = Object.entries(readJson(path.join(root, inDir(e.dir, 'package.json')), null)?.scripts ?? {});
  const named = scripts.filter(([name]) => e.command.split(/[\s;&|]+/).includes(name)).map(([, s]) => String(s));
  if ([e.command, ...named].some((s) => BAIL_FLAG_RE.test(s))) return true;
  if (!project || (named.length ? named : [e.command]).every((s) => ['node-test', 'pytest'].includes(classifyScript(s).kind))) return false;
  return [...runnerConfigOf(e, project.packages, project.all, project.readFile).matchAll(BAIL_SET_RE)].some(([, v = '']) => !NO_BAIL_RE.test(v) && (env.CI || !BAIL_IN_CI_RE.test(v)));
}
// What it sets that decides which files are tests: the runner itself is asked for them then (listRunnerTests)
const OWN_TESTS_RE = /\b(testMatch|testRegex|testPathIgnorePatterns|modulePathIgnorePatterns|roots|rootDir|projects|workspace|includeSource|include|exclude|dir|root|preset|extends)\b/i;

// The files such a config has every test loaded behind (setupFiles, globalSetup), read by the end of the paths it names: turbo cannot
// know what a change of one of them, or of what it imports, breaks
const SETUP_RE = /\b(?:setupFiles(?:AfterEnv)?|setupTestFrameworkScriptFile|globalSetup|globalTeardown)\b['"]?\s*:\s*(\[[^\]]*\]|(?:[^\n,(]|\((?:[^()]|\([^()]*\))*\))*)/g;
const setupOf = (config, files) => {
  const named = [...config.matchAll(SETUP_RE)].flatMap(([, v]) => [...v.matchAll(/['"`]([^'"`\n]+)['"`]/g)].map((m) => m[1].replace(/^<rootDir>\//, '').replace(/^(?:\.{1,2}\/)+/, '')));
  return files.filter((f) => named.some((n) => [f, f.replace(JS_EXT_RE, '')].some((x) => x === n || x.endsWith(`/${n}`))));
};

// How long a command line may be: Git Bash runs one of 8186 characters at most, and npx goes on through cmd.exe, whose limit is
// about the same; a Windows process gets 32767; elsewhere one argument (bash -c's) gets 128 KB.
const WORDS_MAX = process.platform === 'win32' ? { bash: 7000, node: 30000 } : { bash: 120000, node: 1000000 };
// POSIX single quotes: the only character that needs care inside them is the quote itself.
const shq = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
// v0.13.2 (H6-2: on Windows a targeted jest or vitest run of more than some 130 files was a bash syntax error, a merge red as
// a whole that nothing could clear): the files of a run in as many parts as its command line needs, each run by itself.
function parts(files, room) {
  const out = [];
  let left = 0;
  for (const f of files) {
    const n = f.length + 1;
    if (!out.length || n > left) {
      out.push([]);
      left = room;
    }
    out.at(-1).push(f);
    left -= n;
  }
  return out;
}
const bashGroups = (cwd, words, files) => {
  const command = words.join(' ');
  return parts(files.map(shq), WORDS_MAX.bash - command.length).map((some) => ({ cwd, cmd: 'bash', args: ['-c', `${command} ${some.join(' ')}`], shell: false }));
};

// GitHub #61, test.merge_skip. ALL_LEFT ends the reason of a run with nothing else to run, LEFT begins the line that names the
// files, NEARLY the one of a run that holds nearly every test: lib/build-queue.mjs and planNotes read them.
const ALL_LEFT = 'left to the full run (test.merge_skip)';
const LEFT = `${ALL_LEFT}: `;
const NEARLY = 'nearly every test: ';

const fullPlan = (reason, fullCommand, cwd = '') => ({ mode: 'full', reason, groups: [{ cwd, cmd: fullCommand, args: [], shell: true }] });

// `allFiles`: every path `git ls-files -z` printed, verbatim. A path with `"`, `\`, a control character or
// DEL runs full: logs and runner globs mangle such names. All paths are relative to the package planned; `dir`
// (its project-relative directory, '' for the root) only names it in the reasons. `links`: linksOf's answer for these
// files ({ to(c), support(f) }), made over the whole project by planEntries; by itself planRun follows the candidates alone.
// `always`: tests a targeted run holds whatever changed (test.lists: they compare the tree with a list and name no changed
// file; test.merge_always), `alwaysBy` the setting that names them; one the runner does not call a test comes back in `alien`.
// `leaveOut(file)`: the long tests (test.merge_skip). `later`: a full run is sure to follow, so those that the change reaches
// and did not change are left out and come back in `left`; without it they stay, and `kept` says that there were some.
// `outside`: files changed outside this package that files of it lead to ({ file, by: the first of these, reached: all
// of these, doc }). `gone`: whether a changed file was removed. `listed()`: the test files the runner itself names, as a Set, or
// { why } when it cannot say; asked only where the config decides that. `alone` (planOnly): the files are given, no change is
// looked for; `at`: the package's absolute directory, over which jest reads its script's arguments.
export function planRun({ changed, testFiles, sourceFiles = [], allFiles = [], packages, readFile, marker, head, forceFull, fullCommand, maxTargeted = DEFAULTS.test.max_targeted, runnerConfig = '', phaseEnd = null, graph = null, dir = '', links = null, always = [], alwaysBy = 'test.lists', leaveOut = null, later = false, outside = [], gone = () => false, listed = null, alone = false, at = '' }) {
  const full = (reason) => fullPlan(reason, fullCommand);
  if (forceFull) return full('TURBO_FULL=1');
  if (!marker) return full('no previous full green run');
  if (!changed.length && !outside.length) return { mode: 'skip', reason: marker.fullSha === head ? 'already fully green at HEAD' : 'no file changes since the last full green run', groups: [] };
  // Every phase ends with a full run: once all plans of the active phase have summaries,
  // the last post-merge gate and GSD's regression gate see the whole suite (spec §4.7).
  if (phaseEnd && changed.some((f) => !DOC_RE.test(f))) return full(`phase ${phaseEnd.phase} end: every plan has a summary`);
  // names git would C-quote (a control character, `"` or `\`): logs and runner globs mangle them
  const unusual = [...changed, ...allFiles].find((f) => /["\\\x00-\x1f\x7f]/.test(f));
  if (unusual) return full(`unusual file name: ${JSON.stringify(unusual).replace(/\x7f/g, '\\u007f')}`);
  if (changed.some((f) => CONFIG_RE.test(f))) return full('dependency or config file changed');
  if (marker.targetedSince >= maxTargeted) return full(`${marker.targetedSince} targeted run(s) since the last full run (max_targeted ${maxTargeted})`);
  const off = targetingOff({ packages, fullCommand, runnerConfig, dir, alone });
  if (off) return full(off);
  const root = packages.find((p) => p.dir === '');
  const k = classifyScript(root.testScript);
  // Targeted runs use the root runner only, so every changed file and selected test must be governed by the root.
  if (changed.some((f) => inNestedPackage(f, packages))) return full('changes in a nested package');
  // the config decides which files are tests: the runner is asked. A file given alone is one the runner itself named red
  const own = k.kind === 'node-test' ? null : OWN_TESTS_RE.exec(runnerConfig)?.[1] ?? null;
  const names = own && !alone ? listed?.() ?? { why: '' } : null;
  if (names && !(names instanceof Set)) return full(`${k.kind} config sets ${own}${names.why ? `, and ${names.why}` : ''}`);

  const candidates = [...new Set([...testFiles, ...sourceFiles])];
  const tracked = new Set([...candidates, ...(names ?? [])]);
  const { to, support } = alone ? { support: () => false } : links ?? linksOf({ files: candidates, all: [...new Set([...candidates, ...allFiles])], packages, readFile });
  const covers = names || alone ? null : coveredBy(root.testScript, k.kind, at);
  const inScript = (f) => !covers || covers(f);
  // a test by name is one the root runner runs as a test when given the file
  const byDefault = { 'node-test': isRunnableTest, jest: (f) => JEST_RE.test(f), vitest: (f) => NAMED_TEST_RE.test(f) }[k.kind];
  const byName = names ? (f) => names.has(f) : own ? () => true : (f) => byDefault(f) && inScript(f);
  // selection reads jest's testMatch widely (jest 30); the gate below reads it narrowly (jest 29)
  const selectByName = k.kind === 'jest' && !names ? (f) => JEST_WIDE_RE.test(f) && inScript(f) : byName;
  const runnable = (f) => tracked.has(f) && (selectByName(f) || (!names && isTestFile(f) && inScript(f) && !support(f)));
  // a test this script does not run: another runner's, or one the config leaves out (test-utils.js is a test to node alone)
  const elsewhere = (f) => NAMED_TEST_RE.test(f) && !(names ? names.has(f) : inScript(f));
  // node --test passes a file without tests, so run alone a fixture or a helper proves nothing
  // (jest and vitest fail such a file)
  const proves = (f) => k.kind !== 'node-test' || NAMED_TEST_RE.test(f) || NODE_TEST_RE.test(readFile(f) ?? '');
  // files a carried prefix flag loads for every test file (--import=, --require=, --env-file=, ...)
  const flagFiles = (k.prefix ?? []).filter((t) => t.includes('='))
    .map((t) => [t.slice(0, t.indexOf('=')), path.posix.normalize(t.slice(t.indexOf('=') + 1)).replace(/^\.\//, '')]);
  const loadedByFlag = (c, reached) => {
    for (const [flag, file] of flagFiles) {
      const f = reached.find((x) => x === file || x.replace(JS_EXT_RE, '') === file);
      if (f) return f === c ? `${c} is loaded by ${flag}` : `${c} reaches ${f}, loaded by ${flag}`;
    }
    return null;
  };
  const setup = alone || k.kind === 'node-test' ? [] : setupOf(runnerConfig, candidates);
  const beforeAll = (c, reached) => {
    const f = reached.find((x) => setup.includes(x));
    return f ? `${c}${f === c ? '' : ` reaches ${f}, which`} is loaded before every test (${k.kind} config)` : null;
  };
  const tests = new Set();
  for (const c of changed) {
    const { proves: byPath, all } = alone ? { proves: new Set([c]), all: new Set([c]) } : to(c);
    const reached = [...all];
    const flagged = loadedByFlag(c, reached) ?? beforeAll(c, [...byPath]);
    if (flagged) return full(flagged);
    const hit = reached.filter(runnable);
    // a changed file must reach a test that proves something, by a path: itself only when it is a test by name. Not a document;
    // not a test that was removed, or that this script does not run, when nothing else leads to it
    const leaf = !alone && NAMED_TEST_RE.test(c) && byPath.size === 1 && (gone(c) || elsewhere(c));
    if (!hit.some((t) => byPath.has(t) && (t !== c || byName(c)) && proves(t)) && !isDoc(c) && !leaf) return full(`no related test for ${c}`);
    // test.import_graph: once the mention rule targets the file, the tests whose recorded graph loads it
    // (through other modules or import aliases) join them. The graph never turns a full run into a targeted
    // one: a child process, a worker or a file read is missing from it.
    if (graph && k.kind === 'node-test' && JS_EXT_RE.test(c)) {
      for (const t of testsLoading(graph, c).filter(runnable)) if (!hit.includes(t)) hit.push(t);
    }
    for (const t of hit) tests.add(t);
  }
  // v0.13.2 (H6-7: one file of a nested package that held '.planning' made every merge run its whole suite, for the slice's own
  // SUMMARY; and one test that read a file of another package did the same for every change of that file): the tests of this
  // package that a file changed elsewhere leads to run, by the same rules as for a file of its own
  for (const o of outside) {
    const flagged = loadedByFlag(o.file, o.reached) ?? (o.doc ? null : beforeAll(o.file, o.reached));
    if (flagged) return full(flagged);
    const hit = o.reached.filter(runnable);
    if (o.reached.every(elsewhere)) continue;
    if (!o.doc && !hit.some(proves)) return full(`${o.by} reaches ${o.file}, changed outside this entry`);
    for (const t of hit) tests.add(t);
  }

  // (a file the runner's own list or default names leave out would find nothing in its command line, and nobody would hear)
  const runs = (t) => (k.kind === 'node-test' ? isRunnableTest(t) || proves(t) : names ? names.has(t) : Boolean(own) || byDefault(t));
  const alien = always.filter((t) => !runs(t));
  const named = always.filter(runs);
  const long = leaveOut ? [...tests].filter((t) => leaveOut(t) && !changed.includes(t) && !named.includes(t)).sort() : [];
  if (later) for (const t of long) tests.delete(t);
  const more = { ...(alien.length ? { alien } : {}), ...(long.length ? (later ? { left: long } : { kept: true }) : {}) };
  for (const t of named) tests.add(t);
  const files = [...tests].sort();
  if (!files.length && more.left) return { mode: 'skip', reason: `the change reaches ${long.length} test file(s), every one ${ALL_LEFT}`, groups: [], ...more };
  for (const t of files) {
    if (inNestedPackage(t, packages)) return full(`${t} is in a nested package`);
    if (k.kind !== 'node-test') {
      // jest matches __tests__/** and *.test.*/*.spec.* by default; vitest only *.test.*/*.spec.*
      if (!names && !own && !byDefault(t)) return full(`${t} is outside the ${k.kind} default test match`);
    } else if (GLOB_RE.test(t)) {
      return full(`${t} has glob characters node --test would expand`);
    } else if (!isRunnableTest(t) && !proves(t)) {
      return full(`${t} is a test only by directory and does not import node:test`);
    }
  }
  const groups = () => {
    if (k.kind === 'node-test') {
      const args = [...k.prefix, '--test'];
      return parts(files, WORDS_MAX.node - args.join(' ').length - process.execPath.length).map((some) => ({ cwd: '', cmd: process.execPath, args: [...args, ...some], shell: false }));
    }
    // a run that finds none of the files is no green, whatever the config says; coverage is no matter of a part of the tests.
    // The paths stay relative: vitest finds them so under any root, dir or project (2 to 5 tried), while a path with a colon in it
    // (C:/…) makes it print a line number behind every file
    const strict = own ? ['--passWithNoTests=false', ...(CHECKS_RE.test(runnerConfig) ? [k.kind === 'jest' ? '--coverage=false' : '--coverage.enabled=false'] : [])] : [];
    return bashGroups('', ['npx', '--no-install', ...(k.kind === 'jest' ? ['jest', ...strict, '--findRelatedTests'] : ['vitest', 'run', ...strict])], files);
  };
  // (the report's own words: «a warning when it is nearly all»)
  const of = files.length >= 16 && !alone ? [...tracked].filter(runnable).length : 0;
  if (of >= 20 && files.length >= of * 0.8) more.of = of;
  return { mode: 'targeted', reason: files.length ? `${files.length} related test file(s)${named.length ? `, ${named.length} of them of ${alwaysBy}` : ''}` : 'no test mentions the changed docs', groups: files.length ? groups() : [], ...more, ...(more.of ? { ran: files.length } : {}) };
}

// Why targeted runs are off for a package for good, whatever changes: its test.full, its test script or its runner's config
// (null: they are not). v0.13.2 (GitHub #58: 50 merges of one phase ran the whole suite, 264 minutes, and only the first line of
// each log said why): doctor and the build's log say it (lib/doctor.mjs, lib/build-queue.mjs).
export function targetingOff({ packages, fullCommand, runnerConfig = '', dir = '', alone = false }) {
  const root = packages.find((p) => p.dir === '');
  const rootScript = String(root?.testScript ?? '').trim();
  if (!PACKAGE_TEST.has(fullCommand) && fullCommand !== rootScript) return 'test.full is not the package test script';
  // The full command runs the root script, plus its pre/post hooks under npm and yarn v1.
  const k = classifyScript(rootScript);
  if (k.kind === 'pytest') return 'pytest projects run the full suite';
  if (k.kind === 'unknown') return `unknown test runner in ${dir || 'root'}`;
  if (root.hooks?.length) return `${dir ? `${dir}/package.json` : 'root package.json'} has a ${root.hooks.join('/')} script`;
  if (k.kind === 'node-test') return null;
  // a file alone: a coverage threshold is no matter (its run collects none), a type check and shared state are
  const word = alone ? SHARED_RE.exec(runnerConfig)?.[1] ?? (SWITCHED_ON_RE.test(runnerConfig) ? /\w*typecheck\w*/i.exec(runnerConfig)?.[0] : null) : wholeOnly(runnerConfig);
  return word ? `${k.kind} config sets ${word}` : null;
}

// --- test.full as a list of entries ------------------------------------------------------------

const within = (f, d) => d === '' || f === d || f.startsWith(`${d}/`);
const overlaps = (a, b) => within(a, b) || within(b, a);
// npm init's placeholder is no test script
const NPM_STUB_RE = /^echo\s+"Error: no test specified"\s*&&\s*exit 1$/;
export const realTestScript = (s) => typeof s === 'string' && s.trim() !== '' && !NPM_STUB_RE.test(s.trim());
// a package under a fixtures directory is test data, not a package of the project
const FIXTURE_DIR_RE = /(^|\/)(fixtures|__fixtures__)(\/|$)/;

const LOCKFILE_COMMANDS = [['pnpm-lock.yaml', 'pnpm test'], ['yarn.lock', 'yarn test'], ['package-lock.json', 'npm test']];

// The tracked files of the project (relative to it); none outside a git repository.
export function trackedFiles(root) {
  try { return gitZ(root, ['ls-files', '-z']).names; } catch { return []; }
}

// Nested packages: a package.json among `files` (project-relative) below the root, outside node_modules/ and
// fixtures directories, whose test script is a real one. `command` is its package manager's test command, from
// the nearest lockfile in or above its directory (`npm test` without one).
export function nestedTestPackages(root, files = trackedFiles(root)) {
  const command = (dir) => {
    for (let d = dir; ; d = path.posix.dirname(d)) {
      const hit = LOCKFILE_COMMANDS.find(([f]) => fs.existsSync(path.join(root, d, f)));
      if (hit) return hit[1];
      if (d === '.') return 'npm test';
    }
  };
  return files.filter((f) => f.endsWith('/package.json') && !f.split('/').includes('node_modules'))
    .map((f) => path.posix.dirname(f))
    .filter((dir) => !FIXTURE_DIR_RE.test(dir) && realTestScript(readJson(path.join(root, dir, 'package.json'), null)?.scripts?.test))
    .sort()
    .map((dir) => ({ dir, command: command(dir) }));
}

// Directories (project-relative, '' = the whole project) an entry's command may run test files from, or null
// when that cannot be told. Only a command that mirrors its package test script without hooks is read: the path
// arguments of `node --test` up to their first glob character (none: node's default patterns, the whole entry
// directory), and the directory jest or vitest searches unless their config says which files or roots they run.
function testRoots(e, pkg, unknown) {
  const script = String(pkg?.testScript ?? '').trim();
  if (!pkg || pkg.hooks?.length || (!PACKAGE_TEST.has(e.command) && e.command !== script)) return null;
  const k = classifyScript(script);
  if (k.kind === 'jest' || k.kind === 'vitest') return unknown() ? null : [e.dir];
  if (k.kind !== 'node-test') return null;
  const resolve = (p) => {
    if (path.posix.isAbsolute(p) || /^[A-Za-z]:/.test(p)) return null;
    const r = path.posix.normalize(path.posix.join(e.dir || '.', p || '.')).replace(/\/$/, '');
    return r === '..' || r.startsWith('../') ? null : r === '.' ? '' : r;
  };
  // a file a prefix flag loads (--import=, --require=) outside the entry is a file it runs
  for (const t of k.prefix) {
    const v = t.includes('=') ? resolve(t.slice(t.indexOf('=') + 1)) : '';
    if (v === null || (t.includes('=') && !within(v, e.dir))) return null;
  }
  const words = script.split(/\s+/);
  const args = words.slice(words.indexOf('--test') + 1).map((a) => a.replace(/^['"]+|['"]+$/g, ''));
  if (!args.length) return [e.dir];
  const roots = [];
  for (const a of args) {
    const g = a.search(GLOB_RE);
    const r = resolve(g < 0 ? a : a.slice(0, a.lastIndexOf('/', g) + 1));
    if (r === null) return null;
    roots.push(r);
  }
  return roots;
}

// One plan per test.full entry ({ dir, command }, dir '' for the root), each made by planRun relative to the
// entry's directory and run there. A file belongs to the entry with the deepest directory containing it; the
// root entry takes the rest. `markers[dir]`: the entry's last full green run; `windows[dir]`: every project file
// changed since then ({ changed, outside, bad }), absent when the entry has no usable marker. Paths are
// project-relative. A change that is not the entry's own makes the entry run full when nobody can say which of its tests
// it concerns: a dependency or config file anywhere, a file of another entry the entry's command may also run. A file the
// entry's files lead to (by a path or a package's name, through files of any entry) runs the entry's tests among them
// (planRun's `outside`). The links are read once, over the whole project (linksOf); the import graph is the root entry's.
// `pinned` (Map: file -> the setting that names it, test.lists or test.merge_always): test files each entry's targeted run
// holds as well, whichever entry's files changed: such a test compares the tree with a list, or starts a built program, so
// nothing it names tells that a new file concerns it. An entry with nothing of its own to run runs them alone (pinnedOnly: not
// counted toward test.max_targeted). `leaveOut`, `later`: planRun's, by project-relative paths, as `left` in the plans is.
// `listTests(entry, kind)`: the test files the entry's runner names, relative to its directory (listRunnerTests); `at`: the
// project's absolute directory.
export function planEntries({ entries, markers = {}, windows = {}, allFiles = [], packages = [], readFile, head, maxTargeted = DEFAULTS.test.max_targeted, phaseEnd = null, graph = null, trackedBad = false, pinned = new Map(), leaveOut = null, later = false, listTests = null, at = '' }) {
  const deepest = (list, f) => list.reduce((o, x) => (within(f, x.dir) && (!o || x.dir.length > o.dir.length) ? x : o), null);
  const known = new Set(allFiles);
  let links = null;
  const project = () => {
    links ??= linksOf({ files: allFiles.filter((f) => (isTestFile(f) || LINKING_RE.test(f)) && !f.includes('node_modules/')), all: allFiles, packages, readFile });
    return links;
  };
  const changedAll = [...new Set(Object.values(windows).flatMap((w) => w?.changed ?? []))];
  const warnings = packages
    .filter((p) => p.dir && !FIXTURE_DIR_RE.test(p.dir) && realTestScript(p.testScript) && !entries.some((e) => e.dir === p.dir) && changedAll.some((f) => within(f, p.dir)))
    .map((p) => `changes in nested package ${p.dir}, which has its own test script that test.full does not run`);
  const settings = (files) => [...new Set(files.map((f) => pinned.get(f)))];
  const notRun = (files, why) => { for (const key of settings(files)) warnings.push(`${key} names ${files.filter((f) => pinned.get(f) === key).join(', ')}, which ${why}: not run`); };
  if (changedAll.length) {
    notRun([...pinned.keys()].filter((f) => !known.has(f)), 'git does not track');
    notRun([...pinned.keys()].filter((f) => known.has(f) && !deepest(entries, f)), 'is in no directory of test.full');
  }
  const plans = entries.map((entry) => ({ entry, plan: planEntry(entry) })); // may add a warning
  return { plans, warnings };

  function planEntry(e) {
    const full = (reason) => fullPlan(reason, e.command, e.dir);
    const m = markers[e.dir] ?? null;
    const w = m ? windows[e.dir] : null;
    // a record without a command is an older marker's: it still counts
    if (typeof m?.command === 'string' && m.command !== e.command) return full('test.full command changed since its last full green run');
    if (w?.outside) return full('changes outside the project root');
    if (w?.bad || trackedBad) return full('a file name is not valid UTF-8');
    if (!w) return full('no previous full green run');
    if (!w.changed.length) return { mode: 'skip', reason: m.fullSha === head ? 'already fully green at HEAD' : 'no file changes since the last full green run', groups: [] };
    if (phaseEnd && w.changed.some((f) => !DOC_RE.test(f))) return full(`phase ${phaseEnd.phase} end: every plan has a summary`);
    // anywhere: another entry may load a package's code (its "type", its dependencies, a tsconfig it extends)
    const config = w.changed.find((c) => CONFIG_RE.test(c) && deepest(entries, c) !== e);
    if (config && !w.changed.some((c) => CONFIG_RE.test(c) && deepest(entries, c) === e)) return full(`dependency or config file changed: ${config}`);
    const abs = (f) => (e.dir ? `${e.dir}/${f}` : f);
    const rel = (f) => (e.dir ? f.slice(e.dir.length + 1) : f);
    const mine = allFiles.filter((f) => within(f, e.dir));
    const pkgs = packagesIn(e, packages, known);
    const runnerConfig = runnerConfigOf(e, packages, allFiles, readFile);
    const kind = classifyScript(pkgs.find((p) => p.dir === '')?.testScript).kind;
    let names; // asked once: it starts the runner
    const listed = () => {
      names ??= listTests ? listTests(e, kind) : { why: '' };
      return names;
    };
    const roots = testRoots(e, packages.find((p) => p.dir === e.dir), () => OWN_TESTS_RE.test(runnerConfig) && !(listed() instanceof Set));
    const reaches = (d) => roots === null || roots.some((r) => overlaps(r, d.dir));
    // what the entry's command runs: its own files, and those of a nested entry it may reach
    const scope = mine.filter((f) => { const o = deepest(entries, f); return o === e || reaches(o); });
    const inScope = new Set(scope);
    const owned = w.changed.filter((f) => deepest(entries, f) === e);
    const outside = [];
    for (const c of w.changed) {
      const o = deepest(entries, c);
      if (o === e) continue;
      if (!isDoc(c)) {
        if (within(c, e.dir) && reaches(o)) return full(`${c} changed in ${o.dir}, whose tests this command may also run`);
        if (!within(c, e.dir) && (roots === null || roots.some((r) => !within(r, e.dir)))) return full(`${c} changed outside ${e.dir}, where this command may also run tests`);
      }
      const reached = [...project().to(c).all].filter((f) => f !== c && inScope.has(f));
      if (reached.length && (!isDoc(c) || reached.some(isTestFile))) outside.push({ file: c, by: reached[0], reached: reached.map(rel), doc: isDoc(c) });
    }
    const always = [...pinned.keys()].filter((f) => known.has(f) && deepest(entries, f) === e);
    const alwaysBy = settings(always).join(' and ');
    const noTest = (files) => notRun(files, `${kind === 'node-test' ? 'node --test' : kind} does not run as a test`);
    let plan = { mode: 'skip', reason: 'no changes that concern this entry since its last full green run', groups: [] };
    if (owned.length || outside.length) {
      const files = scope.map(rel);
      const inside = (set) => new Set([...set].filter((f) => within(f, e.dir)).map(rel));
      plan = planRun({
        changed: owned.map(rel), packages: pkgs, readFile: (f) => readFile(abs(f)), marker: m, head, forceFull: false,
        fullCommand: e.command, maxTargeted, runnerConfig, graph: e.dir ? null : graph, dir: e.dir, allFiles: mine.map(rel),
        testFiles: files.filter(isTestFile), sourceFiles: files.filter((f) => SOURCE_RE.test(f) && !f.includes('node_modules/')),
        // the links of the whole project, seen from the entry: a test that reaches its file through files outside it counts
        links: {
          to: (c) => {
            const { proves, all } = project().to(abs(c));
            return { proves: inside(proves), all: all === proves ? inside(proves) : inside(all) };
          },
          support: (f) => project().support(abs(f)),
        },
        always: always.map(rel), alwaysBy, leaveOut: leaveOut && ((f) => leaveOut(abs(f))), later, outside, gone: (f) => !known.has(abs(f)), listed, at: at && e.dir ? `${at}/${e.dir}` : at,
      });
      if (plan.mode === 'full') return full(plan.reason);
      noTest((plan.alien ?? []).map(abs));
      if (plan.left) plan.left = plan.left.map(abs);
      else if (!owned.length && !plan.groups.length) plan = { mode: 'skip', reason: 'no changes that concern this entry since its last full green run', groups: [] };
    } else if (always.length) {
      const own = ['jest', 'vitest'].includes(kind) && OWN_TESTS_RE.test(runnerConfig) ? listed() : null;
      const only = always.filter((f) => !(own instanceof Set) || own.has(rel(f)));
      noTest(always.filter((f) => !only.includes(f)));
      const alone = only.length ? planOnly({ entries, only, allFiles, packages, readFile, head }) : null;
      if (alone?.refused) warnings.push(`the tests of ${alwaysBy} cannot run alone, only in a full run: ${alone.refused}`);
      else if (alone) plan = { ...alone.plans[0].plan, reason: `${only.length} test file(s) of ${settings(only).join(' and ')}`, pinnedOnly: true };
    }
    return { ...plan, groups: plan.groups.map((g) => ({ ...g, cwd: e.dir })) };
  }
}

// The packages in an entry's directory, relative to it: its own is the one with dir ''
function packagesIn(e, packages, known) {
  const pkgs = packages.filter((p) => within(p.dir, e.dir)).map((p) => ({ ...p, dir: e.dir ? p.dir.slice(e.dir.length + 1) : p.dir }));
  if (!pkgs.length) pkgs.push({ dir: '', testScript: known.has(path.posix.join(e.dir, 'pyproject.toml')) ? 'pytest' : '', hooks: [] });
  return pkgs;
}

// The text of an entry's jest or vitest config: package.json's "jest", the config files beside it, and the files of the project
// these import by a relative path (v0.13.2: a config that keeps its projects in a file of its own read as one that sets none),
// without their comments. A vitest.workspace file stands for the word it is.
function runnerConfigOf(e, packages, allFiles, readFile) {
  const known = new Set(allFiles);
  const rel = (f) => (e.dir ? f.slice(e.dir.length + 1) : f);
  const files = new Set(allFiles.filter((f) => within(f, e.dir) && RUNNER_CONFIG_FILE_RE.test(rel(f))));
  const jest = packages.find((p) => p.dir === e.dir)?.jest;
  const out = [jest === undefined ? '' : JSON.stringify(jest)];
  for (const f of files) {
    const src = readFile(f) ?? '';
    out.push(SOURCE_RE.test(f) ? stringsOf(src).code : src, /(?:^|\/)vitest\.(?:workspace|projects)\./.test(f) ? 'workspace' : '');
    if (files.size > 20) continue;
    for (const [, p] of src.matchAll(/(?:\bfrom|\bimport|\brequire\s*\(|\bimport\s*\()\s*['"`](\.\.?\/[^'"`\n]+)['"`]/g)) {
      const to = path.posix.normalize(path.posix.join(path.posix.dirname(f), p));
      const hit = [to, ...['.ts', '.mts', '.js', '.mjs', '.cjs', '.json', '/index.ts', '/index.js'].map((x) => to + x), to.replace(/\.js$/, '.ts')].find((x) => known.has(x));
      if (hit) files.add(hit);
    }
  }
  return out.join('\n');
}

// v0.13.2 (GitHub #58): the test files a jest or vitest entry runs, asked of the runner itself, where its config decides that
// (projects, include, exclude, dir, testMatch, …). -> a Set of paths relative to the entry, or { why } it cannot say.
const LIST_TESTS = { jest: 'jest --listTests --json', vitest: 'vitest list --filesOnly --json' };
export function listRunnerTests(dir, kind, { bash, env = process.env, timeoutMs = 120000 } = {}) {
  const command = LIST_TESTS[kind];
  const cannot = (what) => ({ why: `\`${command}\` could not say which files are its tests (${what})` });
  if (!bash) return cannot('no bash was found');
  try {
    const out = execFileSync(bash, ['-c', `npx --no-install ${command}`], { cwd: dir, env, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 });
    const list = JSON.parse(out.slice(out.search(/^\[/m))); // a config may print lines of its own first
    const real = fs.realpathSync.native(dir);
    const names = new Set(list.map((x) => {
      const file = path.resolve(dir, typeof x === 'string' ? x : x.file);
      return [dir, real].map((d) => path.relative(d, file).split(path.sep).join('/')).find((f) => !f.startsWith('../') && !path.isAbsolute(f)) ?? null;
    }));
    return names.has(null) ? cannot('some lie outside its directory') : names;
  } catch (err) {
    return cannot(err.code === 'ETIMEDOUT' ? 'it took too long' : err instanceof SyntaxError || err instanceof TypeError ? 'its answer cannot be read' : `exit code ${err.status ?? err.code}`);
  }
}

// One trailing newline off, nothing else: a path may begin or end with a space.
const git = (root, args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).replace(/\r?\n$/, '');

// NUL-separated git output (-z), verbatim: no trimming, no quoting. A name that is not valid UTF-8
// cannot be matched against the working tree, so it is only reported (`bad`) and the run goes full.
export function splitZ(buf) {
  const names = [];
  let bad = false;
  for (let start = 0; start < buf.length;) {
    let end = buf.indexOf(0, start);
    if (end < 0) end = buf.length;
    const part = buf.subarray(start, end);
    if (part.length) {
      if (isUtf8(part)) names.push(part.toString('utf8'));
      else bad = true;
    }
    start = end + 1;
  }
  return { names, bad };
}
const gitZ = (root, args) => splitZ(execFileSync('git', args, { cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 256 * 1024 * 1024 }));

// A nested `node --test` that inherits NODE_TEST_CONTEXT skips every file and exits 0. TURBO_FULL_LATER is said of this run
// alone: a test that starts turbo itself knows of no full run.
function childEnv() {
  const env = outsideEnv();
  delete env.NODE_TEST_CONTEXT;
  delete env.TURBO_PHASE_BASE; // turbo's own word to this run (nothingToRun)
  delete env.TURBO_FULL_LATER;
  delete env[JOIN_ENV];
  return env;
}

// via (#64): who starts it instead (lib/win-job.mjs joinRun)
function spawnWait(cmd, args, { onChild = null, via = null, ...opts }) {
  if (via) return via(cmd, args, { cwd: opts.cwd, env: opts.env, shell: opts.shell });
  return new Promise((resolve) => {
    const o = { ...opts, windowsHide: true };
    const child = args ? spawn(cmd, args, o) : spawn(cmd, o);
    onChild?.(child);
    child.on('error', (error) => resolve({ error })); // fires before 'close' on a failed spawn
    child.on('close', (code) => resolve({ code: code ?? 1 }));
  });
}

function exitCode(r, cmd) {
  if (!r.error) return r.code;
  process.stderr.write(`[turbo-test] cannot run ${cmd}: ${r.error.code || r.error.message}\n`);
  return 1;
}

// v0.11.7 (#27): bash as lib/which.mjs resolveBash names it (`sh`; on Windows Git Bash, never WSL's launcher). Without
// a spawn: ENOENT when it names none; with only WSL's launcher found, the refusal (a fault of this machine to the build).
// #26: with timeoutMs, under lib/tree-timeout.mjs, which ends the whole process tree at the limit (exit 124).
const TREE_TIMEOUT = fileURLToPath(new URL('./tree-timeout.mjs', import.meta.url));
export function spawnBash(sh, args, { timeoutMs = 0, ...opts } = {}) {
  if (sh.wsl) return Promise.resolve({ error: { message: wslOnly(sh.wsl) } });
  if (!sh.bash) return Promise.resolve({ error: { code: 'ENOENT' } });
  return timeoutMs ? spawnWait(process.execPath, [TREE_TIMEOUT, String(Math.ceil(timeoutMs)), sh.bash, ...args], opts) : spawnWait(sh.bash, args, opts);
}

// #26: lanes.preflight (lib/lane-env.mjs runPreflight) in cwd, each step through bash -c as test.full runs (never a bash
// from inside `exclude`), under the time left, its output appended to logFile below a line naming label and the step,
// and its end below it. exec (tests): runs a step instead of bash -> { code } | { error }. loop: runPreflight's now,
// sleep, pollMs and once.
export async function preflight(pf, { cwd, env = childEnv(), logFile, label, exclude = [cwd], bashFrom = {}, exec = null, ...loop }) {
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  // the run's block goes to a file of its own first, then onto logFile whole: Git Bash cannot write through a handle
  // opened for appending (Windows), and runs in several slots at once never interleave
  const part = `${logFile}.${process.pid}-${Date.now()}.part`;
  const fd = fs.openSync(part, 'w');
  try {
    const sh = exec ? null : resolveBash({ env, exclude, ...bashFrom });
    const step = async (name, command, timeoutMs) => {
      fs.writeSync(fd, `--- ${new Date().toISOString()} ${label}: lanes.preflight.${name}\n`);
      const r = await (exec ? exec(name, command, timeoutMs) : spawnBash(sh, ['-c', command], { cwd, env, stdio: ['ignore', fd, fd], timeoutMs }));
      fs.writeSync(fd, `--- ${r.error ? `could not start: ${r.error.code || r.error.message}` : `exit code ${r.code}`}\n`);
      return r;
    };
    return await runPreflight(pf, { step, ...loop });
  } finally {
    fs.closeSync(fd);
    try {
      fs.appendFileSync(logFile, fs.readFileSync(part));
    } finally {
      fs.rmSync(part, { force: true });
    }
  }
}

// GSD runs workflow.test_command through bash -c, so the preserved test.full may use bash syntax.
async function runFull(cmd, opts, log, sh) {
  let r = await spawnBash(sh, ['-c', cmd], opts);
  if (r.error?.code === 'ENOENT') {
    log('bash not found, using system shell');
    r = await spawnWait(cmd, null, { ...opts, shell: true });
  }
  return exitCode(r, cmd);
}

// test.lists: a pinned list's refresh command in root's directory dir, as test.full runs there: through bash -c (never a
// bash from inside the project), with the slot's lanes.env values, no window, and its whole process tree ended at
// timeoutMs (exit 124). Its output goes to logFile. onChild(child): told of the process once it is spawned, so that a
// build that dies meanwhile leaves its pid to the next. -> { code } | { error }
export async function runRefresh(command, { root, dir = '', timeoutMs, logFile, bashFrom = {}, onChild = null }) {
  const env = childEnv();
  const fd = fs.openSync(logFile, 'w');
  try {
    return await spawnBash(resolveBash({ env, exclude: [root], ...bashFrom }), ['-c', command], { cwd: path.join(root, dir), env: { ...env, ...slotEnv(loadConfig(root), root).env }, stdio: ['ignore', fd, fd], timeoutMs, onChild });
  } finally {
    fs.closeSync(fd);
  }
}

const validMarker = (m) => (SHA_RE.test(m?.fullSha) && Number.isInteger(m.targetedSince) && m.targetedSince >= 0 ? m : null);

// The recorded graph counts only for the full run the marker names.
function storedGraph(cfg, file, marker) {
  if (cfg.test?.import_graph !== true || !file || !marker) return null;
  const g = readJson(file, null);
  return g && g.fullSha === marker.fullSha && g.tests && typeof g.tests === 'object' ? g : null;
}

// The files changed between a full green run and HEAD (or between `from` and `to`): whole-repo paths (no
// --relative), so a change outside the project root is seen. null when git cannot diff (the commit is gone).
function diffWindow(root, prefix, from, to = 'HEAD') {
  try {
    const diff = gitZ(root, ['diff', '--name-only', '--no-renames', '--no-relative', '-z', from, to]);
    const w = { changed: [], outside: false, bad: diff.bad };
    for (const f of diff.names) {
      if (f.startsWith(prefix)) w.changed.push(f.slice(prefix.length));
      else w.outside = true;
    }
    return w;
  } catch {
    return null;
  }
}

// The marker after a green run: the root entry's record at the top level (the format of a single test.full
// command, so an older marker reads as the root's), the nested entries' under `entries`. A record names the
// command its full run ran; a targeted run keeps what the record had (an older record has no command).
// `count: false` (a --merge run): a targeted run does not count either. An entry skipped before it ever ran (nothingToRun)
// has no record to keep, and gets none.
function nextMarker(plans, markers, head, { count = true } = {}) {
  const record = ({ entry, plan }) => {
    const m = markers[entry.dir];
    if (plan.mode === 'full') return { fullSha: head, targetedSince: 0, command: entry.command };
    if (!m) return null;
    const kept = { fullSha: m.fullSha, targetedSince: m.targetedSince + (count && plan.mode === 'targeted' && !plan.pinnedOnly ? 1 : 0) };
    return typeof m.command === 'string' ? { ...kept, command: m.command } : kept;
  };
  const top = plans.find(({ entry }) => !entry.dir);
  const nested = plans.filter(({ entry }) => entry.dir).map((p) => [p.entry.dir, record(p)]).filter(([, r]) => r);
  return { ...(top ? record(top) : {}), ...(nested.length ? { entries: Object.fromEntries(nested) } : {}) };
}

const entryLabel = (e) => e.dir || '(root)';
// Review 2 of 0.11.10: the name each entry's plan line carries as runTestChanged prints it ('' for the one root entry of
// a single test.full, whose lines carry none), in the entries' order; lib/build-queue.mjs fullRun reads a log by them.
export const planLabels = (entries) => (entries.length === 1 && entries[0].dir === '' ? [''] : entries.map(entryLabel));

// v0.13.2 (GitHub #58, RR-5 of the read of 0.13.1): what a build says of a run's plan lines, once each: why every test of an
// entry ran where only those a change reaches should, and why none ran. Both stood in that run's own log alone: 50 full runs of a
// phase, or a whole phase whose merges were green with no test run, and nobody was told. labels: planLabels; after: what ran
// before (a merge, the fixes). -> [{ key: the same for the same reason, line }]
const FOR_GOOD = /^(?:test\.full is not |pytest projects |unknown test runner |\S+ config sets )|package\.json has a /;
export function planNotes(text, labels, after) {
  const names = labels.filter(Boolean).map(escRe);
  const re = new RegExp(`^\\[turbo-test\\] (?:merge [0-9a-f]+: )?${names.length ? `(${names.join('|')}): ` : '()'}(full|skip|${NEARLY.trim().slice(0, -1)}): (.+)$`);
  return String(text ?? '').split(/\r?\n/).flatMap((l) => {
    const lost = /^\[turbo-test\] (warn: (?:the tests of .*)?test\.merge_always (?:names|cannot) .+)$/.exec(l.trim())?.[1];
    if (lost) return [{ key: lost, line: lost }];
    const [, label, mode, why] = re.exec(l.trim()) ?? [];
    const where = label ? ` in ${label}` : '';
    if (`${mode}: ` === NEARLY) return [{ key: `nearly ${label}`, line: `nearly every test${where} ran after ${after}: the change reaches ${why}; long ones can wait for the phase's full run (test.merge_skip)` }];
    if (mode === 'skip' && why.endsWith(ALL_LEFT)) return [{ key: `left ${label}`, line: `no test${where} ran after ${after}: ${why}` }];
    if (mode === 'skip') return /has nothing to run$/.test(why) ? [{ key: `none ${label} ${why}`, line: `warn: no test ran after ${after}${where}: ${why}` }] : [];
    if (mode !== 'full' || why === 'TURBO_FULL=1' || why === 'no previous full green run') return []; // asked for, or the first run of a checkout
    // a file's name is another one each time: the kind of reason is told once
    const key = `full ${label} ${why.replace(/\S*[/.]\S*/g, '…').replace(/\d+/g, '#')}`;
    return [{ key, line: FOR_GOOD.test(why) ? `warn: targeted tests are off${where}, so every merge runs all of its tests: ${why}` : `every test${where} ran after ${after}, not only those the change reaches: ${why}` }];
  });
}
// (turbo-run doctor) the entries of test.full where targeted tests are off for good, and why. files: what git tracks.
// -> [{ label, why }]
export function targetingOffIn(root, entries, files) {
  const { all, packages, readFile } = projectFiles(root, { names: files, bad: false });
  const known = new Set(all);
  return entries.flatMap((e) => {
    const pkgs = packagesIn(e, packages, known);
    // nothing to test yet: no word about it
    if (PACKAGE_TEST.has(e.command) && !realTestScript(pkgs.find((p) => p.dir === '')?.testScript)) return [];
    const why = targetingOff({ packages: pkgs, fullCommand: e.command, runnerConfig: runnerConfigOf(e, packages, all, readFile), dir: e.dir });
    return why ? [{ label: entryLabel(e), why }] : [];
  });
}

// Stage 6 L2 (spec §5.3): inside a lean phase's turbo-phase run, before its final-gate (leanDeferral), a full run is a
// skip with a note: the phase's one full run is final-gate's TURBO_FULL=1, plus CI. Targeted runs and skips pass through.
export function applyLean(plans, deferral) {
  if (!deferral) return plans;
  return plans.map((p) => (p.plan.mode === 'full'
    ? { ...p, plan: { mode: 'skip', reason: `lean: no full run before final-gate of phase ${deferral.phase} (${p.plan.reason})`, groups: [] } }
    : p));
}

// --merge <arg>: the full sha of a merge commit (two parents or more) reachable from HEAD; null for anything else.
function mergeOnBranch(root, arg) {
  if (typeof arg !== 'string' || !arg || arg.startsWith('-')) return null;
  try {
    const sha = git(root, ['rev-parse', '--verify', '--quiet', `${arg}^{commit}`]);
    if (git(root, ['rev-list', '--parents', '-n', '1', sha]).split(/\s+/).length < 3) return null;
    git(root, ['merge-base', '--is-ancestor', sha, 'HEAD']);
    return sha;
  } catch {
    return null;
  }
}

// The project's tracked files (`git ls-files`, verbatim: { names, bad } and the names), its package.json files and a
// cached reader, every path relative to the project root.
function projectFiles(root, tracked = gitZ(root, ['ls-files', '-z'])) {
  const all = tracked.names;
  const packages = all.filter((f) => path.posix.basename(f) === 'package.json' && !f.includes('node_modules/'))
    .map((f) => {
      const pkg = readJson(path.join(root, f), {});
      const s = pkg?.scripts;
      const scripts = s && typeof s === 'object' ? s : {};
      const hooks = ['pretest', 'posttest'].filter((h) => Object.hasOwn(scripts, h));
      const dir = path.posix.dirname(f) === '.' ? '' : path.posix.dirname(f);
      return { dir, testScript: scripts.test || '', hooks, main: typeof pkg?.main === 'string' ? pkg.main : '', name: typeof pkg?.name === 'string' ? pkg.name : '', jest: pkg?.jest, deps: ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'].flatMap((k) => Object.entries(pkg?.[k] ?? {})).filter(([, v]) => !OWN_CODE_RE.test(v)).map(([d]) => d) };
    });
  const cache = new Map();
  const readFile = (f) => {
    if (!cache.has(f)) {
      let s = '';
      try { s = fs.readFileSync(path.join(root, f), 'utf8'); } catch { /* deleted or unreadable */ }
      cache.set(f, s);
    }
    return cache.get(f);
  };
  return { tracked, all, packages, readFile };
}

// Which files an entry's command runs as tests: a predicate over paths from its folder. By the paths the command names (coveredBy),
// else by the runner's own names (node's: a test's name, or anything in a folder named test); what cannot be told counts as run.
const NODE_DEFAULT = (f) => isRunnableTest(f) || /(^|\/)test\//.test(f);
function runBy(command, kind, config, at) {
  if (kind === 'node-test' && /--test$/.test(command.trim())) return NODE_DEFAULT;
  const named = coveredBy(command, kind, at) ?? (() => true);
  if (kind === 'node-test' || OWN_TESTS_RE.test(config)) return named;
  const byName = kind === 'jest' ? JEST_WIDE_RE : NAMED_TEST_RE;
  return (f) => byName.test(f) && named(f);
}
// The tests that may read the project's planning files: the test itself, or a file it loads by a relative path or names (a
// script it starts: 'scripts/budget.js', path.join(dir, 'budget.js')), through any number of files, holds a string that
// names .planning, asks git for every file (ls-files, ls-tree), or takes every .md file (a glob, a regular expression); or
// the test itself searches with git grep, runs a package script or walks a tree (readdir, recursive). For a run left out
// because only planning files changed around the same code (lib/build.mjs): these tests still run. The rule of a targeted
// run (relatedTests) is no use here: it follows a file's bare name, and STATE or ROADMAP reaches half a suite. Nor is every
// use of child_process or readdir anywhere: measured on one project, 490 of its 576 tests load such a file, 31 read a
// planning file. Not seen: a test that walks the tree with a function of its own. -> Set of files | null when an entry is
// run by a command this module cannot read (another runner, a pre or post script, a file of another name than a test's) or
// by pytest (its imports are not followed): nobody can say then what it reads
// v0.13.6 (a live run: a script beside the tests, which the package's own command never runs, could not run alone, so all tests ran a
// second time): only a file some entry's command runs (runBy). alone: the ones to run by themselves: a file that is a test only by its
// folder and that a test loads by a path (a helper under test/, which `node --test` starts too) is left to that test, one of these too.
// (gaps are bounded: an open end made a made-up line of 1 MB take a minute, and every test that loads the file reads it)
const PLANNING_WORD = /(['"`])[^'"`\n]*(?:\.planning|\bls-files|\bls-tree)\b[^'"`\n]{0,300}\1|`[^`\n]{0,300}\.planning\b|(['"`])(?:[^'"`\n]*\*)?\.md\2|\\\.md\b|\\\.\([^)\n]{0,200}\bmd\b|\{[\w,.-]{0,200}\bmd\b[\w,.-]{0,200}\}/;
const TREE_WORD = /(['"`])(?:grep|(?:npm|pnpm|yarn|npx)(?:\.cmd)?)\1|\bgit\s[^'"`\n]{0,200}\bgrep\b|['"`](?:npm|pnpm|yarn) (?:run|test)\b|\b(?:readdir|opendir)(?:Sync)?\([^;]{0,300}?\brecursive\s*:\s*true|['"`]\*\*\/\*['"`]/;
export function planningTests(root, config, { alone = false } = {}) {
  const { all, packages, readFile } = projectFiles(root);
  const run = []; // by entry: its folder, and whether its command runs a file of it
  for (const e of fullEntries(config?.test?.full, root)) {
    const pkg = packages.find((p) => p.dir === e.dir);
    const own = PACKAGE_TEST.has(e.command);
    const command = String((own ? pkg?.testScript : e.command) ?? '');
    if (!['node-test', 'jest', 'vitest'].includes(classifyScript(command).kind) || (own && pkg?.hooks.length)) return null;
    // a source file the command or the runner's configuration names, or a pattern of them, under a name no test has
    const words = command.split(/\s+/).map((w) => w.replace(/^['"]|['"]$/g, '')).filter((w) => !w.startsWith('-') && (SOURCE_RE.test(w) || w.includes('*')));
    if (words.some((w) => !isTestFile(path.posix.join(e.dir, w.replace(/^\.\//, '').replace(/\*+/g, 'x'))))) return null;
    if (pkg?.jest?.testMatch || pkg?.jest?.testRegex) return null;
    if (all.some((f) => path.posix.dirname(f) === (e.dir || '.') && /^(?:jest|vitest|vite)\.config\.[cm]?[jt]s(?:on)?$/.test(path.posix.basename(f)) && /\btest(?:Match|Regex)\b|\binclude\b/.test(readFile(f)))) return null;
    run.push({ dir: e.dir, runs: runBy(command, classifyScript(command).kind, runnerConfigOf(e, packages, all, readFile), path.posix.join(path.resolve(root).split(path.sep).join('/'), e.dir)) });
  }
  const isRun = (f) => run.some((e) => within(f, e.dir) && e.runs(e.dir ? f.slice(e.dir.length + 1) : f));
  const known = new Set(all);
  const named = new Map(); // a source file's bare name -> the files of that name
  for (const f of all) if (SOURCE_RE.test(f) && !f.includes('node_modules/')) named.set(path.posix.basename(f), [...(named.get(path.posix.basename(f)) ?? []), f]);
  const loads = (f) => [...String(readFile(f) ?? '').matchAll(/['"`](\.\.?(?:\/[^'"`\n]*)?)['"`]/g)].flatMap((m) => {
    const p = path.posix.normalize(path.posix.join(path.posix.dirname(f), m[1])).replace(/\/$/, '');
    return [p, ...['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.json', '/index.js', '/index.mjs', '/index.ts'].map((x) => p + x), p.replace(/\.[cm]?js$/, '.ts')].filter((x) => known.has(x));
  });
  // (a relative path too: relative to the directory a script is started in, not to the file)
  const names = (f) => [...String(readFile(f) ?? '').matchAll(/['"`]([^'"`\s]+\.[cm]?[jt]sx?)['"`]/g)].flatMap(([, x]) => {
    const tail = x.replace(/\\\\?/g, '/').replace(/^(?:\.{0,2}\/)+/, '');
    return (named.get(path.posix.basename(tail)) ?? []).filter((k) => k === tail || k.endsWith(`/${tail}`));
  });
  const reads = (test) => {
    const seen = new Set([test]);
    if (TREE_WORD.test(readFile(test))) return true;
    for (const f of seen) {
      if (PLANNING_WORD.test(readFile(f))) return true;
      if (SOURCE_RE.test(f)) for (const x of [...loads(f), ...names(f)]) seen.add(x);
    }
    return false;
  };
  const tests = new Set(all.filter((f) => !f.includes('node_modules/') && isTestFile(f) && isRun(f) && reads(f)));
  if (alone) {
    const loaded = new Set([...tests].filter(isRunnableTest));
    for (const f of loaded) for (const x of loads(f)) loaded.add(x);
    for (const f of [...tests]) if (!isRunnableTest(f) && loaded.has(f)) tests.delete(f);
  }
  return tests;
}

// v0.11.7 (--only, the build path's flake rerun): the test files given (project-relative), each run by the runner of
// the test.full entry it belongs to (the deepest entry directory that holds it), as a targeted run of that entry selects
// it (planRun with the files as the change: each file and any test that loads it), and nothing else. A file that is no
// test file or none of the project's, or an entry whose runner cannot run single files (planRun: full), refuses the
// whole run. -> { plans: [{ entry, plan }], refused: why | null }
// #38 (the report's own complaint: a pytest red never ran again alone, and a fixer started on a red a full disk caused):
// an entry whose command is pytest itself ([NAME=value …] pytest, or python -m pytest, then flags alone) runs that
// command with the files appended, relative to its directory. Refused, as before, where the files alone could run
// otherwise than the full run ran them: a command with any other word (a path of its own and an option's separate value
// look alike; a wrapper's way with more words is not known), or a file under a directory below the entry's that holds a
// file pytest takes its rootdir and configuration from (recorded on pytest 9.2.0: run alone, a nested pytest.ini became
// the rootdir and its addopts deselected the red test). pytest's exit 4 (no such file) and 5 (no test ran) are no green.
// The files go after `--` (review of this fix, recorded on pytest 9.2.0: `--debug tests/test_io.py tests/test_parse.py`
// took the first file for the value of --debug, wrote its log over it and ran only the second; pytest-cov's bare --cov
// takes a value the same way), so a command with a `--` of its own is no flags alone.
const PYTEST_ALONE = /^(?:[A-Za-z_]\w*=\S*\s+)*(?:pytest|(?:python(?:3(?:\.\d+)?)?|py)\s+-m\s+pytest)(?:\s+(?:-[^\s-]\S*|--\S+))*$/;
const PYTEST_ROOT_FILES = ['pytest.toml', '.pytest.toml', 'pytest.ini', '.pytest.ini', 'pyproject.toml', 'tox.ini', 'setup.cfg', 'setup.py'];
// (review of this fix) A file inside another pytest entry's directory: that entry's run may have named it, under a rootdir
// and configuration of its own, which the run alone by this entry's command would not have.
function pytestAlone(e, files, allFiles, entries) {
  const command = e.command.trim();
  if (!PYTEST_ALONE.test(command)) return { refused: 'test.full is not pytest with flags alone, so the files cannot be added to it' };
  for (const f of files) {
    const outer = entries.find((x) => x !== e && within(f, x.dir) && classifyScript(x.command).kind === 'pytest');
    if (outer) return { refused: `${f} is inside ${entryLabel(outer)}, another pytest entry, whose run may have named it under its own rootdir and configuration` };
  }
  const tracked = new Set(allFiles);
  for (const f of files) {
    for (let d = path.posix.dirname(f); d !== '.' && d !== e.dir; d = path.posix.dirname(d)) {
      const own = PYTEST_ROOT_FILES.find((n) => tracked.has(`${d}/${n}`));
      if (own) return { refused: `${f} is under ${d}/${own}, from which pytest would take another rootdir` };
    }
  }
  const rel = (f) => (e.dir ? f.slice(e.dir.length + 1) : f);
  return { plan: { mode: 'targeted', reason: `${files.length} test file(s), with pytest`, groups: bashGroups(e.dir, [...command.split(/\s+/), '--'], files.map(rel).sort()) } };
}
// v0.13.2 (H1-12: with `exclude` in the vitest config no red test ever ran again alone, so each flake cost a fixer or a card):
// a file given here is one the runner itself named red a minute ago, so nothing is asked of the config that says which files
// are tests; only what changes the meaning of a green run alone refuses it (targetingOff with alone).
export function planOnly({ entries, only, allFiles, packages, readFile, head }) {
  const refuse = (why) => ({ plans: [], refused: why });
  const files = [...new Set((only ?? []).map((f) => path.posix.normalize(String(f).replace(/\\/g, '/'))))];
  if (!files.length) return refuse('no file given');
  for (const f of files) if (path.posix.isAbsolute(f) || /^[A-Za-z]:/.test(f) || f === '..' || f.startsWith('../')) return refuse(`${f} is not a file of the project`);
  const owner = (f) => entries.reduce((o, x) => (within(f, x.dir) && (!o || x.dir.length > o.dir.length) ? x : o), null);
  const known = new Set(allFiles);
  const configs = new Map(entries.map((e) => [e, runnerConfigOf(e, packages, allFiles, readFile)]));
  const kindOf = (e) => classifyScript(packages.find((p) => p.dir === e.dir)?.testScript).kind;
  // by its name, or by a config that calls files of other names tests (jest and vitest refuse a file that is none)
  const isTest = (f) => isTestFile(f) || isRunnableTest(f) || Boolean(owner(f) && ['jest', 'vitest'].includes(kindOf(owner(f))) && OWN_TESTS_RE.test(configs.get(owner(f))));
  // vitest names a file of a project with a folder of its own (projects: ['packages/*']) by its path in that folder: every test
  // of that path in the entry is meant
  if (files.some((f) => owner(f) && kindOf(owner(f)) === 'vitest' && OWN_TESTS_RE.test(configs.get(owner(f))))) {
    for (const f of [...files]) {
      const same = allFiles.filter((x) => owner(x) === owner(f) && x.endsWith(`/${owner(f)?.dir ? f.slice(owner(f).dir.length + 1) : f}`));
      if (same.length && !known.has(f)) files.splice(files.indexOf(f), 1);
      for (const x of same) if (!files.includes(x)) files.push(x);
    }
  }
  const other = files.find((f) => !isTest(f));
  if (other) return refuse(`${other} is no test file`);
  const stray = files.find((f) => !owner(f));
  if (stray) return refuse(`${stray} is in no test.full directory`);
  const plans = [];
  for (const e of entries) {
    const mine = files.filter((f) => owner(f) === e);
    if (!mine.length) continue;
    if (classifyScript(e.command).kind === 'pytest') {
      const py = pytestAlone(e, mine, allFiles, entries);
      if (py.refused) return refuse(`${entryLabel(e)}: ${py.refused}`);
      plans.push({ entry: e, plan: py.plan });
      continue;
    }
    const rel = (f) => (e.dir ? f.slice(e.dir.length + 1) : f);
    const plan = planRun({
      changed: mine.map(rel), testFiles: mine.filter((f) => known.has(f)).map(rel), allFiles: allFiles.filter((f) => owner(f) === e).map(rel), packages: packagesIn(e, packages, known),
      readFile: (f) => readFile(e.dir ? `${e.dir}/${f}` : f), marker: { fullSha: head, targetedSince: 0 }, head, forceFull: false, fullCommand: e.command, maxTargeted: Infinity,
      runnerConfig: configs.get(e), dir: e.dir, alone: true,
    });
    if (plan.mode !== 'targeted' || !plan.groups.length) return refuse(`${entryLabel(e)}: ${plan.reason}`);
    plans.push({ entry: e, plan: { ...plan, groups: plan.groups.map((g) => ({ ...g, cwd: e.dir })) } });
  }
  return { plans, refused: null };
}

// #53 (v0.13.1, the build path in an empty repository: the first slice merged was not the one that makes package.json; `npm
// test` could not start, the merge was red as a whole, and a red holds every merge, also of the slice that would cure it):
// a merge's entry that runs a package script where no package.json was ever committed has no tests yet. One that was there
// and is gone stays red, and so does every other run (the phase's full run is where a missing manifest has to show).
// The independent read of 0.13.1: any command that began with a package manager counted, also `npm --prefix backend test`,
// whose manifest is the backend's: every merge was green with no test run. So only a plain script, the whole command: a
// flag may point elsewhere, shell syntax may run something else, and `bun test` is bun's own runner, which needs none.
// H6-4 of the hunt of 2026-12-24 (a template with no test script, or `npm init -y`): a package.json without that script, or
// with npm's stub, is the same case: every merge was red as a whole, also of the slice that would add it. Unless the
// merge's first parent had a real one: then the merge took it away. Only for a word that is a script and nothing else:
// `npm ci` is npm's own command, and yarn also runs an installed program of that name.
const PACKAGE_RUN = /^\s*(npm|pnpm|yarn)\s+(run\s+)?(\w[\w:.-]*)\s*$/;
const scriptOf = ([, manager, run, name]) => {
  if (name === 'test' || (!run && manager !== 'yarn' && /^tst?$/.test(name))) return 'test';
  return run && manager !== 'yarn' ? name : null;
};
const inDir = (dir, f) => (dir ? `${dir}/${f}` : f);
// v0.13.2 (RR-5 of the read of 0.13.1: a project whose scripts are test:unit and test:e2e, or one in Python with test.full left at
// `npm test`, had every merge of a phase green with no test run): only while the project holds no test file there. Its own, not
// those the phase's earlier slices brought: they come before the slice that makes the manifest, and counted, they made the
// second merge of an empty project red again and held that slice (#53). So the tests of the phase's base count (TURBO_PHASE_BASE,
// the build's word: lib/build-queue.mjs runMergeTests); without one, those at the merge's first parent. And never where the command finds a manifest all the same: npm looks for one upwards, pnpm also reads package.yaml.
const hasTests = (root, dir, at) => gitZ(root, ['ls-tree', '-r', '-z', '--name-only', at, '--', dir || '.']).names.some((f) => isTestFile(f) && !f.includes('node_modules/') && !FIXTURE_DIR_RE.test(path.posix.dirname(f)));
const otherManifest = (root, dir) => fs.existsSync(path.join(root, dir, 'package.yaml')) || (dir && dir.split('/').some((_, i, all) => fs.existsSync(path.join(root, ...all.slice(0, i), 'package.json'))));
function beforePhase(root, sha, base) {
  if (!SHA_RE.test(base ?? '')) return `${sha}^1`;
  try {
    git(root, ['merge-base', '--is-ancestor', base, `${sha}^1`]);
    return base;
  } catch {
    return `${sha}^1`;
  }
}
// -> why the entry of merge <sha> has nothing to run yet | null
function nothingToRun(root, { entry, plan }, sha, base) {
  const m = plan.mode === 'skip' ? null : PACKAGE_RUN.exec(entry.command);
  if (!m) return null;
  const file = inDir(entry.dir, 'package.json');
  const abs = path.join(root, ...file.split('/'));
  const script = scriptOf(m);
  const real = (text) => realTestScript(JSON.parse(text.replace(/^\uFEFF/, ''))?.scripts?.[script]);
  try {
    if (hasTests(root, entry.dir, beforePhase(root, sha, base))) return null;
    if (!fs.existsSync(abs)) return !otherManifest(root, entry.dir) && git(root, ['log', '-1', '--format=%H', 'HEAD', '--', literalPath(file)]).trim() === '' ? `no ${file} yet` : null;
    if (!script || real(fs.readFileSync(abs, 'utf8'))) return null;
    const before = git(root, ['ls-tree', '--name-only', `${sha}^1`, '--', file]).trim() !== '' && real(git(root, ['show', `${sha}^1:./${file}`]));
    return before ? null : `${file} has no ${script} script yet`;
  } catch {
    return null; // the history or the file cannot be read: the run says what is wrong
  }
}

// Marker (per worktree, inside the git dir): per test.full entry, the last FULL green run and the number of
// targeted green runs since. An entry's change set is always cumulative from its own full run.
// `merge` (turbo-run test-changed --merge <sha>, the build path's test of one merge): the files that merge brought in
// (<sha>^1..<sha>) instead of the cumulative set; such a run never counts toward test.max_targeted, ignores the
// phase-end rule and changes the marker only for an entry that had to run full by its own rules.
// `only` (v0.11.7, turbo-run test-changed --only <file>...): those test files alone (planOnly), whatever the tree's
// state; never full, never the marker. Exit 2 when they cannot run alone.
// `bashFrom` (tests): what resolveBash looks bash up with (platform, env, exists); by default this machine's.
// #61: TURBO_FULL_LATER=1 (the build path, for the tests of a merge and of a fix) says that a full run is sure to follow: only
// then are the tests of test.merge_skip left out. A merge tested by hand, GSD's own gates and a retest a red full run came
// before hold them all, and the run says so.
// #26: lanes.preflight runs before any test of a run that runs one; failing, no test runs and the exit is
// PREFLIGHT_FAILED (a fault of this machine, lib/build.mjs never reads it as a red test), and so after a red run whose
// readiness check fails now. `preflightDeps` (tests): preflight's exec, now, sleep and pollMs.
// #19: in a lane slot or a build worktree, the slot's lanes.env values reach the preflight and every test process.
export async function runTestChanged({ root, env = process.env, stdio = 'inherit', log = (l) => process.stdout.write(`[turbo-test] ${l}\n`), merge = null, only = null, bashFrom = {}, preflightDeps = {} }) {
  const cfg = loadConfig(root);
  const entries = fullEntries(cfg.test?.full, root); // an invalid list throws a config error before anything runs
  const single = entries.length === 1 && entries[0].dir === '';
  const rootEntry = entries.find((e) => e.dir === '') ?? null;
  const max = cfg.test?.max_targeted;
  const long = mergeTestSettings(cfg); // a wrong setting stops here as well
  const lists = testLists(cfg).flatMap((l) => l.tests);
  const pinned = new Map([...lists.map((f) => [f, 'test.lists']), ...long.always.filter((f) => !lists.includes(f)).map((f) => [f, 'test.merge_always'])]);
  const masks = long.skip.map(maskRegExp);
  const forceFull = env.TURBO_FULL === '1';
  let deferral = null;
  try {
    deferral = forceFull ? null : leanDeferral(root, cfg, { env });
  } catch {
    // unreadable turbo state: no lean window
  }
  // inside the lean window max_targeted forces no full run
  const maxTargeted = deferral ? Infinity : Number.isInteger(max) && max >= 0 ? max : DEFAULTS.test.max_targeted;
  let head = null;
  try { head = git(root, ['rev-parse', 'HEAD']); } catch { /* not a repository, no commit yet, or no git */ }
  const mergeSha = merge == null ? null : head && mergeOnBranch(root, merge);
  if (merge != null && !mergeSha) {
    process.stderr.write(`[turbo-test] --merge needs a merge commit on this branch: ${merge}\n`);
    return 2;
  }
  // the bash of every group that runs through bash (never one from inside the project)
  const sh = resolveBash({ env: childEnv(), exclude: [root], ...bashFrom });
  const at = path.resolve(root).split(path.sep).join('/');
  const label = only ? 'only: ' : mergeSha ? `merge ${mergeSha.slice(0, 7)}: ` : '';

  const allFull = (reason) => entries.map((entry) => ({ entry, plan: fullPlan(reason, entry.command, entry.dir) }));
  let plans;
  let warnings = [];
  const markers = {};
  let markerPath = null;
  let graphFile = null;
  let graph = null;
  if (only) {
    const p = head ? projectFiles(root) : null;
    const r = p ? planOnly({ entries, only, allFiles: p.all, packages: p.packages, readFile: p.readFile, head }) : { refused: 'not a git repository' };
    if (r.refused) {
      log(`only: cannot run the files alone: ${r.refused}`);
      return 2;
    }
    plans = r.plans;
  } else if (!head) {
    plans = allFull('not a git repository');
  } else {
    markerPath = path.resolve(root, git(root, ['rev-parse', '--git-path', 'turbo-last-green']));
    graphFile = path.resolve(root, git(root, ['rev-parse', '--git-path', 'turbo-import-graph.json']));
    let prefix = null;
    try { prefix = git(root, ['rev-parse', '--show-prefix']); } catch { /* no window: every entry runs full */ }
    const status = gitZ(root, ['status', '--porcelain', '--untracked-files=normal', '-z']);
    // v0.5.1: GSD's runtime files (lib/paths.mjs), untracked, are no dirty tree: GSD writes them at every step
    const gsdOwn = (l) => l.startsWith('?? ') && prefix !== null && l.slice(3).startsWith(prefix) && isGsdRuntimeFile(l.slice(3 + prefix.length));
    // v0.13.4: nor are, in a build's test run (a merge's, or one that names the phase's base), the planning files of turbo and GSD
    // that a slot could not commit (lib/build.mjs commitOwnPlanning): slices are merged beside them, and each of those merges
    // ran the whole suite. No merge brings them in, so no merge's run tested them before either
    const ofBuild = mergeSha || env.TURBO_PHASE_BASE;
    const leftPlanning = (l) => ofBuild && l.startsWith(' M ') && prefix !== null && l.slice(3).startsWith(prefix) && LEFT_PLANNING_RE.test(l.slice(3 + prefix.length));
    const names = status.names.filter((l) => !gsdOwn(l) && !leftPlanning(l));
    // a rename adds a second NUL field without a status code: it counts as dirty, and so is the rename
    const dirty = status.bad || names.some((l) => !l.startsWith('?? '));
    const untracked = names.some((l) => l.startsWith('?? '));
    const saved = readJson(markerPath, null);
    for (const e of entries) markers[e.dir] = validMarker(e.dir ? saved?.entries?.[e.dir] : saved);
    if (forceFull) {
      plans = allFull('TURBO_FULL=1');
    } else if (dirty) {
      plans = allFull('uncommitted changes in tracked files');
    } else if (untracked) {
      // the full command may pick untracked files up (an untracked test, a module it imports)
      plans = allFull('untracked files present');
    } else {
      const windows = {};
      // --merge: one window for every entry with a full green run, the files the merge brought in
      const mergeWindow = mergeSha && prefix !== null ? diffWindow(root, prefix, `${mergeSha}^1`, mergeSha) : null;
      if (mergeWindow && !mergeWindow.changed.length && !mergeWindow.outside && !mergeWindow.bad) {
        log(`${label}skip: the merge changed no files`);
        return 0;
      }
      const bySha = new Map();
      for (const e of entries) {
        const sha = markers[e.dir]?.fullSha;
        if (!sha || prefix === null) continue;
        if (mergeSha) bySha.set(sha, mergeWindow);
        if (!bySha.has(sha)) bySha.set(sha, diffWindow(root, prefix, sha));
        if (bySha.get(sha)) windows[e.dir] = bySha.get(sha);
      }
      const { tracked, all, packages, readFile } = projectFiles(root);
      let phaseEnd = null;
      try {
        // inside the lean window the phase-end rule is off too: final-gate runs the phase's full suite; and the build
        // path's one full run is a step of its own: a merge never runs full for the phase end
        if (!deferral && !mergeSha) phaseEnd = phaseEndState(root);
      } catch {
        // unreadable turbo state: no phase-end rule
      }
      graph = rootEntry ? storedGraph(cfg, graphFile, markers['']) : null;
      ({ plans, warnings } = planEntries({ entries, markers, windows, allFiles: all, packages, readFile, head, maxTargeted: mergeSha ? Infinity : maxTargeted, phaseEnd, graph, trackedBad: tracked.bad, pinned, at, leaveOut: masks.length ? (f) => masks.some((re) => re.test(f)) : null, later: env.TURBO_FULL_LATER === '1',
        listTests: (e, kind) => listRunnerTests(path.join(root, e.dir), kind, { bash: sh.bash, env: childEnv() }) }));
    }
    // a dirty tree proves nothing about HEAD; untracked files may be part of what passed
    if (dirty || untracked) markerPath = null;
  }
  const leaned = applyLean(plans, deferral);
  // a run lean skipped proved nothing: the marker keeps the last full green run as it was
  if (leaned.some((p, i) => p !== plans[i])) markerPath = null;
  plans = leaned.map((p) => {
    const why = mergeSha && nothingToRun(root, p, mergeSha, env.TURBO_PHASE_BASE);
    return why ? { entry: p.entry, plan: { mode: 'skip', reason: `${why}: \`${p.entry.command.trim()}\` has nothing to run`, groups: [] } } : p;
  });

  for (const w of warnings) log(`warn: ${w}`);
  for (const { entry, plan } of plans) log(`${label}${single ? '' : `${entryLabel(entry)}: `}${plan.mode}: ${plan.reason}`);
  for (const { entry, plan } of plans) if (plan.of) log(`${label}${single ? '' : `${entryLabel(entry)}: `}${NEARLY}${plan.ran} of ${plan.of} test files`);
  const left = [...new Set(plans.flatMap(({ plan }) => plan.left ?? []))].sort();
  if (left.length) log(`${label}${LEFT}${JSON.stringify(left)}`);
  if (plans.some(({ plan }) => plan.kept)) log(`${label}test.merge_skip leaves nothing out of this run: only a phase's build has a full run to follow`);
  if (plans.some(({ plan }) => plan.mode === 'full' && !plan.groups[0].cmd)) {
    process.stderr.write('[turbo-test] test.full is empty in .planning/turbo/config.json\n');
    return 1;
  }
  // #26: the services the tests need, before a run that runs something (a skip needs none); the output kept under the
  // main checkout (a build worktree is removed after its run). #19: the slot's lanes.env values, logged by name only
  const runs = plans.some(({ plan }) => plan.groups.length);
  // v0.13.3: the tests run for whoever runs GSD's test command, as the project's own would; what makes this machine ready for
  // them is a command of turbo's settings, and waits for the yes to turbo's work here (lib/agreed.mjs)
  const ready = runs ? lanePreflight(cfg) : null;
  const pf = ready && agreed(root) ? ready : null;
  if (ready && !pf) log('lanes.preflight is left out: nobody has agreed on this computer yet that turbo works in this project (turbo-run config agree); tests that need its services may fail');
  const vars = runs ? laneEnv(cfg) : {};
  const place = pf || Object.keys(vars).length ? checkoutPlace(root) : null;
  const slotVars = place?.slot ? fillSlot(vars, place.slot) : {};
  if (Object.keys(slotVars).length) log(`lanes.env (slot ${place.slot}): ${Object.keys(slotVars).join(', ')}`);
  const pfLog = place ? path.join(place.control, PREFLIGHT_LOG) : null;
  const machineReady = (o = {}) => preflight(pf, { cwd: root, env: { ...childEnv(), ...slotVars }, logFile: pfLog, label: `test run${place.slot ? ` in slot ${place.slot}` : ''}${o.once ? ', after it was red' : ''}`, exclude: [root], bashFrom, ...preflightDeps, ...o });
  if (pf) {
    const r = await machineReady();
    if (!r.ok) {
      log(preflightWords(cfg.lang, r.why, { log: pfLog }));
      return PREFLIGHT_FAILED;
    }
  }
  // #64: from here on every process of this run is its wrapper's to end; what the preflight started is not of the run
  const via = runs ? await joinRun(env) : null;
  if (via === false) {
    process.stderr.write('[turbo-test] what started this run has gone: the tests are not run\n');
    return 1;
  }
  // test.import_graph: a clean full run of the root entry under a node --test root runner records what each test
  // loads (the recording hook needs module.registerHooks, Node >= 22.15)
  const graphOn = cfg.test?.import_graph === true;
  const rootPlan = plans.find(({ entry }) => entry === rootEntry)?.plan ?? null;
  const rootKind = classifyScript(String(readJson(path.join(root, 'package.json'), null)?.scripts?.test ?? '')).kind;
  const graphDir = rootPlan?.mode === 'full' && markerPath && graphOn && rootKind === 'node-test' && typeof nodeModule.registerHooks === 'function'
    ? path.resolve(root, git(root, ['rev-parse', '--git-path', 'turbo-graph-run']))
    : null;
  if (graphOn && rootPlan?.mode === 'targeted' && !only) log(graph ? 'import graph: used with the mention rule' : 'import graph: none for the last full green run; mention rule only');
  if (graphOn && rootPlan?.mode === 'full' && !graphDir) log('import graph: not recorded (needs a clean tree, a plain `node --test` root script and Node >= 22.15)');
  if (graphDir) fs.rmSync(graphDir, { recursive: true, force: true });
  // entries run in order, each in its own directory; a red one does not stop the others, so every failure shows
  // at once, and the run exits with the first red entry's code
  let failed = 0;
  for (const { entry, plan } of plans) {
    const base = { ...childEnv(), ...slotVars };
    const cenv = graphDir && entry === rootEntry ? graphEnv(base, graphDir) : base;
    for (const g of plan.groups) {
      const opts = { cwd: path.join(root, g.cwd), env: cenv, stdio, via };
      // a missing working directory makes spawn fail with ENOENT, which reads as a missing bash
      let isDir = false;
      try { isDir = fs.statSync(opts.cwd).isDirectory(); } catch { /* missing */ }
      const code = !isDir ? 1 : plan.mode === 'full' ? await runFull(g.cmd, opts, log, sh) : exitCode(await (g.cmd === 'bash' ? spawnBash(sh, g.args, opts) : spawnWait(g.cmd, g.args, opts)), g.cmd);
      if (code === 0) continue;
      if (mayBail(root, entry, head ? projectFiles(root) : null, base)) log(`${single ? '' : `${entryLabel(entry)}: `}${BAIL}`);
      // a run in several parts (WORDS_MAX): each red one says so by itself, and none hides behind another's red tests
      if (!single || plan.groups.length > 1) log(`${entryLabel(entry)}: failed (${isDir ? `exit code ${code}` : `its directory ${g.cwd} is missing`})`);
      else if (!isDir) process.stderr.write(`[turbo-test] cannot run ${g.cmd}: the project directory is missing\n`);
      failed ||= code;
    }
  }
  // #26: red while the readiness check fails now: the services went down during the run, its red tells nothing
  if (failed && pf?.check) {
    const r = await machineReady({ once: true });
    if (!r.ok) {
      log(preflightWords(cfg.lang, r.why, { where: 'during', log: pfLog }));
      return PREFLIGHT_FAILED;
    }
  }
  if (failed) return failed;
  // written only once every entry is green; after a merge run only when an entry ran full
  const record = plans.some(({ plan }) => (mergeSha ? plan.mode === 'full' : plan.mode !== 'skip'));
  if (markerPath && record) writeJsonAtomic(markerPath, nextMarker(plans, markers, head, { count: !mergeSha }));
  if (graphDir) {
    // a green full run stays green: without a graph, targeted runs use the mention rule only
    try {
      const recorded = collectGraph({ root, dir: graphDir, fullSha: head, isTest: (f) => isRunnableTest(f) || isTestFile(f) });
      if (recorded) writeJsonAtomic(graphFile, recorded);
      else fs.rmSync(graphFile, { force: true });
      fs.rmSync(graphDir, { recursive: true, force: true });
      log(recorded ? `import graph: recorded (${Object.keys(recorded.tests).length} test file(s))` : 'import graph: discarded (no test process recorded what it loaded)');
    } catch (err) {
      log(`import graph: not saved (${err.code || err.message}); targeted runs use the mention rule only`);
    }
  }
  return 0;
}
