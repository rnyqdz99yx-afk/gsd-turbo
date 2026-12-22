#!/usr/bin/env node
// The turbo-view visual check (spec §9.4: the pane can only be seen in a real terminal). Without arguments it builds
// a demo project and a copy of the mod in a new temporary directory and prints the command that opens them in
// Claude Code. The mod then runs this same file as its turbo-run (TURBO_VIEW_BIN): `view --json` plays a scripted
// run that changes every few reads, and `answer …` records what the pane sends. Nothing outside that directory is
// written; the demo project's state lives in its .planning/turbo/.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { answerToast, bandLine, paneLines, render, toastsFor, wordsFor } from '../mod/hooks/view-model.mjs';

const SELF = fileURLToPath(import.meta.url);
const REPO = path.dirname(path.dirname(SELF));
const STATE = 'demo-state.json';
const ANSWERS = 'demo-answers.jsonl';
const CYCLE = 16;
const MIN = 60000;
// What the owner types into Other… for the argument check: quotes, a flag and a trailing backslash must reach
// turbo-run as this one argument, with --by pane (check compares it with what the fake recorded).
export const PROBE = 'a" --by telegram "b \\';

// The demo project's commits, as a project writes them (conventional commits, its own jargon): the pane counts them by
// kind and never shows a subject.
const COMMITS = ['feat(32): export page lists every chat', 'fix(32): WR-07 the stop reason is kept', 'docs(phase-32): export ledger'];

// The scripted run's texts, synthetic, in the language the demo runs in.
const TEXT = {
  en: {
    q1: 'Deploy phase 32 after green CI?', ctx1: 'Users see the change once it is deployed; Stop keeps the phase waiting.', yes: 'Yes, by the gate', stop: 'Stop',
    q2: 'Does the export page look right?', accept: 'Accept if the checks pass', show: 'Stop and show me',
    round: (n) => `Demo, round ${n}`, again: 'The questions are open again; the earlier answers were recorded.',
    commits: COMMITS,
  },
  ru: {
    q1: 'Деплой фазы 32 после зелёного CI?', ctx1: 'После деплоя изменения увидят пользователи; «Стоп» оставит фазу ждать.', yes: 'Да, по гейту', stop: 'Стоп',
    q2: 'Страница экспорта выглядит верно?', accept: 'Принять, если проверки прошли', show: 'Остановиться и показать мне',
    round: (n) => `Демо, круг ${n}`, again: 'Вопросы снова открыты, прежние ответы записаны.',
    commits: COMMITS,
  },
};

