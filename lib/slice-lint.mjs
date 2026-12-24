import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { findPhaseDir, phaseArtifacts } from './phase-files.mjs';
import { frontList } from './plan-drafts.mjs';
import { canonId, gsdWaves, normPath, planEdges, planInfo, resolveDeps } from './exec-graph.mjs';
import { gsdCoreDir } from './paths.mjs';
import { readPhaseInfo } from './phase-signals.mjs';

// The deterministic check of a phase's slices (spec §6.3 step 4): no model. Per slice plan: size, GSD's own
// plan-structure verdict, task count, its files; for the phase: GSD's decision-coverage gate, and the edges of the
// graph exec-graph builds. A problem is { plan, kind, detail } (plan: the plan id, or null for the phase); a `gsd`
// problem means a check could not run, never something the slicer can fix.

export const SLICE_MAX_BYTES = 8192;
export const SLICE_MAX_TASKS = 5;
export const LINT_KINDS = Object.freeze(['phase', 'empty', 'size', 'structure', 'tasks', 'files', 'depends', 'expected_red', 'coverage', 'decisions', 'cycle', 'gsd']);

// One gsd-tools verdict verb. Without --raw: with it, verify plan-structure prints the word "valid" instead of its JSON.
// Exit 0 and 1 are verdicts with JSON on stdout; any other exit means gsd-tools could not look (69: file not found).
// -> { code, json } (json: the JSON from the first { or [ of stdout, or null), plus error (why it could not run: the
// spawn error's code, else stderr's first error line or its last line) when there is no verdict and something says why.
// #36: a verdict carries stderr when it wrote any (GSD's warnings about the decision bullets it could not read).
export function gsdVerdict(core, args, { cwd }) {
  const r = spawnSync(process.execPath, [path.join(core, 'bin', 'gsd-tools.cjs'), ...args, '--cwd', cwd], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 120000,
    killSignal: 'SIGKILL',
    maxBuffer: 64 * 1024 * 1024,
  });
  const out = String(r.stdout ?? '');
  const start = out.search(/[{[]/);
  let json = null;
  if (start >= 0) {
    try {
      json = JSON.parse(out.slice(start));
    } catch {
      json = null;
    }
  }
  const code = r.status ?? -1;
  const stderr = String(r.stderr ?? '');
  if ((code === 0 || code === 1) && json !== null) return stderr.trim() ? { code, json, stderr } : { code, json };
  // node's own crash report ends with "Node.js v…": its error line says more
  const err = stderr.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const error = r.error?.code ?? r.error?.message ?? (err.find((l) => /^\w*Error\b/.test(l)) ?? err.at(-1))?.slice(0, 300);
  return error ? { code, json, error } : { code, json };
}

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// GSD's and turbo's own planning files, which only gsd-tools and turbo's code write: every file right under .planning/
// (ROADMAP, STATE, REQUIREMENTS, PROJECT, config.json, GSD's runtime files), .planning/turbo/, .planning/workstreams/
// and the phase's own directory (its plans, summaries and reports). A project document deeper under .planning/ that the
// phase must change (B5 A/B: an older phase's UI-SPEC its criteria amend) is a file like any other.
export function ownPlanningFile(p, phaseDir) {
  if (p === '.planning') return true;
  if (!p.startsWith('.planning/')) return false;
  const rest = p.slice('.planning/'.length);
  return !rest.includes('/') || /^(turbo|workstreams)\//.test(rest) || p === phaseDir || p.startsWith(`${phaseDir}/`);
}

// Why a listed path is not one a slice may own: a glob or a directory, outside the project, not in its plain form,
// one of GSD's or turbo's own planning files; or null. phaseDir: the phase directory from the project root, with /.
// #15: brackets are literal: web frameworks name dynamic-route folders and files with them ([id], [...slug],
// [[...slug]], [id=integer], [id].js); only * and ? (never in a Windows file name) or a trailing / refuse.
export function slicePathProblem(p, phaseDir) {
  if (/[*?]/.test(p) || p.endsWith('/')) return 'a glob or a directory, not an exact path';
  const n = path.posix.normalize(p);
  if (/^([A-Za-z]:)?\//.test(p) || n === '..' || n.startsWith('../')) return 'outside the project';
  if (n !== p) return `write it as ${n}`;
  if (ownPlanningFile(p, phaseDir)) return 'GSD\'s or turbo\'s own planning file';
  return null;
}

// v0.13.1 (a project of turbo's user, 2026-12-23): a plan's expected_red, the tests its slice leaves red until a later slice
// renews what they read: ["<slice id>: <test file>", …]. -> [{ slice, file, raw }], slice null for an entry in another form
export function expectedReds(text) {
  return (frontList(text, 'expected_red') ?? []).map((raw) => {
    const m = /^(\S+?)\s*:\s+(\S.*)$/.exec(raw);
    return m ? { slice: m[1], file: normPath(m[2].trim()), raw } : { slice: null, file: null, raw };
  });
}

// GSD's warning line for a decision bullet it could not read (decisions.cjs parseDecisionLines), and the id it reads in
// the bullet's lead-in there
const UNREADABLE_LINE = /^parseDecisions: ignored unparseable decision bullet: (.*)$/;
const ATTEMPTED_ID = /\*\*\s*(D(?:[0-9][A-Za-z0-9]*)?-[A-Za-z0-9_-]*)/;
// #36: GSD could not read some decision bullets of the CONTEXT (could-not-parse). The detail leads with their count
// and ids (a card line holds 300 characters; GSD's message is longer); unreadable carries what GSD said for the owner's
// card (lib/build.mjs): the CONTEXT's file name, the ids (the verdict's, else the ones its warning lines show), the
// bullets as GSD read them and its message. Still a problem no slicer can fix (ownerProblem in lib/build.mjs).
function unreadableProblem(d, stderr, file) {
  const bullets = String(stderr ?? '').split(/\r?\n/).map((l) => UNREADABLE_LINE.exec(l.trim())?.[1]).filter(Boolean);
  const ids = Array.isArray(d.unreadable) && d.unreadable.length ? d.unreadable.map(String) : [...new Set(bullets.map((b) => ATTEMPTED_ID.exec(b)?.[1]).filter(Boolean))];
  const message = String(d.message || d.reason).replace(/\s+/g, ' ').trim();
  const n = bullets.length || ids.length;
  const detail = n ? `GSD cannot read ${n} decision bullet${n === 1 ? '' : 's'} of ${file}${ids.length ? `: ${ids.join(', ')}` : ''}` : message;
  return { plan: null, kind: 'decisions', detail, unreadable: { file, ids, bullets, message } };
}

// root, phase -> { ok, problems: [{ plan, kind, detail }], edges: [{ from, to, kind, why }] }. A decisions problem
// GSD could not read (could-not-parse) carries unreadable too (unreadableProblem).
// opts: gsd (args -> { code, json }, for tests), core (the GSD core directory; null: none), info (L1's readPhaseInfo).
export function lintSlices(root, phase, opts = {}) {
  const dir = findPhaseDir(root, phase);
  if (!dir) return { ok: false, problems: [{ plan: null, kind: 'phase', detail: `no directory for phase ${phase}` }], edges: [] };
  const rel = (p) => path.relative(root, p).split(path.sep).join('/');
  const relDir = rel(dir);
  const art = phaseArtifacts(dir);
  if (!art.plans.length) return { ok: false, problems: [{ plan: null, kind: 'empty', detail: `no slice plans in ${relDir}` }], edges: [] };
  const core = 'core' in opts ? opts.core : gsdCoreDir(root);
  const gsd = opts.gsd ?? (core ? (a) => gsdVerdict(core, a, { cwd: root }) : null);
  const problems = [];
  if (!gsd) problems.push({ plan: null, kind: 'gsd', detail: 'GSD core not found' });
  // a verdict, or null after recording why gsd-tools could not give one; out.stderr: what it wrote beside its verdict
  const verdict = (plan, args, out = {}) => {
    const r = gsd(args);
    out.stderr = String(r?.stderr ?? '');
    if ((r?.code === 0 || r?.code === 1) && isObj(r.json)) return r.json;
    const said = (isObj(r?.json) && (r.json.error || r.json.message || r.json.reason)) || r?.error;
    const why = said ? `: ${String(said).replace(/\s+/g, ' ').trim()}` : '';
    problems.push({ plan, kind: 'gsd', detail: `gsd-tools ${args[0]} ${args[1]}: exit ${r?.code ?? -1}${why}` });
    return null;
  };

  const plans = art.plans.map((p) => ({ id: p.id, text: fs.readFileSync(path.join(dir, p.file), 'utf8'), rel: `${relDir}/${p.file}`, done: p.hasSummary }));
  // #5: an executed plan (its SUMMARY written: an earlier round's, or plain GSD's in an adopted phase) is history that
  // no slicer may rewrite: no per-slice check, though it still counts for depends_on, coverage and the graph
  for (const p of plans.filter((x) => !x.done)) {
    const bytes = Buffer.byteLength(p.text);
    if (bytes > SLICE_MAX_BYTES) problems.push({ plan: p.id, kind: 'size', detail: `${bytes} bytes, more than ${SLICE_MAX_BYTES}` });
    const v = gsd ? verdict(p.id, ['verify', 'plan-structure', p.rel]) : null;
    if (v) {
      for (const e of Array.isArray(v.errors) ? v.errors : []) problems.push({ plan: p.id, kind: 'structure', detail: String(e) });
      // an early refusal (unreadable plan) carries errors but no task count: no task problem on top of it
      const n = Number(v.task_count);
      if ('task_count' in v && n > SLICE_MAX_TASKS) problems.push({ plan: p.id, kind: 'tasks', detail: `${n} tasks, more than ${SLICE_MAX_TASKS}` });
      else if ('task_count' in v && n === 0) problems.push({ plan: p.id, kind: 'tasks', detail: 'no tasks' });
    }
    const raw = [...(frontList(p.text, 'files_modified') ?? []), ...(frontList(p.text, 'files_deleted') ?? [])];
    // #15: a slicer that escaped the brackets of a dynamic-route path (\[id\]) is told the plain form before normPath
    // reads its backslashes as separators
    const escaped = raw.filter((f) => /\\[[\]]/.test(f));
    for (const f of escaped) problems.push({ plan: p.id, kind: 'files', detail: `${f}: write the brackets without backslashes: ${normPath(f.replace(/\\([[\]])/g, '$1'))}` });
    const files = [...new Set(raw.filter((f) => !escaped.includes(f)).map(normPath).filter(Boolean))];
    if (!files.length && !escaped.length) problems.push({ plan: p.id, kind: 'files', detail: 'lists no files' });
    for (const f of files) {
      const why = slicePathProblem(f, relDir);
      if (why) problems.push({ plan: p.id, kind: 'files', detail: `${f}: ${why}` });
    }
  }

  // depends_on tokens that name no slice of the phase (GSD drops them; the slicer meant something)
  const infos = plans.map((p) => planInfo(p.text, p.id));
  const done = new Set(plans.filter((p) => p.done).map((p) => canonId(p.id)));
  for (const { plan, token } of resolveDeps(infos).dropped.filter((d) => !done.has(canonId(d.plan)))) {
    const detail = canonId(token) === canonId(plan) ? 'depends_on names the slice itself' : `depends_on names ${token}, no slice of phase ${phase}`;
    problems.push({ plan, kind: 'depends', detail });
  }

  // GSD plan-phase's rule: every phase REQ-ID is in some plan's requirements frontmatter
  const info = opts.info ?? readPhaseInfo(root, phase);
  const listed = new Set(plans.flatMap((p) => frontList(p.text, 'requirements') ?? []).map((r) => r.trim()));
  for (const r of info.requirements ?? []) if (!listed.has(r.id)) problems.push({ plan: null, kind: 'coverage', detail: `${r.id} is in no slice's requirements` });

  if (gsd && art.context) {
    const out = {};
    const d = verdict(null, ['check', 'decision-coverage-plan', relDir, `${relDir}/${art.context}`], out);
    if (d && d.passed !== true && d.skipped !== true) {
      const uncovered = Array.isArray(d.uncovered) ? d.uncovered : [];
      if (uncovered.length) for (const u of uncovered) problems.push({ plan: null, kind: 'decisions', detail: `${u.id}${u.text ? ` (${u.text})` : ''} is cited by no slice` });
      else if (d.reason === 'could-not-parse') problems.push(unreadableProblem(d, out.stderr, art.context));
      else problems.push({ plan: null, kind: 'decisions', detail: String(d.message || d.reason || 'decision coverage gate failed') });
    }
  }

  let edges;
  try {
    gsdWaves(infos);
    edges = planEdges(infos);
  } catch (e) {
    problems.push({ plan: null, kind: 'cycle', detail: e.message });
    edges = null;
  }
  // expected_red: a slice of this phase that is built on this one (or it could be merged first and close nothing), and one
  // exact test file. (no graph, no answer: the cycle is the problem then)
  const idOf = new Map(plans.map((p) => [canonId(p.id), p.id]));
  const after = (id) => {
    const seen = new Set([canonId(id)]);
    for (const from of seen) for (const e of edges) if (canonId(e.from) === from) seen.add(canonId(e.to));
    return seen;
  };
  for (const p of edges ? plans.filter((x) => !x.done) : []) {
    for (const { slice, file, raw } of expectedReds(p.text)) {
      const why = !slice ? 'write each entry as "<slice id>: <test file>"'
        : !idOf.has(canonId(slice)) ? `${slice} is no slice of phase ${phase}`
          : canonId(slice) === canonId(p.id) ? 'names the slice itself'
            : !after(p.id).has(canonId(slice)) ? `${slice} does not depend on this slice, so it may be merged before it`
              : slicePathProblem(file, relDir);
      if (why) problems.push({ plan: p.id, kind: 'expected_red', detail: `expected_red ${raw}: ${why}` });
    }
  }
  edges ??= [];
  return { ok: problems.length === 0, problems, edges };
}

// The problems as the one revision message code sends to the slicer's session. A gsd problem is not the slicer's to fix
// (code stops or retries), so it is refused here.
export function formatProblems(problems) {
  if (problems.some((p) => p.kind === 'gsd')) throw new Error('formatProblems: gsd problems mean the check could not run; stop or retry, never send them to the slicer');
  const lines = problems.map((p) => `- ${p.plan ?? 'phase'} ${p.kind}: ${p.detail}`);
  return `The code check of your slice plans found these problems. Fix exactly these in the plan files, change nothing else, and end with your one-line-per-plan list again:\n${lines.join('\n')}\n`;
}
