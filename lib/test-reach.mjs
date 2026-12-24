import path from 'node:path';
import { builtinModules } from 'node:module';

// Which files of a project name, load or read another one: what a targeted run (lib/test-changed.mjs) follows from a changed
// file to its tests. v0.13.2 (the bug hunt of 2026-12-24, H6-12): until then any quoted string that ended in the file's bare
// name was a link, followed through any number of files. In a project of some hundred files with everyday names (state.js,
// users.js) a property 'state', a test's title or a route '/login' tied everything to everything: every changed file reached
// 361 of 367 tests, so a targeted run was the full run, at every merge. Now a link is a PATH:
// - a relative path, or path.join / path.resolve / new URL from the file's own directory (constants of the file followed),
//   names the file it leads to and no other;
// - an import by an alias of the project's config (tsconfig, package.json, vite, vitest, jest) names the file it stands for;
// - another path ('src/state.js', '@/lib/state', 'state.js') names the files whose path ends so, and when no file of the
//   project does (a build's output, an alias no config tells) every file of that bare name, or the index of a folder of it;
// - a path with a part only the run knows (`./programs/${name}.js`) names the files that fit it: all of them where code is
//   loaded by it or a part of the file's own name is fixed, else those whose bare name stands in the file or in one that uses it;
// - a bare word is a link only as an import ('state' under a baseUrl), or in a file that loads code by a name nobody can read.
// A file that lists a directory reads every file under it: such a link adds tests, and never proves that a changed file has
// one. Nor does a guess, a path that may mean one of many files ('dist/index.js'): a test too many costs seconds, a test too few
// is a green merge that is red. The strings are read by a small scanner, so that a path in a comment ties nothing.

const P = path.posix;
const JS_RE = /\.[cm]?[jt]sx?$/;
const JS_EXTS = ['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.mts', '.cts', '.json', '.vue', '.svelte'];
const BUILTIN = new Set(builtinModules);
const HOLE = '\0'; // a part of a path only the run knows
const HERE = '\x01'; // the directory of the file itself
const WHOLE = '*'; // the root package, imported by its name
const noJs = (f) => f.replace(JS_RE, '');
const noExt = (f) => f.replace(/(?<=[^/])\.[^./]+$/, '');
const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// the folders a build writes to: git does not have what lies there, but the source it is made of
const OUTPUT = /^(?:dist|build|out|output|lib|esm|cjs|umd)$/;
const setOf = (map, k) => map.get(k) ?? map.set(k, new Set()).get(k);

// --- the strings of a source --------------------------------------------------------------------------------------