// The view a scripted run shows at its tick-th read (1-based, repeating every 16 reads). Phase 32 runs on the build
// path, as a fresh install runs an eligible phase (#01122): in the middle of its build step, 6 of its 9 parts merged,
// two at work and one waiting; at read 4 a part is merged, the waiting one starts and the second question appears;
// at 7 every part is merged, the phase runs all its tests and CI turns red (the phase fixes it itself, attempt 1 of 2;
// green again once the phase is done); the lane stops at the first question at 10 (that question then says the phase
// waits for it) and is done at 13. From the second round on
// the questions say so (the round in the question, a context line), so a question answered before and back again is
// never taken for a lost answer.
export function demoView({ tick, lang = 'en', startedAt, now, answered = {}, lanes = 1 }) {
  const t = TEXT[lang === 'ru' ? 'ru' : 'en'];
  const s = ((tick - 1) % CYCLE) + 1;
  const round = Math.floor((tick - 1) / CYCLE) + 1;
  const ask = (text) => (round > 1 ? `${t.round(round)}: ${text}` : text);
  const context = (text) => (round > 1 ? `${t.again}${text ? ` ${text}` : ''}` : text);
  const iso = (ms) => new Date(ms).toISOString();
  const status = s >= 13 ? 'done' : s >= 10 ? 'needs-owner' : 'running';
  // the build as turbo-run view carries it (lib/view.mjs buildOf): its step, its parts merged, each part at work with
  // its session's last action, the step's own session, why it no longer runs (over)
  const step = s >= 13 ? 'close' : s >= 7 ? 'tests' : 'build';
  const merged = s >= 7 ? 9 : s >= 4 ? 7 : 6;
  const part = (id, action, fromMs) => ({ id, state: 'running', question: null, action, elapsedMs: now - fromMs, lastAt: iso(now - 20000) });
  const editing = { tool: 'Edit', detail: 'lib/export.mjs' };
  const testing = { tool: 'Bash', detail: 'node --test test/export.test.mjs' };
  const parts = step !== 'build' ? [] : s >= 4
    ? [part('32-08', testing, startedAt - 2 * MIN), part('32-09', editing, startedAt)]
    : [part('32-07', editing, startedAt - 6 * MIN), part('32-08', testing, startedAt - 2 * MIN)];
  const build = {
    step, round: 0, red: false, redOff: 0, limitAt: null, hold: null, merged, total: 9, waiting: step === 'build' && s < 4 ? 1 : 0,
    fixRound: step === 'tests' ? 1 : 0, skipped: ['research'], owner: false, slices: parts,
    // the fixer of the red CI (the tests step's own session) while the phase fixes it
    session: step === 'tests' && status === 'running' ? { role: 'fixer', action: testing, elapsedMs: now - startedAt + MIN, lastAt: iso(now - 20000) } : null,
    over: status === 'done' ? 'done' : null,
  };
  const questions = [
    { id: 'q1', phase: '32', plan: '32-09', task: '3', kind: 'decision', header: 'Deploy', question: ask(t.q1), context: context(t.ctx1), options: [{ label: t.yes, recommended: true }, { label: t.stop }], allowOther: true, state: 'open', rev: 1, stopped: status === 'needs-owner' },
    ...(s >= 4 ? [{ id: 'q2', phase: '32', plan: '32-10', task: '1', kind: 'human-verify', header: 'Check', question: ask(t.q2), context: context(''), options: [{ label: t.accept }, { label: t.show }], allowOther: true, state: 'open', rev: 1 }] : []),
  ].filter((q) => !answered[q.id]);
  const view = {
    v: 1,
    at: iso(now),
    supervisor: { running: true, pid: 4242, finished: false, halted: false, failingSince: null, updatedAt: iso(now) },
    range: { from: '32', to: '34' },
    lanes: [{
      // a build lane has no session of its own: no transcript, no last activity, no helpers (its parts' sessions are
      // under build)
      phase: '32', step: status === 'done' ? null : 'freshness', done: [], notes: {}, status, reason: status === 'needs-owner' ? 'owner question 32-09-t3' : '', sessionId: null, mode: 'full',
      launchedAt: iso(startedAt - 72 * MIN), elapsedMs: now - startedAt + 72 * MIN, transcript: null, lastAt: null, quiet: false,
      agents: [],
      push: { outcome: 'pushed', sha: s >= 13 ? 'c3d4e5f' : s >= 7 ? 'b2c3d4e' : 'a1b2c3d', at: iso(now), ci: s >= 7 && s < 13 ? 'red' : 'green' },
      plans: { done: merged, total: 9 },
      ci: { fixes: s >= 7 ? 1 : 0, rounds: 2 },
      build,
    }],
    questions,
    // the scheduler's next phase (supervisor.json next): phase 33 depends on phase 32
    next: { phase: '33', why: 'deps', waitsFor: ['32'], gate: null },
    commits: ['b2c3d4e', 'a1b2c3d', '9f8e7d6'].map((sha, i) => ({ sha, at: iso(now - [12, 40, 125][i] * MIN), subject: t.commits[i] })),
    attended: [],
    // the zone of the machine the demo runs on, as turbo-run view carries the owner's
    ui: { lang: lang === 'ru' ? 'ru' : 'en', refreshSeconds: 3, utcOffsetMinutes: -new Date(now).getTimezoneOffset() },
  };
  return lanes === 3 ? threeLanes(view, { tick, startedAt, now }) : view;
}

