import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { plain } from './build-queue.mjs';
import { buildSettings, loadConfig, mergeTestSettings } from './config.mjs';
import { runDir } from './paths.mjs';
import { maskRegExp } from './slots.mjs';
import { isTestFile } from './test-changed.mjs';

// v0.13.4 (live run of 2026-12-24: each merge of a build took 8 to 17 minutes, most of it in five slow test files, and nobody was told
// which; with those in test.merge_skip a merge took 3 to 6): turbo-run doctor's slow-tests line, for that command alone.
// The logs of the last merges' tests (lib/build-queue.mjs runMergeTests) tell no time per file, but node's reporter prints one per
// test: the slowest ones are looked up by their titles in the project's test files, and added up by file. A title that stands in
// several files, or is put together while the tests run, tells no file and is left out. Other runners' logs give nothing.
const MERGES = 5; // the last merges looked at
const SLOW_TEST_MS = 1000; // a test shorter than that makes no file slow
const SLOW_FILE_MS = 30000; // a file worth a word
const TITLES_MAX = 60;
const NAMED_MAX = 8;
// a test's line at the top level (one inside a suite or another test is part of that one's time)
const TIMED = /^[✔✖] (.+) \((\d+(?:\.\d+)?)ms\)$/;

// root: the main checkout. -> doctor's check { name, ok, detail } | null: no build, no logs, nothing slow
export function slowTests(root, { exec = execFileSync } = {}) {
  try {
    const config = loadConfig(root);
    if (!buildSettings(config).enabled) return null;
    const dir = runDir(root);
    const logs = fs.readdirSync(dir).filter((d) => /^build-p[\d.]+$/.test(d)).flatMap((d) => fs.readdirSync(path.join(dir, d)).filter((f) => /^tests-[0-9a-f]{7}\.log$/.test(f)).map((f) => path.join(dir, d, f)))
      .map((file) => ({ file, at: fs.statSync(file).mtimeMs })).sort((a, b) => b.at - a.at).slice(0, MERGES)
      .map(({ file }) => plain(fs.readFileSync(file, 'utf8')).split(/\r?\n/).map((l) => TIMED.exec(l)).filter((m) => m && Number(m[2]) >= SLOW_TEST_MS).map((m) => ({ title: m[1], ms: Number(m[2]) })));
    const longest = new Map();
    for (const { title, ms } of logs.flat()) longest.set(title, Math.max(ms, longest.get(title) ?? 0));
    const titles = [...longest].sort((a, b) => b[1] - a[1]).map(([t]) => t).filter((t) => t.length <= 200).slice(0, TITLES_MAX);
    if (!titles.length) return null;
    // as a string of the source: in any of the quotes, one inside it escaped or not
    const spelled = new Map(titles.flatMap((t) => ["'", '"', '`'].flatMap((q) => [`${q}${t}${q}`, `${q}${t.replaceAll(q, `\\${q}`)}${q}`]).map((s) => [s, t])));
    const found = String(exec('git', ['grep', '-z', '-F', '-o', '-I', '--no-line-number', '--no-color', '-f', '-', '--', '*test*', '*spec*'], { cwd: root, encoding: 'utf8', input: `${[...spelled.keys()].join('\n')}\n`, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, timeout: 60000, maxBuffer: 64 * 1024 * 1024 }));
    const files = new Map();
    for (const l of found.split(/\r?\n/)) {
      const [file, text] = l.split('\0');
      const title = spelled.get(text);
      if (title && isTestFile(file)) files.set(title, (files.get(title) ?? new Set()).add(file));
    }
    const slow = new Map();
    for (const log of logs) {
      const sum = new Map();
      for (const { title, ms } of log) {
        const at = files.get(title);
        if (at?.size === 1) sum.set([...at][0], (sum.get([...at][0]) ?? 0) + ms);
      }
      for (const [f, ms] of sum) slow.set(f, Math.max(ms, slow.get(f) ?? 0));
    }
    const { skip, always } = mergeTestSettings(config);
    const masks = skip.map(maskRegExp);
    const named = [...slow].filter(([f, ms]) => ms >= SLOW_FILE_MS && !always.includes(f) && !masks.some((re) => re.test(f))).sort((a, b) => b[1] - a[1]).slice(0, NAMED_MAX);
    if (!named.length) return null;
    return { name: 'slow-tests', ok: true, detail: `the slowest test files of the last ${logs.length === 1 ? 'merge' : `${logs.length} merges`} of a build: ${named.map(([f, ms]) => `${f} (${Math.round(ms / 1000)} s)`).join(', ')}. Those that may wait for the phase's full run make each merge shorter in ${skip.length ? 'test.merge_skip, added to what is there' : 'test.merge_skip'}: ${named.map(([f]) => JSON.stringify(f)).join(', ')}` };
  } catch {
    return null; // a hint only: no logs yet, no git, a config that cannot be read (doctor says that itself)
  }
}
