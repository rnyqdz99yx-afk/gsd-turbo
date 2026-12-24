import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { tmpDir } from './helpers/tmp.mjs';
import { DEFAULTS } from '../lib/config.mjs';
import { MIN_CLAUDE_MODS } from '../lib/doctor.mjs';
import { GSD_TESTED_RANGE } from '../lib/gsd.mjs';
import { PHASE_COMMANDS } from '../lib/cli-phase.mjs';
import { UPDATE_SOURCE } from '../lib/update.mjs';
import { WAY_NAMES } from '../lib/workflow-config.mjs';
import { install } from '../install.mjs';

// v0.13.0: the public documents against the code. Most of their readers are AI assistants that act on what they read, so
// a command, a setting, a version or a link that is no longer so is a defect like any other.
const read = (f) => fs.readFileSync(f, 'utf8').replace(/\r\n/g, '\n');
const PAGES = ['README.md', 'README.ru.md', 'AGENTS.md', 'docs/reference.md'];
const REFERENCE = 'docs/reference.md';

// A document's lines without its code blocks, and the text of those blocks.
function split(text) {
  const prose = [];
  const code = [];
  let inside = false;
  for (const l of text.split('\n')) {
    if (/^\s*(?:```|~~~)/.test(l)) inside = !inside;
    else (inside ? code : prose).push(l);
  }
  return { prose, code };
}
// What stands in code: the spans and the blocks.
const spansOf = (text) => [...split(text).prose.join('\n').matchAll(/`([^`\n]+)`/g)].map((m) => m[1]);
const codeOf = (text) => [...spansOf(text), ...split(text).code];
const headingsOf = (text) => split(text).prose.map((l) => /^(#{1,6}) (.+?)\s*$/.exec(l)).filter(Boolean).map((m) => ({ level: m[1].length, text: m[2] }));
// The anchor GitHub gives a heading; the same one again gets -1, -2, …
function anchorsOf(text) {
  const seen = new Map();
  return new Set(headingsOf(text).map((h) => {
    const a = h.text.toLowerCase().replace(/[^\p{L}\p{N}\p{M}_\- ]/gu, '').replace(/ /g, '-');
    const n = seen.get(a) ?? 0;
    seen.set(a, n + 1);
    return n ? `${a}-${n}` : a;
  }));
}
// The text of one section, its own subsections included.
function section(text, heading) {
  const lines = text.split('\n');
  const from = lines.indexOf(heading);
  assert.ok(from >= 0, `no heading ${heading}`);
  const level = /^#+/.exec(heading)[0].length;
  let inside = false;
  const to = lines.findIndex((l, i) => {
    if (i <= from) return false;
    if (/^\s*(?:```|~~~)/.test(l)) inside = !inside;
    return !inside && new RegExp(`^#{1,${level}} `).test(l);
  });
  return lines.slice(from, to < 0 ? undefined : to).join('\n');
}
const reference = read(REFERENCE);

function markdown(dir = '.') {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.posix.join(dir, e.name);
    if (e.isDirectory()) return ['node_modules', 'test', 'worktrees'].includes(e.name) || (e.name.startsWith('.') && e.name !== '.claude') ? [] : markdown(p);
    return e.name.endsWith('.md') ? [p] : [];
  });
}

test('every link and #anchor inside the repository leads somewhere, the documents\' own GitHub addresses included', () => {
  const anchors = new Map();
  const anchorsIn = (f) => anchors.get(f) ?? anchors.set(f, anchorsOf(read(f))).get(f);
  const broken = [];
  const check = (from, target, base) => {
    const [file, anchor] = target.split('#');
    const at = file ? path.posix.normalize(path.posix.join(base, decodeURIComponent(file))) : from;
    if (!fs.existsSync(at)) broken.push(`${from}: ${target}: no such file`);
    else if (anchor !== undefined && !(at.endsWith('.md') && anchorsIn(at).has(decodeURIComponent(anchor)))) broken.push(`${from}: ${target}: no such heading`);
  };
  const files = markdown();
  for (const f of ['CLAUDE.md', ...PAGES]) assert.ok(files.includes(f), f);
  const own = `${UPDATE_SOURCE}/blob/main/`;
  let n = 0;
  for (const f of files) {
    const text = read(f);
    const prose = split(text).prose.join('\n').replace(/`[^`\n]*`/g, '');
    for (const [, md, html] of prose.matchAll(/\]\(([^)\s]+)\)|(?:src|href)="([^"]+)"/g)) {
      const target = md ?? html;
      if (/^[a-z][a-z0-9+.-]*:/i.test(target)) continue;
      check(f, target, path.posix.dirname(f));
      n++;
    }
    for (const [url] of text.matchAll(/https:\/\/github\.com\/[^\s)"'`>]+/g)) if (url.startsWith(own)) check(f, url.slice(own.length).replace(/[.,;:]$/, ''), '.');
  }
  // a skill names further sections of the reference by the anchor alone
  for (const f of files.filter((x) => x.startsWith('skills/'))) for (const c of codeOf(read(f))) if (/^#[a-z][a-z0-9-]*$/.test(c)) check(f, REFERENCE + c, '.');
  assert.deepEqual(broken, []);
  assert.ok(n > 100, `${n} links read`);
});

test('the reference: its table of contents leads to every section, and it names every skill', () => {
  const contents = reference.slice(0, reference.indexOf('\n## '));
  for (const h of headingsOf(reference).filter((x) => x.level === 2 && !['Roadmap', 'License'].includes(x.text))) {
    const [a] = anchorsOf(`## ${h.text}`);
    assert.ok(contents.includes(`](#${a})`), `not in the table of contents: ${h.text}`);
  }
  for (const s of fs.readdirSync('skills')) assert.ok(reference.includes(`/${s}\``) || reference.includes(`/${s}/`), s);
});

const COMMANDS = (() => {
  const usage = spawnSync(process.execPath, ['bin/turbo-run.mjs', '--help'], { encoding: 'utf8', windowsHide: true, timeout: 30000 }).stdout;
  return /<([a-z|-]+)>/.exec(usage)[1].split('|');
})();

test('the section Use of the reference names every command of turbo-run\'s usage and every phase command', () => {
  const use = codeOf(section(reference, '## Use')).join('\n');
  assert.ok(COMMANDS.length > 40);
  for (const c of new Set([...COMMANDS, ...PHASE_COMMANDS])) assert.match(use, new RegExp(`(?:^|[^\\w./-])${c}(?![\\w-])`, 'm'), c);
});

test('the documents name no command and no skill that is not there', () => {
  // install-host and slice-ahead are turbo's own calls, left out of the usage (test/cli-help.test.mjs)
  const known = new Set([...COMMANDS, ...PHASE_COMMANDS, 'install-host', 'slice-ahead']);
  const skills = new Set([...fs.readdirSync('skills'), 'turbo-view']);
  for (const f of PAGES) {
    const code = codeOf(read(f)).join('\n');
    for (const [, c] of code.matchAll(/turbo-run(?:\.mjs"?)? ([a-z][a-z-]*)/g)) assert.ok(known.has(c), `${f}: turbo-run ${c}`);
    for (const [, s] of code.matchAll(/(?<![\w.…>/-])\/(turbo-[a-z-]+)/g)) assert.ok(skills.has(s), `${f}: /${s}`);
  }
});

// Settings the code reads that have no default of their own.
const NO_DEFAULT = ['way', 'way_toggles', 'way_deploy', 'test.lists', 'test.merge_skip', 'test.merge_always', 'push.allow_names', 'lanes.preflight.command', 'lanes.preflight.check', 'lanes.preflight.timeout_seconds', 'lanes.env'];

test('the table of settings has every key of DEFAULTS with its default, and no key the code does not know', () => {
  const rows = new Map();
  for (const l of section(reference, '## Config').split('\n### ')[0].split('\n')) {
    const m = /^\| (`[^|]+`) \| (.+?) \| /.exec(l);
    if (m) for (const [, key] of m[1].matchAll(/`([^`]+)`/g)) rows.set(key, m[2]);
  }
  const get = (key) => key.split('.').reduce((o, k) => o?.[k], DEFAULTS);
  for (const [key, cell] of rows) {
    if (NO_DEFAULT.includes(key)) continue;
    const value = get(key);
    assert.notEqual(value, undefined, `${key}: not a setting`);
    assert.deepEqual(JSON.parse(/^`(.+)`$/.exec(cell)?.[1] ?? 'undefined'), value, key);
  }
  for (const key of NO_DEFAULT) assert.ok(rows.has(key), key);
  const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  const leaves = (o, at = '') => Object.entries(o).flatMap(([k, v]) => (isObj(v) && !rows.has(at + k) ? leaves(v, `${at}${k}.`) : [at + k]));
  for (const key of leaves(DEFAULTS)) assert.ok(rows.has(key), `${key}: not in the table`);
});

test('versions: turbo\'s own, the tested GSD range, the Claude Code and Node minimums', () => {
  const pkg = JSON.parse(read('package.json'));
  assert.match(reference, new RegExp(`^This is v${pkg.version.replace(/\./g, '\\.')} `, 'm'));
  for (const f of ['README.md', 'README.ru.md', 'AGENTS.md']) assert.doesNotMatch(read(f), /\bcurrent\)|текущая\)/, `${f} calls no version the current one`);

  const [, from, to] = /^>=(\d+\.\d+)\.0 <(\d+\.\d+)\.0$/.exec(GSD_TESTED_RANGE);
  const last = to.replace(/\d+$/, (n) => String(n - 1));
  for (const f of PAGES) {
    const text = read(f);
    assert.match(text, new RegExp(`${from}\\.x (?:to|по) ${last}\\.x`), f);
    for (const [, v] of text.matchAll(/gsd-core@(\d[\w.]*)/g)) assert.equal(v, last, `${f}: the GSD it installs`);
    for (const [r] of text.matchAll(/>=1\.\d+\.0 <\d+\.\d+\.0/g)) assert.equal(r, GSD_TESTED_RANGE, f);
  }
  for (const f of ['README.md', 'README.ru.md']) {
    const text = read(f);
    assert.ok(text.includes(`badge/GSD-${from}%E2%80%93${last}-`) && text.includes(`![GSD ${from}–${last}]`), `${f}: the GSD badge`);
    assert.ok(text.includes(`Claude%20Code-%E2%89%A5%20${MIN_CLAUDE_MODS}-`), `${f}: the Claude Code badge`);
  }

  // the least Claude Code turbo runs on (lib/doctor.mjs keeps it to itself), and the first that loads its mod
  const least = /^const MIN_CLAUDE = '([\d.]+)';$/m.exec(read('lib/doctor.mjs'))[1];
  const node = /^>=(\d+)$/.exec(pkg.engines.node)[1];
  for (const f of PAGES) {
    const text = read(f);
    assert.ok(text.includes(`Claude Code ≥ ${MIN_CLAUDE_MODS}`), f);
    for (const [, v] of text.matchAll(/Claude Code ≥ (\d[\d.]*\d)/g)) assert.ok([MIN_CLAUDE_MODS, least].includes(v), `${f}: Claude Code ≥ ${v}`);
    assert.ok(text.includes(`Node.js ≥ ${node}`), `${f}: Node`);
  }
  assert.ok(reference.includes(`Claude Code ≥ ${least}`));
});

test('AGENTS.md is one short page whose map names headings of the reference; CLAUDE.md only points to it; neither is installed', () => {
  const agents = read('AGENTS.md');
  assert.ok(Buffer.byteLength(agents) < 8 * 1024, `${Buffer.byteLength(agents)} bytes`);
  assert.equal(read('CLAUDE.md'), '@AGENTS.md\n');
  const known = new Set(headingsOf(reference).map((h) => h.text));
  const rows = section(agents, '## Where the answer is').split('\n').map((l) => /^\| (.+?) \| (.+?) \|$/.exec(l)).filter((m) => m && !/^-+$/.test(m[1]) && m[1] !== 'Question');
  assert.ok(rows.length > 10);
  for (const [, question, cell] of rows) for (const h of cell.split('; ')) assert.ok(known.has(h), `${question}: no heading ${h}`);

  const { files } = install({ repoDir: path.resolve('.'), claudeHome: tmpDir('docs'), dryRun: true, mod: true });
  assert.deepEqual(files.filter((f) => /AGENTS|CLAUDE|README|(?:^|\/)docs\//.test(f)), []);
  assert.ok(!JSON.parse(read('package.json')).files.some((f) => /AGENTS|CLAUDE/.test(f)));
});

test('README.ru.md is README.md in Russian: the same headings, commands, settings, links and ways of working', () => {
  const [en, ru] = ['README.md', 'README.ru.md'].map(read);
  const facts = (text) => ({
    headings: headingsOf(text).map((h) => h.level),
    rows: text.split('\n').filter((l) => l.startsWith('|')).length,
    // commands, flags, settings and file names stay as they are in every language; <a placeholder> does not
    code: [...new Set([...spansOf(text), ...split(text).code.filter((l) => /^(?:git|node|npx) /.test(l))].filter((c) => !c.includes('<')))].sort(),
    links: [...split(text).prose.join('\n').matchAll(/\]\(((?:docs|https|AGENTS|LICENSE)[^)\s]*)\)/g)].map((m) => m[1]).sort(),
  });
  assert.deepEqual(facts(ru), facts(en));
  for (const text of [en, ru]) for (const w of WAY_NAMES.filter((x) => x !== 'full')) assert.ok(text.includes(`\`${w}\``), w);
});