// The same run with three lanes in slots (Stage 4): phase 32 in lane 1 as above, phase 33 in lane 2 at its quality
// checks with a reviewer at work, and the prep of phase 35 in lane 3; phase 34 waits for phase 32 (the same files), as
// the scheduler writes it to supervisor.json next. The two new lanes stay calm, so the pane shows each as its line (the
// phase lane's steps under it) and opens lane 1, where the question is.
function threeLanes(view, { tick, startedAt, now }) {
  const iso = (ms) => new Date(ms).toISOString();
  const calm = (over) => ({ done: [], notes: {}, status: 'running', reason: '', mode: 'full', transcript: null, lastAt: iso(now - 20000), quiet: false, push: null, ci: { fixes: 0, rounds: 2 }, held: null, ...over });
  const reviewer = { agentId: 'b1', type: 'gsd-code-reviewer', description: '', plan: null, task: null, model: 'opus', worktreeBranch: null, state: 'running', action: { tool: 'Grep', detail: 'export' }, startedAt: iso(startedAt - 3 * MIN), lastAt: iso(now - 20000), elapsedMs: now - startedAt + 3 * MIN, tokens: 30000 + tick * 500, sessionId: 'demo', transcript: 'demo' };
  return {
    ...view,
    lanes: [
      { ...view.lanes[0], key: '32', job: 'phase', slot: 1 },
      calm({ key: '33', job: 'phase', slot: 2, phase: '33', step: 'fanout', sessionId: 'demo0002', launchedAt: iso(startedAt - 25 * MIN), elapsedMs: now - startedAt + 25 * MIN, agents: [reviewer], plans: { done: 2, total: 4 } }),
      calm({ key: 'prep-35', job: 'prep', slot: 3, phase: '35', step: 'discuss', sessionId: 'demo0003', launchedAt: iso(startedAt - 4 * MIN), elapsedMs: now - startedAt + 4 * MIN, agents: [], plans: null }),
    ],
    next: { phase: '34', why: 'areas', waitsFor: ['32'], gate: null },
  };
}

const flag = (args, name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

// The fake turbo-run, called by the mod in the demo project: view --json and answer. Returns { code, stdout, stderr }.
// Arguments read in order, as turbo-run reads them: a value flag takes the next argument whatever it says, so an
// answer text that reads --by or --project stays the text. Returns { flags, positional }.
const VALUE_FLAGS = new Set(['--project', '--option', '--text', '--by', '--rev']);
function readArgs(args) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    if (VALUE_FLAGS.has(args[i])) flags[args[i]] ??= args[++i];
    else if (!args[i].startsWith('--')) positional.push(args[i]);
  }
  return { flags, positional };
}

export function fakeTurboRun(argv, cwd, now = Date.now()) {
  const { flags, positional: args } = readArgs(argv);
  const flag = (_, name) => flags[name];
  // the mod names the project with --project and runs this script in the clone
  const dir = path.join(flags['--project'] ?? cwd, '.planning', 'turbo');
  const file = path.join(dir, STATE);
  const state = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (args[0] === 'view') {
    state.tick += 1;
    // a new round of the script brings the answered questions back, so the owner can answer again
    if (state.tick > 1 && (state.tick - 1) % CYCLE === 0) state.answered = {};
    fs.writeFileSync(file, JSON.stringify(state));
    return { code: 0, stdout: JSON.stringify(demoView({ tick: state.tick, lang: state.lang, startedAt: state.startedAt, now, answered: state.answered, lanes: state.lanes ?? 1 })), stderr: '' };
  }
  // the replies of S1's arbiter (docs/plans/2026-10-11-stage-3-s1-owner-channel.md, Contracts), one line on stdout:
  // exit 0 answered, 3 already answered (checked before --rev), 4 changed since it was shown, 1 refused, 2 usage
  if (args[0] === 'answer') {
    const [, , id] = args;
    const option = flag(args, '--option');
    const text = flag(args, '--text');
    const by = flag(args, '--by') ?? 'session';
    const q = demoView({ tick: state.tick, lang: state.lang, startedAt: state.startedAt, now, lanes: state.lanes ?? 1 }).questions.find((x) => x.id === id);
    if (!q) return { code: 1, stdout: `refused: no question ${id}\n`, stderr: '' };
    const prior = state.answered[id];
    if (prior) return { code: 3, stdout: `already answered: ${prior.answer}, ${prior.by}, ${prior.at}\n`, stderr: '' };
    const shown = flag(args, '--rev');
    if (shown !== undefined && Number(shown) !== q.rev) return { code: 4, stdout: `changed: question ${id} changed since it was shown (now rev ${q.rev}, shown rev ${shown}); read it again and answer the new version\n`, stderr: '' };
    const answer = text ?? q.options[Number(option) - 1]?.label;
    if (!answer) return { code: 2, stdout: `usage: question ${id} has no option ${option}\n`, stderr: '' };
    const at = new Date(now).toISOString();
    state.answered[id] = { answer, by, at };
    fs.writeFileSync(file, JSON.stringify(state));
    fs.appendFileSync(path.join(dir, ANSWERS), `${JSON.stringify({ id, option: option ?? null, text: text ?? null, by, at })}\n`);
    return { code: 0, stdout: `answered ${id}: ${answer}, ${by}, ${at}\n`, stderr: '' };
  }
  return { code: 2, stdout: '', stderr: 'the demo turbo-run knows view --json and answer only\n' };
}