const QUOTED = { "'": /'(?:[^'\\\n]|\\[\s\S])*'/y, '"': /"(?:[^"\\\n]|\\[\s\S])*"/y };
const REGEX = /\/(?![*/])(?:[^\\/\n[]|\\.|\[(?:[^\]\\\n]|\\.)*\])+\/[a-z]*/y;
const BEFORE_REGEX = new Set(['return', 'typeof', 'case', 'in', 'of', 'do', 'else', 'void', 'delete', 'await', 'yield', 'throw']);
function startsRegex(src, i) {
  let j = i - 1;
  while (j >= 0 && /\s/.test(src[j])) j--;
  if (j < 0 || '(,=:[!&|?{;+-*%~^>'.includes(src[j])) return true;
  let k = j;
  while (k >= 0 && /[\w$]/.test(src[k])) k--;
  return BEFORE_REGEX.has(src.slice(k + 1, j + 1));
}
// All that stands between two quote characters, whatever they mean: { text, at: -1, before, after }
function betweenQuotes(text) {
  const parts = text.split(/['"`]/);
  return parts.slice(1, -1).map((x, k) => ({ text: x, at: -1, before: parts[k].slice(-60), after: parts[k + 2].slice(0, 10) }));
}
// Every string literal and template of a source: { text (HOLE for each ${…}), at, before, after: the code around it }, and the
// strings inside a template's own text (a script a test writes, a page's markup); and the source without its comments (code).
// A source the scanner loses its way in (a template that never ends) is read as it was before: all that stands between two
// quote characters, comments too.
export function stringsOf(src) {
  const out = [];
  let code = ''; // the source with its comments blanked
  let kept = 0;
  const add = (text, at, end) => out.push({ text, at, before: src.slice(Math.max(0, at - 60), at), after: src.slice(end, end + 10) });
  const open = []; // templates whose ${…} is being read
  let depth = 0;
  let i = 0;
  const readTemplate = () => { // the text of the innermost template from i on, to its end or its next ${ -> false: no end
    const t = open.at(-1);
    for (;;) {
      const stop = /[`\\]|\$\{/g;
      stop.lastIndex = i;
      const m = stop.exec(src);
      if (!m) return false;
      t.text += src.slice(i, m.index);
      i = m.index + (m[0] === '`' ? 1 : 2);
      if (m[0] === '\\') {
        t.text += src.slice(m.index, i);
        continue;
      }
      if (m[0] === '`') {
        open.pop();
        depth = t.depth;
        add(t.text, t.at, i);
        out.push(...betweenQuotes(t.text));
      } else {
        t.text += HOLE;
        t.depth = depth;
        depth = 0;
      }
      return true;
    }
  };
  for (const next = /['"`/{}]/g; ;) {
    next.lastIndex = i;
    const m = next.exec(src);
    if (!m) break;
    i = m.index;
    const c = m[0];
    if (QUOTED[c]) {
      QUOTED[c].lastIndex = i;
      const s = QUOTED[c].exec(src)?.[0];
      if (s) add(s.slice(1, -1), i, i + s.length);
      i += s?.length ?? 1;
    } else if (c === '`') {
      open.push({ text: '', at: i, depth });
      i++;
      if (!readTemplate()) break;
    } else if (c === '{') {
      depth++;
      i++;
    } else if (c === '}') {
      i++;
      if (depth) depth--;
      else if (open.length && !readTemplate()) break;
    } else if (src[i + 1] === '/' || src[i + 1] === '*') {
      const line = src[i + 1] === '/';
      const end = src.indexOf(line ? '\n' : '*/', i + 2);
      const next = end < 0 ? src.length : end + (line ? 0 : 2);
      code += src.slice(kept, i) + ' '.repeat(next - i);
      i = next;
      kept = i;
    } else {
      REGEX.lastIndex = i;
      i += (startsRegex(src, i) && REGEX.exec(src)?.[0].length) || 1;
    }
  }
  return open.length ? { strings: betweenQuotes(src), code: src } : { strings: out, code: code + src.slice(kept) };
}

// --- the paths a source holds ----------------------------------------------------------------------------------------

const slashes = (s) => s.replace(/\\\\?/g, '/');
const holed = (s) => slashes(s.replace(/\$\{[^}]*\}/g, HOLE));
// The arguments of a call: [{ text, at: its offset in s }]
function argsOf(s) {
  const out = [];
  let depth = 0;
  let quote = '';
  let from = 0;
  const end = (k) => {
    const raw = s.slice(from, k);
    if (raw.trim()) out.push({ text: raw.trim(), at: from + raw.length - raw.trimStart().length });
    from = k + 1;
  };
  for (let k = 0; k < s.length; k++) {
    const c = s[k];
    if (quote) quote = c === quote ? '' : quote;
    else if ('\'"`'.includes(c)) quote = c;
    else if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c)) depth--;
    else if (c === ',' && !depth) end(k);
  }
  end(s.length);
  return out;
}
const up = (p) => (p === HERE || /(?:^|\/)\.\.\/*$/.test(p) ? `${p}/..` : p.includes('/') ? p.replace(/\/+[^/]*\/*$/, '') : HOLE);
// An expression as a path: HERE/… when it starts at the file's own directory; HOLE stands for what cannot be read
function valueOf(expr, known) {
  const x = expr.trim();
  const lit = /^(['"`])([^'"`]*)\1$/.exec(x);
  if (lit) {
    const start = lit[1] === '`' && /^\$\{([\w$]+)\}/.exec(lit[2]);
    return start && known.get(start[1]) ? known.get(start[1]) + holed(lit[2].slice(start[0].length)) : holed(lit[2]);
  }
  if (/^(?:__dirname|import\.meta\.dirname)$/.test(x)) return HERE;
  if (/^(?:__filename|import\.meta\.(?:url|filename))$/.test(x)) return `${HERE}/${HOLE}`;
  if (/^[\w$]+$/.test(x)) return known.get(x) ?? HOLE;
  const call = /^(?:[\w$]+\.)*(join|resolve|dirname|fileURLToPath|normalize|native|realpathSync)\(([\s\S]*)\)$/.exec(x);
  if (call) {
    const parts = argsOf(call[2]).map((a) => valueOf(a.text, known));
    if (call[1] === 'dirname') return up(parts[0] ?? HOLE);
    if (call[1] !== 'join' && call[1] !== 'resolve') return parts[0] ?? HOLE;
    return parts.slice(Math.max(0, parts.findLastIndex((p) => p.startsWith(HERE)))).join('/');
  }
  const url = /^new URL\(([\s\S]*)\)(?:\.\w+)?$/.exec(x);
  if (url) {
    const [p, base] = argsOf(url[1]);
    return base?.text === 'import.meta.url' ? `${HERE}/${valueOf(p.text, known)}` : HOLE;
  }
  const either = x.split(/\s*(?:\|\||\?\?)\s*/);
  if (either.length > 1) return either.map((a) => valueOf(a, known)).find((v) => v !== HOLE) ?? HOLE;
  const sum = /^([\w$]+)\s*\+\s*((['"`])[^'"`]*\3)$/.exec(x);
  return sum ? valueOf(sum[1], known) + valueOf(sum[2], known) : HOLE;
}

// The constants of a source that are paths -> Map(name -> valueOf; HOLE where two have one name; one on a line of its own goes
// before one with a type or over several lines, which may be a value of another function)
function constantsOf(code) {
  const known = new Map();
  const plain = new Set();
  for (const [, name, type, call, rest] of code.matchAll(CONSTANT)) {
    const value = call ?? rest;
    const v = PATH_VALUE.test(value) ? valueOf(value.replace(/\s*\/\/.*$/, ''), known) : HOLE;
    const own = !type && !value.includes('\n');
    if (known.has(name) && own === plain.has(name)) known.set(name, known.get(name) === v ? v : HOLE);
    else if (v !== HOLE && (own || !known.has(name))) known.set(name, v);
    if (own && known.has(name)) plain.add(name);
  }
  return known;
}

const IN_IMPORT = String.raw`(?:\bfrom|\bimport|\brequire(?:\.resolve)?\s*\(|\bimport\s*\(|\b\w*[mM]ock\w*\s*\()\s*`;
const IMPORT = new RegExp(`${IN_IMPORT}$`);
const RAW_IMPORT = new RegExp(`${IN_IMPORT}(['"\`])(\\.\\.?(?:/[^'"\`\\n]*)?)\\1`, 'g');
const LOADS_CODE = /\b(?:URL|fork|Worker)\s*\(\s*$/;
const BALANCED = String.raw`(?:[^()]|\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\)){0,600}`;
const COMPUTED_LOAD = new RegExp(String.raw`\b(?:require(?:\.resolve)?|import)\s*\(\s*(?!['"\`])(${BALANCED})\)`, 'g');
const PATH_CALL = new RegExp(String.raw`\b(?:join|resolve)\((${BALANCED})\)`, 'g');
// (a call over several lines, and a type before the =, too: its words and the spaces between them apart, since a comment there is
// thousands of spaces by now, and a pattern that could share them out took 10 s for one file)
const CONSTANT = new RegExp(String.raw`(?:^|[;{}])[ \t]*(?:export\s+)?(?:const|let|var)\s+([\w$]+)(\s*:\s*[\w$.<>[\]|]+(?: +[\w$.<>[\]|]+)*)?\s*=\s*(?:(?=((?:[\w$]+\.)*(?:join|resolve|dirname|fileURLToPath|new URL)\(${BALANCED}\)(?:\.\w+)?)\s*(?:;|\n|$))|((?:[^;\n'"\`]|'[^'\n]*'|"[^"\n]*"|\`[^\`\n]*\`)+))`, 'gm');
const PATH_VALUE = /\b(?:join|resolve|dirname|URL|__dirname|fileURLToPath|realpathSync)\b|^\s*(?:`\$\{|[\w$]+\s*\+)/;
// a string that starts a program, or gives flags to one: every path in it counts
const COMMAND = /^\s*-|\b(?:node|tsx|ts-node|bun|deno|python3?|bash|sh|electron|pwsh|powershell)(?:\.exe)?\s/;
const NAMED = /[\w)\]\0]\.[A-Za-z][\w-]*$/; // a name with an extension
// another machine's address, an installed package
const FOREIGN = /^\/\/|(?:^|\/)node_modules\/|^(?!file:)[a-z][a-z0-9+.-]*:\/\/(?!localhost|127\.|\[|0\.0|\0)/i;
const LISTS = /\b(?:readdir|opendir|glob|globby)(?:Sync|\.sync)?\s*\(|\bfast-glob\b|['"`](?:ls-files|ls-tree|grep)['"`]|\bgit (?:ls-files|ls-tree|grep)\b/;
const WHOLE_TREE = /['"`]ls-files['"`]\s*(?:,\s*['"`]-z['"`]\s*)?\]|\bgit ls-files(?: -z)?['"`]/;
const LISTING = /\b(?:readdir|opendir|glob|globby|walk)\w*\(\s*$|ls-files|ls-tree|grep/; // the text before a directory that is listed there
// the text before a word that is kept under a name, and before one that is only compared with something, or a property's name
const KEPT = /(?:(?<![=!<>])=|\|\||\?\?|\bcwd['"]?\s*:)\s*$/;
const COMPARED = /(?:[=!]==?|\bcase)\s*$|[\w$\])]\[\s*$/;
// a call its argument is handed to; not one that only builds a longer path of it
const HANDED = String.raw`(?<!\b(?:join|resolve|relative|dirname|existsSync))\(\s*`;

// -> { refs: [{ p, here, load, spec, whole }], words, dirs, lists, wholeTree, computed }. A ref: p, a path with HOLE for the parts
// only the run knows; here: from the file's own directory; load: 'import' (an import, a require, a mock), 'run' (a URL, a
// worker, a fork, Vite's import.meta.glob) or ''; spec: a bare import; whole: a text with spaces, a path only as it stands.
// words: the bare words. dirs: paths that may name a directory: { v, plain: from the project's root or a package's, word: one
// word, given: handed to a function by itself, said: part of a text, held: one word that is a value and no more, run: from the
// folder the tests run in ('./docs'), glob: a pattern from there with no folder in it ('**/*.js') }. computed: code is loaded by
// a name nobody can read here. cwd: it asks for the folder it runs in.
export function pathsOf(src, { markup = false } = {}) {
  const refs = new Map();
  const dirs = [];
  const words = new Set();
  const add = (v, o = {}) => {
    const here = v.startsWith(HERE);
    const p = here ? v.slice(1).replace(/^\/+/, '') || '.' : v;
    if (/[^\0./]/.test(p) || (here && (o.load || p !== '.'))) refs.set(`${p}|${here}|${o.load ?? ''}|${o.spec ?? ''}|${o.whole ?? ''}`, { p, here, load: '', ...o });
  };
  // an import is found wherever it stands, also where the scanner loses its way
  for (const m of src.matchAll(RAW_IMPORT)) add(`${HERE}/${holed(m[2])}`, { load: 'import', text: true });
  const parts = new Set(); // where the literal arguments of a path call stand: they are read as parts of it
  let computed = false;
  const { strings, code } = markup ? { strings: betweenQuotes(src), code: '' } : stringsOf(src);
  const viteGlob = /\bimport\.meta\.glob\b/.test(src);
  const known = constantsOf(code); // the file's constants that are paths
  if (!markup) {
    const handed = new RegExp(`${HANDED}$`);
    for (const m of code.matchAll(PATH_CALL)) {
      const args = argsOf(m[1]);
      const v = valueOf(m[0], known);
      if (args.length < 2 && !v.startsWith(HERE)) continue; // ['a', 'b'].join('/'), path.resolve('src/x.js'): a string by itself
      const before = code.slice(Math.max(0, m.index - 40), m.index).replace(/(?:[\w$]+\.)+$/, '');
      add(v, IMPORT.test(before) ? { load: 'import' } : LOADS_CODE.test(before) ? { load: 'run' } : {});
      dirs.push({ v, given: handed.test(before) });
      const start = m.index + m[0].indexOf('(') + 1;
      for (const a of args) if (/^(['"`])[^'"`]*\1$/.test(a.text)) parts.add(start + a.at);
    }
    for (const m of code.matchAll(/`\$\{([\w$]+)\}(\/[^`\s]*)`/g)) if (known.get(m[1])?.startsWith(HERE)) add(known.get(m[1]) + holed(m[2]));
    const isGiven = (name) => new RegExp(String.raw`${HANDED}${name}\s*[,)]`).test(code);
    for (const [name, v] of known) if (v.startsWith(HERE)) dirs.push({ v, given: isGiven(escRe(name)) });
    if (/\b(?:__dirname|import\.meta\.(?:dirname|url))\b/.test(code)) dirs.push({ v: HERE, given: isGiven(String.raw`(?:__dirname|import\.meta\.dirname|new URL\((['"])\.\/?\1,\s*import\.meta\.url\))`) });
    computed = [...code.matchAll(COMPUTED_LOAD)].some((m) => valueOf(argsOf(m[1])[0]?.text ?? '""', known).includes(HOLE));
  }
  for (const { text, at, before, after } of strings) {
    if (!text || text.length > 2000) continue;
    let s = slashes(text);
    if (s.endsWith('/') && /^\s*\+/.test(after)) s += HOLE;
    if (/^\.\w[\w.-]*$/.test(s) && /[\w$)\]]\s*\+\s*$/.test(before)) s = HOLE + s; // name + '.json'
    if (/\s/.test(s)) {
      if (s.includes('\n')) continue;
      const end = /[^\s'"=:(]*\/[^\s'"]*$/.exec(s)?.[0]; // 'git grep -l TODO docs/'
      if (end && !/^\.{0,2}\//.test(end) && !FOREIGN.test(end)) dirs.push({ v: end.replace(/\/?\*.*$/, ''), plain: true, said: true });
      if (NAMED.test(s)) add(s, { whole: true });
      if (COMMAND.test(s)) for (const t of s.split(/[\s=,;()<>|&!]+/)) if ((t.includes('/') || NAMED.test(t)) && !FOREIGN.test(t)) add(/^\.\.?\//.test(t) ? `${HERE}/${t}` : t);
      continue;
    }
    if (FOREIGN.test(s)) continue;
    // a query or a hash is no part of the file's name (H6-9: './config.js?fresh', Vite's './worker.js?url')
    s = s[0] + s.slice(1).replace(/[?#].*$/, '');
    const load = IMPORT.test(before) ? 'import' : LOADS_CODE.test(before) ? 'run' : '';
    if (load === 'import' && !/^\.{0,2}\/|^\.\.?$/.test(s)) {
      if (!s.startsWith(HOLE) && !BUILTIN.has(s) && !s.startsWith('node:')) add(s, { load, spec: true });
      continue;
    }
    for (const t of new Set([s, ...(/[=,:]/.test(s) ? s.split(/[=,:]+/) : [])])) {
      if (!t || FOREIGN.test(t)) continue;
      if (parts.has(at)) {
        words.add(t);
        continue;
      }
      const relative = /^\.\.?(?:\/|$)/.test(t);
      // one word is a directory's name only where it is handed on ('src', in a call or a list) or kept (const DOCS = 'docs',
      // { cwd: 'docs' }), never in `=== 'test'`; any other value ({ dir: 'docs' }) may be one for a document (placersOf)
      const one = !/\//.test(t);
      const kept = one && KEPT.test(before);
      if (/^(?:\.\/)?\*/.test(t) && t.includes('/') && !t.includes(HOLE)) dirs.push({ v: '', glob: (t === s ? slashes(text) : t).replace(/^\.\//, '') }); // with its ?
      if (!relative && !t.includes(HOLE) && (!one || kept || /(?:[(,]|(?<![\w$\])])\[)\s*$/.test(before))) dirs.push({ v: t.replace(/\/?\*.*$/, ''), plain: true, word: one && !kept && !LISTING.test(before) });
      else if (!relative && !t.includes(HOLE) && !COMPARED.test(before)) dirs.push({ v: t, plain: true, word: true, held: true });
      else if (/^\.\/?$/.test(t) && LISTING.test(before)) dirs.push({ v: '.', given: true });
      else if (relative) {
        dirs.push({ v: `${HERE}/${t.replace(/\/?\*.*$/, '')}`, given: false, text: true });
        if (!load && /^(?:\.\.?\/)+(?!\.\.?(?:\/|$))[^/*]/.test(t)) dirs.push({ v: t.replace(/\/?\*.*$/, ''), run: true }); // never '.' alone: name.split('.')
      }
      else if (t.includes(HOLE) && t.includes('/')) dirs.push({ v: t.replace(/\/?\*.*$/, ''), plain: true, said: !LISTING.test(before) });
      if (relative) {
        if (viteGlob && t.includes('*')) add(`${HERE}/${t.replace(/\*+/g, HOLE)}`, { load: 'run' });
        else if (load || t.includes('/')) add(`${HERE}/${t}`, { load, text: true });
      } else if (!/^\/?[^/]*$/.test(t) || NAMED.test(t)) add(t, { load });
      else words.add(t.replace(/^\//, ''));
    }
  }
  // path.join(root, 'docs', lang), `docs/${lang}`: the folder before the part only the run knows is named as well
  for (const d of [...dirs]) {
    const v = d.v.replace(/(?:\/[^/]*\0[^/]*)+\/?$/, '');
    if (v !== d.v && /(?:^|\/)(?!\.\.?$)[^/\0\x01]+$/.test(v)) dirs.push({ ...d, v });
  }
  return { refs: [...refs.values()], words, dirs, lists: LISTS.test(code), wholeTree: WHOLE_TREE.test(code), computed, cwd: /\bprocess\.cwd\(\)/.test(code) };
}

// --- the aliases of the project's configs ---------------------------------------------------------------------------------

// GitHub #61 (v0.13.2): an import by a name of the project's own config. '@/lib/x' reads as a path without any, but a named
// alias ('@shared/types') tied every file of that bare name together, the everyday words again (types, page, table), and one
// that stands for a file or a folder of another name ('@contract', '$lib/server' for its index) led nowhere: with another test
// on that file, the tests that reach it by the alias were passed by.
const RUNNER_CONFIG = /^(?:vite|vitest|jest)\.config\.(?:[cm]?[jt]s|json)$|^vitest\.(?:workspace|projects)\./;
// What stands between the bracket at s[from] and the one that closes it
function blockAt(s, from) {
  let depth = 0;
  let quote = '';
  for (let k = from; k < s.length; k++) {
    const c = s[k];
    if (quote) quote = c === quote ? '' : quote;
    else if ('\'"`'.includes(c)) quote = c;
    else if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c) && --depth === 0) return s.slice(from + 1, k);
  }
  return '';
}
// The properties of an object literal's inside: [[name, the text of its value]]
const propsOf = (s) => argsOf(s).flatMap(({ text }) => {
  const m = /^(?:(['"`])([^'"`]*)\1|([\w$]+))\s*:\s*([\s\S]+)$/.exec(text);
  return m ? [[m[2] ?? m[3], m[4]]] : [];
});
const stringsIn = (v) => (typeof v === 'string' ? [v] : v && typeof v === 'object' ? Object.values(v).flatMap(stringsIn) : []);
// -> [{ dir: the directory of the config, key, to: [paths from the project's root] }], a * in both for the rest of the name:
// compilerOptions.paths and baseUrl of tsconfig*.json and jsconfig.json (one that `extends` another goes by that one's own, in
// its directory), package.json's imports, resolve.alias of a vite or vitest config and jest's moduleNameMapper, as far as
// their text tells. Not read: an alias a plugin or a file of its own adds.
function aliasesOf(all, readFile) {
  const out = [];
  for (const f of all) {
    const base = P.basename(f);
    const ts = /^[jt]sconfig[^/]*\.json$/.test(base);
    const pkg = base === 'package.json';
    if ((!ts && !pkg && !RUNNER_CONFIG.test(base)) || f.includes('node_modules/')) continue;
    const dir = P.dirname(f) === '.' ? '' : P.dirname(f);
    const { code } = stringsOf(String(readFile(f) ?? '').replace(/^\uFEFF/, ''));
    const add = (key, to, from = '.') => {
      const paths = to.map((t) => P.normalize(P.join(dir, from, t))).filter((t) => !t.startsWith('..'));
      if (paths.length) out.push({ dir, key, to: paths });
    };
    if (ts || pkg) {
      let c = null;
      try {
        c = JSON.parse(code.replace(/,(\s*[}\]])/g, '$1'));
      } catch { /* not one this can read */ }
      const own = ts ? c?.compilerOptions : null;
      const baseUrl = typeof own?.baseUrl === 'string' ? own.baseUrl : null;
      for (const [key, to] of Object.entries((ts ? own?.paths : c?.imports) ?? {})) add(key, stringsIn(to), baseUrl ?? '.');
      if (baseUrl !== null) add('*', ['*'], baseUrl);
      if (ts) continue;
    }
    const known = constantsOf(code);
    // vite takes a name for itself and for what stands behind it
    const alias = (key, expr) => {
      const v = valueOf(expr.replace(/\bprocess\.cwd\(\)/g, '__dirname'), known);
      const literal = /^['"`]/.test(expr.trim());
      if (!key || v.includes(HOLE) || (literal && !/^\.{0,2}\//.test(v)) || /^[A-Za-z]:/.test(v)) return; // a package under another name
      const to = v.replace(HERE, '.').replace(/^\/+/, '').replace(/\/$/, '');
      add(key.replace(/\/$/, ''), [to]);
      add(`${key.replace(/\/$/, '')}/*`, [`${to}/*`]);
    };
    for (const m of code.matchAll(/\b(alias|moduleNameMapper)\b['"]?\s*[:=]\s*(?=([{[]))/g)) {
      const block = blockAt(code, m.index + m[0].length);
      if (m[1] === 'alias' && m[2] === '{') for (const [key, expr] of propsOf(block)) alias(key, expr);
      else if (m[1] === 'alias') {
        for (const { text } of argsOf(block)) {
          const { find, replacement } = Object.fromEntries(propsOf(blockAt(text, 0)));
          const key = /^(['"`])([^'"`]*)\1$/.exec(find ?? '')?.[2]; // not a regular expression
          if (key && replacement) alias(key, replacement);
        }
      } else {
        for (const [raw, expr] of propsOf(block)) {
          const key = /^\^?([^\\()[\]{}|*+?^$]+)(\(\.[*+]\))?\$?$/.exec(raw.replace(/\\+(?=[^\w\\])/g, ''));
          const to = [...expr.matchAll(/(['"`])(?:<rootDir>|\.)\/([^'"`]*)\1/g)].map((x) => x[2].replace('$1', '*'));
          if (key) add(key[1] + (key[2] ? '*' : ''), to);
        }
      }
    }
  }
  return out;
}
// What an alias makes of an imported name: its paths, [] when it is not this alias's
function byAlias({ key, to }, spec) {
  const star = key.indexOf('*');
  if (star < 0) return spec === key ? to : [];
  const end = key.slice(star + 1);
  if (spec.length < key.length - 1 || !spec.startsWith(key.slice(0, star)) || !spec.endsWith(end)) return [];
  const rest = spec.slice(star, spec.length - end.length);
  return to.map((t) => t.replace('*', () => rest));
}

// --- who names whom -----------------------------------------------------------------------------------------------------

const KIND = (ext) => (/^[cm]?[jt]sx?$/.test(ext) ? 'js' : /^(?:css|scss|sass|less|styl)$/.test(ext) ? 'css' : ext);
const extOf = (f) => /\.([^./]+)$/.exec(f)?.[1] ?? '';
// Whether the last part of a path names a file of that name: with its extension, one a build makes of it, or none
const sameName = (r, f) => r === f || noExt(f) === r || Boolean(extOf(r) && KIND(extOf(r)) === KIND(extOf(f)) && noExt(r) === noExt(f));
// Whether two paths agree in every directory both name, from the end
const sameEnd = (a, b) => {
  for (let i = 2; i <= Math.min(a.length, b.length); i++) if (a.at(-i) !== b.at(-i)) return false;
  return true;
};

// A glob as a regular expression over a path: **, *, ? and {a,b}; what else it may hold ([a-z], !(x)) stands for anything there
const globOf = (g) => g.replace(/\*\*\/|\*\*|\*|\?|\{[^{}]*\}|[[(!+@][^/]*|[^*?{[(!+@]+|\{/g, (t) => ({ '**/': '(?:.*/)?', '**': '.*', '*': '[^/]*', '?': '[^/]' }[t] ?? (/^\{.*\}$/.test(t) ? `(?:${t.slice(1, -1).split(',').map((x) => globOf(x.trim())).join('|')})` : /^[[(!+@]/.test(t) ? '[^/]*' : escRe(t))));

// The test a snapshot belongs to: __snapshots__/a.test.js.snap (jest, vitest), a.test.js.snapshot (node:test)
const SNAPSHOT = /^(.*?)(?:__snapshots__\/)?([^/]+)\.snap(?:shot)?$/;

// `files`: the files whose text is read; `all`: every file of the project; `packages`: its package.json files ({ dir, main, name,
// deps }); `isTest(file)`. All paths are relative to one root. ->
// - closure(x, first, guesses): x and every file that leads to it, through any number of files (`first`: files that lead to it
//   some other way, their own importers with them; `guesses`: also through a path that may mean another file);
// - readersOf(x): the files that read x because they list a directory above it, or every file of a name ('**/*.js');
// - placersOf(x): the tests that name a directory above x by its path;
// - namedBy(x): the files that hold an exact path to x (relative, or from their own directory);
// - uses(f): the files f holds an exact path to
export function reachOf({ files, all = files, packages = [], readFile, isTest = () => false }) {
  const known = new Set(all);
  const nested = packages.filter((p) => p.dir).map((p) => p.dir);
  const byName = new Map(packages.filter((p) => p.name).map((p) => [p.name, p.dir]));
  const installed = new Set(packages.flatMap((p) => p.deps ?? []).filter((d) => !byName.has(d)));
  const main = P.normalize(packages.find((p) => p.dir === '')?.main || 'index.js').replace(/\/$/, '');
  const dirNames = new Map(); // a directory's last part -> the directories of that name
  for (const f of all) for (let d = P.dirname(f); d !== '.' && !setOf(dirNames, P.basename(d)).has(d); d = P.dirname(d)) setOf(dirNames, P.basename(d)).add(d);
  const isDir = (d) => Boolean(dirNames.get(P.basename(d))?.has(d));
  const byStem = new Map();
  for (const f of all) for (const k of new Set([P.basename(f), noExt(P.basename(f))])) setOf(byStem, k).add(f);

  const exact = new Map(); // a file, or the path without extension that leads to it -> Map(who names it -> the file it is now)
  const folder = new Map(); // a directory imported as such -> who
  const ends = new Map(); // the bare name a path ends in -> { f, R: its parts, loose: every file of that name, guess, dir: only what lies under it }
  const fits = []; // { f, re, word: only the files whose names are held, part: what of a name is, guess }: paths with an unknown part
  const about = new Map(); // a file -> what pathsOf read in it
  const uses = new Map(); // a file -> the files it names by an exact path

  // the file a path without a hole leads to: itself, with an extension, another JavaScript one (./a.js is a.ts), a folder's index
  const leadsTo = (p) => (known.has(p) ? p : [...JS_EXTS.map((e) => p + e), ...(JS_RE.test(p) ? JS_EXTS.map((e) => noJs(p) + e) : []), ...JS_EXTS.map((e) => `${p}/index${e}`)].find((x) => known.has(x)) ?? null);
  const under = (dir, x) => !dir || x.startsWith(`${dir}/`);
  const packageOf = (f) => nested.filter((d) => under(d, f)).sort((a, b) => b.length - a.length)[0] ?? '';
  // the last directory of the project on the way to a path that leads to no file: what a build makes there is made of files below it
  const startOf = (p) => {
    let d = P.dirname(p);
    while (d !== '.' && !isDir(d)) d = P.dirname(d);
    return d === '.' ? '' : d;
  };
  const nameEnd = (f, segs, { spec = false, whole = false, strict = whole, dir = null } = {}) => {
    let R = segs.filter((x) => x && x !== '.' && x !== '..');
    if (!R.length || R.includes('node_modules')) return;
    if (R.length > 1 && /^[@~#$]$/.test(R[0])) R = R.slice(1); // '@/lib/x': the project's own root under another name
    else if (spec && R.length === 1) R = [R[0].replace(/^[@~#$](?=.)/, '')];
    const last = R.at(-1);
    const names = new Set([last, noExt(last)]);
    const ending = (r, at = '') => [...names].some((k) => [...(byStem.get(k) ?? [])].some((h) => sameName(last, P.basename(h)) && under(at, h) && sameEnd(r, h.split('/'))));
    // no file of the project ends so: a build's output (dist/cli.js, dist/cli), an alias, a package's folder; then the bare name counts
    // One that ends so somewhere else, in a fixture that is a package itself, is not what the package's own build makes: both count
    const found = ending(R);
    const made = found && /^(?:dist|build|out|output)$/.test(R[0]) && !isDir(P.join(packageOf(f), R[0]));
    const loose = (!found || made) && !strict && (spec || /^(?:js|css|vue|svelte)$/.test(KIND(extOf(last))) || R.slice(0, -1).some((x) => OUTPUT.test(x) && !dirNames.has(x)));
    const link = (o) => { for (const k of names) setOf(ends, k).add({ f, ...o }); };
    if (!loose || R.length < 2 || !/^index(?:\.|$)/.test(last)) return link({ R, loose });
    if (made) link({ R, loose: false });
    if (installed.has(R[0]) || installed.has(`${R[0]}/${R[1]}`)) return; // 'left-pad/index.js'
    // an index has its folder's name: as much of the path counts as some file ends in ('dist/server/index.js' is the server/index);
    // where that is nothing ('dist/index.js'), it may be any index the build could have taken, a guess
    const own = packageOf(f);
    const at = startOf(P.join(own, ...R));
    const below = dir ?? (at === own ? startOf(R.join('/')) || own : at);
    let r = R.slice(1);
    while (r.length > 1 && !ending(r, below)) r = r.slice(1);
    link({ R: r, guess: r.length < 2, dir: below });
  };
  // f names the file at full, which is `to` now (null: none)
  const pointAt = (f, full, to, load) => {
    if (to !== full || load) exact.set(noJs(full), (exact.get(noJs(full)) ?? new Map()).set(f, to));
    if (!to) return;
    exact.set(to, (exact.get(to) ?? new Map()).set(f, to));
    setOf(uses, f).add(to);
  };
  const fitting = (dir, rest) => new RegExp(`${dir === null ? '(?:^|/)' : `^${dir ? `${escRe(dir)}/` : ''}`}${rest.map((x, i) => (i < rest.length - 1 && x === HOLE ? '.*' : escRe(x).replaceAll(HOLE, '[^/]*'))).join('/').replace(/\\\.[cm]?[jt]sx?$/, '\\.[cm]?[jt]sx?')}${NAMED.test(rest.at(-1)) ? '' : '(?:\\.[^/]*)?'}$`);
  const aliases = aliasesOf(all, readFile);
  // What an import by an alias stands for, by the config nearest to the file (every other one after those above it):
  // -> [{ path, to: the file it leads to | null, above: the config lies above the file, own: in its package too }]; the names of
  // a baseUrl only where no other alias fits
  const aliased = (f, spec) => {
    const above = (a) => under(a.dir, f);
    const pack = packageOf(f);
    const all = aliases.map((a) => ({ a, paths: byAlias(a, spec).map((p) => ({ path: p, above: above(a), own: above(a) && (a.dir === pack || under(pack, a.dir)) })) })).filter((x) => x.paths.length);
    const dirs = [...new Set(all.filter((x) => above(x.a)).map((x) => x.a.dir))].sort((a, b) => b.length - a.length);
    const groups = [...dirs.map((d) => all.filter((x) => x.a.dir === d)), all.filter((x) => !above(x.a))];
    const ways = groups.flatMap((g) => [g.filter((x) => x.a.key !== '*'), g.filter((x) => x.a.key === '*')]).map((g) => g.flatMap((x) => x.paths));
    if (spec.includes(HOLE)) return ways.find((g) => g.length) ?? [];
    const led = ways.map((g) => g.map((x) => ({ ...x, to: leadsTo(x.path) })));
    return led.map((g) => g.filter((x) => x.to)).find((g) => g.length) ?? led.find((g) => g.length) ?? [];
  };
  const name = (f, r) => {
    const own = P.dirname(f);
    if (r.spec) {
      const at = aliased(f, r.p);
      const pkg = r.p.split('/').slice(0, r.p[0] === '@' ? 2 : 1).join('/');
      if (byName.has(pkg)) setOf(folder, byName.get(pkg) || WHOLE).add(f);
      const foreign = byName.has(pkg) || installed.has(pkg);
      if (r.p.includes(HOLE)) {
        for (const { path: p } of at) {
          const segs = p.split('/');
          const hole = segs.findIndex((x) => x.includes(HOLE));
          fits.push({ f, re: fitting(segs.slice(0, hole).join('/'), segs.slice(hole)), word: false });
        }
        // no config tells this alias, or only one that may not be this file's: by the directories behind it
        const rest = r.p.split('/').slice(1);
        // none there either (`@icons/${name}`): it fits every file whose name is held, so it is a guess, and of a test alone (as
        // `${name}.js` below)
        const bare = Boolean(rest[0]?.includes(HOLE));
        if (rest.length && !foreign && !at.some((x) => x.own) && (!bare || isTest(f))) fits.push({ f, re: fitting(null, rest), word: bare, guess: bare });
        return;
      }
      for (const { path: p, to } of at) pointAt(f, p, to, r.load);
      if (foreign) return;
      // another package's '@/lib/state' says nothing of this one's: the names count as if no config told it. One above the file's own
      // package may be its own too: then the files whose path ends so count beside, never every file of the bare name
      const led = at.filter((x) => x.to);
      if (!led.some((x) => x.own)) nameEnd(f, r.p.split('/'), { spec: true, dir: '', strict: led.some((x) => x.above) });
      return;
    }
    const segs = r.p.split('/');
    const hole = segs.findIndex((x) => x.includes(HOLE));
    const ran = r.load !== 'import' && r.p.startsWith('./'); // it may start at the folder the tests run in, its package's
    if (hole < 0) {
      if (!r.here) {
        if (segs.at(-1) && (segs.length > 1 || NAMED.test(r.p))) nameEnd(f, segs, r); // 'docs/' is a directory, '/auth/' a route
        return;
      }
      const full = P.normalize(P.join(own, r.p)).replace(/\/$/, '');
      if (full === '..' || full.startsWith('../')) return;
      const to = leadsTo(full);
      pointAt(f, full, to, r.load);
      // a folder: its index is above; a package's folder stands for all of the package, the root for its main file
      if (r.load === 'import' || (r.text && !r.p.endsWith('/') && !/^(?:\.\.?\/?)+$/.test(r.p))) {
        if (full === '.' || nested.includes(full)) setOf(folder, full === '.' ? '' : full).add(f);
      }
      // the root stands for its main file, which a build may make
      if (full === '.' && r.load === 'import' && !leadsTo(main)) nameEnd(f, main.split('/'), { dir: '' });
      if (to || full === '.' || isDir(full)) return;
      // it leads nowhere from here: a path meant from another directory (a program's working folder, a text for another file), or to
      // what a build makes ('../dist/cli', and '../dist' for the index in it)
      const names = segs.filter((x) => !/^\.\.?$/.test(x));
      if (names.length > 1 || NAMED.test(r.p)) nameEnd(f, names, { spec: r.load === 'import', dir: ran ? null : startOf(full) });
      if (r.load === 'import' && OUTPUT.test(names.at(-1))) nameEnd(f, [...names, 'index.js'], { dir: startOf(full) });
      return;
    }
    const last = segs.at(-1);
    const fixed = noExt(last).split(HOLE).some((x) => x.replace(/^\./, '').length > 1);
    if (r.here) {
      const from = (d) => P.normalize(P.join(d, ...segs.slice(0, hole), '.')).replace(/\/$/, '');
      const dir = ran && !isDir(from(own)) ? from(packageOf(f)) : from(own);
      if (dir === '..' || dir.startsWith('../')) return;
      const named = r.load || fixed || !last.includes(HOLE);
      fits.push({ f, re: fitting(dir === '.' ? '' : dir, segs.slice(hole)), word: !named });
      return;
    }
    const rest = segs.slice(segs.findLastIndex((x) => x.includes(HOLE)) + 1).filter((x) => x && !/^\.\.?$/.test(x));
    if (rest.length > 1 || (rest.length && NAMED.test(rest[0]))) nameEnd(f, rest, { dir: '' });
    else if (rest.length) about.get(f).words.add(rest[0]);
    else {
      // from an unknown start: by the directories just before the unknown name (`path.join(root, 'fixtures', name)`), or a fixed part of it
      const at = segs.slice(0, -1).findLastIndex((x) => x.includes(HOLE));
      const dirs = segs.slice(at + 1, -1).filter((x) => x && !/^\.\.?$/.test(x));
      if (dirs.length || (r.load && fixed)) fits.push({ f, re: fitting(null, [...dirs, last]), word: !(r.load && fixed) });
      // no folder of it can be read either (new URL(`${name}.json`, FIXTURES)): any file of that extension whose name is held, a guess.
      // Of code only where a test puts the name together: one source of a real project that builds `${name}.js` has the words of 200
      // files behind it, and brought 480 of 712 tests to a merge that 45 concerned
      else if (NAMED.test(last) && (isTest(f) || !JS_RE.test(last))) {
        const [head, tail] = [last.split(HOLE)[0], noJs(last).split(HOLE).at(-1)];
        fits.push({ f, re: fitting(null, [last]), word: true, guess: true, part: (base) => noJs(base).slice(head.length, tail ? -tail.length : undefined) });
      }
    }
  };
  for (const f of files) {
    const src = readFile(f);
    if (!src) continue;
    const a = pathsOf(src, { markup: !JS_RE.test(f) });
    about.set(f, a);
    for (const r of a.refs) name(f, r);
  }
  const usedBy = new Map();
  for (const [f, to] of uses) for (const x of to) setOf(usedBy, x).add(f);
  // the directories of the project a file names; after an unknown start one part is enough for any of that name (`one`: 'any',
  // 'scenarios'), for one at the top of a package ('top', path.join(process.cwd(), 'posts')), or for none
  const roots = ['', ...nested];
  const dirsNamed = (f, one) => {
    const own = P.dirname(f);
    const out = new Set();
    for (const { v, plain, word, given, said, held, run, glob } of about.get(f).dirs) {
      if (glob) continue;
      if (run) {
        const d = P.normalize(P.join(packageOf(f), v)).replace(/\/$/, '');
        if (isDir(d)) out.add(d);
        continue;
      }
      if (said || held || (word && !isTest(f))) continue; // ['feat', 'docs'] of a program is a list of words; a test hands 'docs' to its walk()
      const p = (v.includes(HOLE) ? v.replace(HERE, own) : P.normalize(v.replace(HERE, own) || '.')).replace(/\/$/, '');
      if (!p || p === HOLE) continue;
      if (p === '.' && !v.startsWith(HERE)) { // the folder a test runs in: its package's
        if (given && isTest(f)) out.add(nested.filter((d) => f.startsWith(`${d}/`)).sort((a, b) => b.length - a.length)[0] ?? '');
        continue;
      }
      if (p.includes(HOLE)) {
        const parts = p.split('/');
        const rest = parts.slice(parts.findLastIndex((x) => x.includes(HOLE)) + 1).filter((x) => x && !/^\.\.?$/.test(x));
        if (rest.length > (one === 'any' ? 0 : 1)) for (const d of dirNames.get(rest.at(-1)) ?? []) if (sameEnd(rest, d.split('/'))) out.add(d);
        if (rest.length === 1 && one === 'top') for (const r of roots) if (isDir(P.join(r, rest[0]))) out.add(P.join(r, rest[0]));
      } else if (plain || !v.startsWith(HERE)) {
        for (const r of roots) if (isDir(P.join(r, p))) out.add(P.join(r, p));
      } else if (p === '.' || own === p || own.startsWith(`${p}/`) ? given : isDir(p)) {
        out.add(p === '.' ? '' : p); // the tree the file itself stands in counts only when it is handed to a function
      }
    }
    return out;
  };
  const above = (x) => {
    const out = [''];
    for (let d = P.dirname(x); d !== '.'; d = P.dirname(d)) out.push(d);
    return out;
  };
  // a file lists or loads by itself, or by a helper it imports (walk(dir), load(name))
  const readers = new Map(); // a directory -> who lists it: they read every file under it
  const loaders = new Map(); // a directory -> who loads a file in it by a name nobody can read: those it holds as a word
  const walkers = new Map(); // a directory -> who lists it and loads what it finds
  const globs = []; // { f, re }: a test that lists by a pattern with no folder in it
  const listers = new Map(); // a source that lists -> every directory it names, one at the top by its name alone
  const does = (f, what) => [f, ...(uses.get(f) ?? [])].some((x) => about.get(x)?.[what]);
  for (const [f, a] of about) {
    const lists = does(f, 'lists');
    const loads = does(f, 'computed');
    // `git ls-files` of a program is about its own project only when it holds a path up out of its own directory; else about one it is given
    if (a.wholeTree && (isTest(f) || a.dirs.some(({ v, text }) => !text && new RegExp(`^${HERE}(?:/\\.{1,2})+/?$`).test(v) && v.includes('..')))) setOf(readers, '').add(f);
    if (a.lists && isTest(f)) for (const { glob } of a.dirs) if (glob) globs.push({ f, re: new RegExp(`^${[packageOf(f)].filter(Boolean).map((d) => `${escRe(d)}/`)}${globOf(glob)}$`) });
    if (lists && !isTest(f)) listers.set(f, dirsNamed(f, 'top'));
    if (lists) for (const d of isTest(f) || a.cwd ? listers.get(f) ?? dirsNamed(f, 'top') : dirsNamed(f, 'none')) setOf(a.lists && a.computed ? walkers : readers, d).add(f);
    if (loads) for (const d of dirsNamed(f, 'any')) setOf(loaders, d).add(f);
  }

  const holds = (f, base) => about.get(f).words.has(base) || about.get(f).words.has(noExt(base));
  // a file and all that import it, through any number of files: the name a helper reads by stands in one of these (fixture('rules'))
  const users = new Map();
  const usersOf = (f) => {
    if (!users.has(f)) {
      const seen = new Set([f]);
      for (const y of seen) for (const u of usedBy.get(y) ?? []) seen.add(u);
      users.set(f, seen);
    }
    return users.get(f);
  };
  const namedBy = (x) => {
    const out = new Set();
    for (const k of new Set([x, noJs(x), noExt(x), ...(/^index\./.test(P.basename(x)) ? [P.dirname(x)] : [])])) {
      // a path without extension that leads to another file of the same bare name is no link to this one, unless it is gone
      for (const [f, to] of exact.get(k) ?? []) if (!to || to === x || !known.has(x)) out.add(f);
    }
    out.delete(x);
    return out;
  };
  const links = new Map(); // a file -> { sure: who leads to it, guess: who may mean it }
  const linksOf = (x) => {
    if (links.has(x)) return links.get(x);
    const out = namedBy(x);
    const guess = new Set();
    const base = P.basename(x);
    const F = x.split('/');
    const index = /^index\./.test(base);
    const snap = SNAPSHOT.exec(x);
    if (snap && isTest(snap[1] + snap[2])) out.add(snap[1] + snap[2]);
    const inside = nested.filter((d) => x.startsWith(`${d}/`));
    const inFolder = isTest(x) ? [] : [...(inside.length ? inside : [WHOLE]), ...(noJs(x) === noJs(main) || noJs(x) === `${noJs(main)}/index` ? [''] : [])];
    for (const d of inFolder) for (const f of folder.get(d) ?? []) out.add(f);
    for (const k of new Set([base, noExt(base)])) for (const e of ends.get(k) ?? []) if (sameName(e.R.at(-1), base) && under(e.dir, x) && (e.loose || sameEnd(e.R, F))) (e.guess ? guess : out).add(e.f);
    // a folder's own name stands for its index ('@parts/button'; 'dist/server.js' may be made of src/server/index.ts)
    if (index && F.length > 1) for (const e of ends.get(F.at(-2)) ?? []) if (e.loose ? noJs(e.R.at(-1)) === F.at(-2) : e.R.at(-1) === F.at(-2) && sameEnd(e.R, F.slice(0, -1))) out.add(e.f);
    for (const p of fits) if (p.re.test(x)) for (const f of p.word ? [...usersOf(p.f)].filter((u) => holds(u, p.part ? p.part(base) : base)) : [p.f]) (p.guess ? guess : out).add(f);
    for (const f of loaders.get(P.dirname(x)) ?? []) if (holds(f, base)) out.add(f);
    for (const d of above(x)) for (const f of walkers.get(d) ?? []) out.add(f);
    out.delete(x);
    links.set(x, { sure: out, guess });
    return links.get(x);
  };
  // who reads x because it lists a directory above it: its text, so a file x is imported by does not count
  const readersOf = (x) => new Set([...above(x).flatMap((d) => [...(readers.get(d) ?? [])]), ...globs.filter((g) => g.re.test(x)).map((g) => g.f)].filter((f) => f !== x));
  // The tests that name a directory above x, for a document, which nothing imports: by its path or the end of it
  // ('docs/letters', path.join(root, 'docs', 'letters')), one word only for a directory at the top (walk('docs'), { dir: 'docs' });
  // and the sources that list one (a site's posts). v0.13.2 (#61, on a real project whose documents lie in docs/…/site/): any string that ended in the name of one of
  // these directories counted, so a 'site' in a helper of a hundred tests ran them all at every merge that wrote a document there.
  const placers = new Map();
  const placersOf = (x) => {
    const at = P.dirname(x);
    if (placers.has(at)) return placers.get(at);
    const dirs = above(x).filter(Boolean);
    const ends = (segs) => segs.length > 0 && dirs.some((d) => d === segs.join('/') || d.endsWith(`/${segs.join('/')}`));
    const out = new Set();
    for (const [f, a] of about) {
      if (!isTest(f)) {
        if (dirs.some((d) => listers.get(f)?.has(d))) out.add(f);
        continue;
      }
      const names = a.dirs.some(({ v, word, said, run }) => {
        if (run) return dirs.includes(P.normalize(P.join(packageOf(f), v)).replace(/\/$/, ''));
        if (v.startsWith(HERE) && !v.includes(HOLE)) return dirs.includes(P.normalize(v.replace(HERE, P.dirname(f))).replace(/\/$/, ''));
        const segs = v.split('/').filter((s) => s && s !== '.');
        const from = segs.findLastIndex((s) => s === '..' || s === HERE || s.includes(HOLE)) + 1;
        const rest = segs.slice(from);
        // one word of its own, or a route ('/site', `${url}/site`): a directory at the top, or none
        if (rest.length && (word || (said && rest.length < 2) || (!from && (segs.length < 2 || v.startsWith('/'))))) return roots.some((r) => dirs.includes(P.join(r, ...rest)));
        return ends(rest);
      });
      if (names) out.add(f);
    }
    placers.set(at, out);
    return out;
  };
  const closure = (x, first = [], guesses = false) => {
    const seen = new Set([x, ...first]);
    for (const y of seen) for (const f of [...linksOf(y).sure, ...(guesses ? linksOf(y).guess : [])]) seen.add(f);
    return seen;
  };
  return { closure, readersOf, placersOf, namedBy, uses: (f) => [...(uses.get(f) ?? [])], about };
}