// The demo directory: project/.planning/turbo/ with the scripted run's state, and turbo-view/, a copy of the mod
// without its tests (Claude Code writes type files into a mod loaded with --plugin-dir; they land there).
export function setupDemo({ dir, lang = 'en', lanes = 1, repoDir = REPO, now = Date.now() }) {
  const project = path.join(dir, 'project');
  fs.mkdirSync(path.join(project, '.planning', 'turbo'), { recursive: true });
  fs.writeFileSync(path.join(project, '.planning', 'turbo', 'config.json'), `${JSON.stringify({ lang, view: { refresh_seconds: 3 } }, null, 2)}\n`);
  fs.writeFileSync(path.join(project, '.planning', 'turbo', STATE), JSON.stringify({ tick: 0, lang, lanes: lanes === 3 ? 3 : 1, startedAt: now, answered: {} }));
  const mod = path.join(dir, 'turbo-view');
  fs.cpSync(path.join(repoDir, 'mod'), mod, { recursive: true, filter: (src) => !/\.test\.[cm]?[jt]sx?$/.test(src) });
  return { project, mod };
}

// What the owner runs and checks; the expected pane, band and toast texts come from the mod's own view model.
export function instructions({ dir, project, mod, lang = 'en', lanes = 1, self = SELF }) {
  const win = (p) => p.replace(/\//g, '\\');
  const first = demoView({ tick: 1, lang, startedAt: 0, now: 0, lanes });
  const pane = paneLines(render(first)).map((l) => (l ? `       ${l}` : ''));
  const buttons = pane.find((l) => l.includes('[')).trim().replace(/^│\s*/, '');
  const other = `[${wordsFor(first).other}]`;
  const labels = first.questions[0].options.map((o) => o.label);
  // the toasts of the first 13 reads, as the mod raises them (nothing is answered in this run of the script)
  const reads = Array.from({ length: 13 }, (_, i) => demoView({ tick: i + 1, lang, startedAt: 0, now: (i + 1) * 3000, lanes }));
  const toasts = reads.flatMap((v, i) => toastsFor(reads[i - 1] ?? null, v).map((x) => `     read ${i + 1}: "${x}"`));
  const again = demoView({ tick: CYCLE + 1, lang, startedAt: 0, now: 0, lanes }).questions[0].question;
  return [
    `turbo-view visual check — demo in ${dir}${lanes === 3 ? ' (3 lanes)' : ''}`,
    '',
    'Open it in Claude Code (2.1.290 or newer), in a terminal at least 144 columns wide (point 8 checks a narrower one):',
    // TURBO_VIEW_BIN is set for that one claude only: a later claude in the same window must run the real turbo-run
    `  bash / Git Bash:  (cd "${project}" && TURBO_VIEW_BIN="${self}" claude --plugin-dir "${mod}")`,
    `  PowerShell:       Push-Location "${win(project)}"; try { $env:TURBO_VIEW_BIN = "${win(self)}"; claude --plugin-dir "${win(mod)}" } finally { Remove-Item Env:TURBO_VIEW_BIN; Pop-Location }`,
    'Accept the trust prompt for the demo folder. Then check:',
    '  1. Within 3 s the pane opens by itself on the right and reads as below (the times grow every 3 s): the verdict',
    '     line first (its phase in bold, its build step, its time dim, "needs your answer" in amber), the parts as a',
    '     bar with the count and what they do, each part at work with what its session does and for how long; the',
    '     question in a rounded amber card that says it can be answered ahead, bold, its context dim, the recommended',
    '     option ★ in the accent colour, Other… on its own row; then what comes next (the build steps ahead, to phase',
    '     33) and when you are needed (green when nothing is), the phase steps (done dim with a green ✓, the current one',
    '     bold, the rest dim), the latest changes counted by kind with the age of the last, and the supervisor, dim:',
    ...(lanes === 3 ? ['     With three lanes the verdict comes first, then one line for the run (lanes, questions, the next phase and', '     why it waits), then a block per lane: lane 1, where the question is, open, its steps on one line over its bar;', '     lanes 2 and 3, calm: lane 2 its line and its steps, lane 3, a prep, its line alone. No list of steps, and what', '     comes next says only when you are needed:'] : []),
    ...pane,
    `  2. The band above the prompt reads "${bandLine(first)}", in amber.`,
    '  3. Over the next 40 s, these toasts; from read 7 an amber line says CI is red and the phase fixes it itself; at',
    '     read 10 the band and the verdict turn red and the first question\'s card turns red: "the phase waits for this',
    '     answer"; at read 13 the phase is done (green):',
    ...toasts,
    `     The script repeats every 16 reads: from read 17 each question says "${again}"`,
    '     and its context says the questions are open again, so an answered question that is back is no lost answer.',
    `  4. Focus the pane (click it, or Ctrl+X then Tab), Tab to [${buttons.split('  ')[1].slice(1, -1)}], press Enter: a toast`,
    `     "${answerToast(first, { code: 0, sent: labels[1] })} · <local time HH:MM>", and the question leaves the pane within 3 s.`,
    `  5. On the second question press ${other} and type, slowly over a few seconds: проверка 👍 — the text stays`,
    `     while the pane redraws every 3 s. Then Enter: "${answerToast(first, { code: 0, sent: 'проверка 👍' })} · <local time>".`,
    `     Both answers are in ${path.join(project, '.planning', 'turbo', ANSWERS)}.`,
    '  6. The argument check. When the script repeats (read 17, about 50 s in), the first question is back: press',
    `     ${other} on it, type exactly the next line, and press Enter:`,
    `     ${PROBE}`,
    `     Then, in another terminal, run:  node "${self}" check "${project}"`,
    '     It prints "ok: the answer arrived as one argument, by pane" when the text reached turbo-run unchanged.',
    '  7. Close the pane (Ctrl+X then X): it does not come back by itself; /turbo-view opens it again.',
    '  8. In a new session in a terminal narrower than 144 columns the pane does not open by itself: the band ends with',
    `     "${wordsFor(first).paneHint}". Type any message: the pane opens with it (/turbo-view opens it too).`,
    `For the ${lang === 'ru' ? 'English' : 'Russian'} texts run this script again with --lang ${lang === 'ru' ? 'en' : 'ru'}${lanes === 3 ? '' : '; for three lanes at once, with --lanes 3'}. When done, exit Claude Code and delete the demo folder.`,
  ].join('\n');
}

function isMain() {
  try {
    return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(SELF);
  } catch {
    return false;
  }
}

// The argument check: whether the fake turbo-run recorded PROBE, as one argument and by the pane, in the project.
export function checkProbe(project) {
  let answers = [];
  try {
    answers = fs.readFileSync(path.join(project, '.planning', 'turbo', ANSWERS), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    // nothing answered yet
  }
  if (answers.some((a) => a.text === PROBE && a.by === 'pane')) return { code: 0, stdout: `ok: the answer arrived as one argument, by pane: ${JSON.stringify(PROBE)}\n` };
  const got = answers.filter((a) => a.text !== null).map((a) => `${JSON.stringify(a.text)} by ${a.by}`);
  return { code: 1, stdout: `MISMATCH: no answer with the text ${JSON.stringify(PROBE)} by pane; recorded: ${got.join('; ') || 'none'}\n` };
}

if (isMain()) {
  const args = process.argv.slice(2);
  if (args[0] === 'view' || args[0] === 'answer' || args[0] === 'check') {
    const r = args[0] === 'check' ? { stderr: '', ...checkProbe(path.resolve(args[1] ?? '.')) } : fakeTurboRun(args, process.cwd());
    process.stdout.write(r.stdout);
    process.stderr.write(r.stderr);
    process.exitCode = r.code;
  } else {
    const lang = flag(args, '--lang') === 'ru' ? 'ru' : 'en';
    const lanes = flag(args, '--lanes') === '3' ? 3 : 1;
    const dir = flag(args, '--dir') ? path.resolve(flag(args, '--dir')) : fs.mkdtempSync(path.join(os.tmpdir(), 'turbo-view-demo-'));
    process.stdout.write(`${instructions({ dir, lang, lanes, ...setupDemo({ dir, lang, lanes }) })}\n`);
  }
}
