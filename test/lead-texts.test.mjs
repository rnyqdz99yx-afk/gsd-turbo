import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import * as pane from '../mod/hooks/view-model.mjs';
import { closedLine } from '../lib/adopt.mjs';
import { AnswerRefused, answerQuestion } from '../lib/answers.mjs';
import { formatBack, runAwayCommand } from '../lib/away.mjs';
import { haltQuestion, stepPrompt } from '../lib/build.mjs';
import { LEAD_ASK_RULE, laneSystemPrompt } from '../lib/lane-prompt.mjs';
import { ownerQuestionText } from '../lib/roles.mjs';
import { describeConfig, notesFor, planChanges, SET_UP, WAYS } from '../lib/workflow-config.mjs';
import { DEFAULTS, deepMerge, initConfig } from '../lib/config.mjs';
import { leadOffer } from '../lib/lead-offer.mjs';
import { withoutCommands } from '../lib/lead.mjs';
import { MESSAGE_KEYS, msg } from '../lib/messages.mjs';
import { raisePushCard } from '../lib/push.mjs';
import { buildQuestion, laneQuestion, readQuestions, refreshQuestions, stopQuestion, writeQuestions } from '../lib/questions.mjs';
import { reportsLine, recordFailure } from '../lib/report.mjs';
import { statusWords } from '../lib/status-words.mjs';
import { LEAD_TEXTS, TEXTS } from '../lib/telegram.mjs';
import { ownerRequest } from '../lib/uat.mjs';
import { updateNotice } from '../lib/update.mjs';
import { LEAD_TEXT, TEXT, buildView, formatView, openQuestions } from '../lib/view.mjs';
import { agree } from './helpers/agree.mjs';
import { tmpDir } from './helpers/tmp.mjs';

// v0.13.0: where Claude leads the project (config lead) whatever a person reads names no turbo command and no window to
// open. Every table of such words is walked whole, so a text added to one later is held to it too; and what is built from
// them is read as it comes out. What only the leading session reads (a card's details, the start page, the skills) may
// name the commands it runs.
const COMMAND = /\/turbo-[a-z]|turbo-run|claude (?:attach|stop|--resume|-r\b)|(?:&&|cd "[^"]*" ;?) ?claude|new Claude Code window|новом окне|\/gsd-/;
const clean = (text, where) => {
  assert.equal(typeof text, 'string', where);
  assert.ok(!COMMAND.test(text), `${where}: ${text}`);
};
const SAMPLES = [['3', ['4', '5'], 'prod-deploy', 7], [2, 5, 1], [['3'], ['4']], [true, ['3', '4']], ['helper', '3m', 2], [{ why: 'x', at: 'y', phase: '3', text: 'q', question: 'q', option: 'o', undo: 'turbo-run answer 3 a --undo', last: false, n: 1, m: 2 }, 'x'], [{ last: true, n: 1, m: 2 }], []];
// Every string of a table, and every function's text for each kind of arguments it takes.
function walk(table, where) {
  let seen = 0;
  for (const [k, v] of Object.entries(table)) {
    const at = `${where}.${k}`;
    if (v === null || v === undefined) continue;
    if (typeof v === 'string') {
      clean(v, at);
      seen++;
    } else if (typeof v === 'function') {
      let ran = 0;
      for (const args of SAMPLES) {
        let said;
        try {
          said = v(...args);
        } catch {
          continue;
        }
        ran++;
        if (said !== null && said !== undefined) for (const s of [said].flat()) if (typeof s === 'string') clean(s, at);
      }
      assert.ok(ran, `${at}: no sample fits it, so nobody read its text`);
      seen++;
    } else if (typeof v === 'object') seen += walk(v, at);
  }
  return seen;
}
const LANGS = ['en', 'ru'];

test('every table of words a person reads, walked whole in both languages: the live view, the pane, Telegram, status', () => {
  for (const lang of LANGS) {
    assert.ok(walk(LEAD_TEXT[lang], `view.${lang}`) > 100);
    assert.ok(walk(pane.LEAD_TEXT[lang], `pane.${lang}`) > 120);
    assert.ok(walk(LEAD_TEXTS[lang], `telegram.${lang}`) > 15);
  }
  assert.ok(walk(statusWords(true), 'status') > 15);
  // the walk sees what it looks for: the same tables without lead do name commands
  for (const [name, table] of [['view', TEXT.ru], ['pane', pane.TEXT.ru], ['telegram', TEXTS.en], ['status', statusWords(false)]]) assert.throws(() => walk(table, name), /turbo-|claude|новом окне/, name);
  // the live view and the pane say the same words, as their other words do
  for (const lang of LANGS) {
    for (const k of Object.keys(TEXT[lang])) {
      if (typeof LEAD_TEXT[lang][k] === 'string') assert.equal(pane.LEAD_TEXT[lang][k], LEAD_TEXT[lang][k], k);
      if (typeof LEAD_TEXT[lang][k] === 'function') assert.equal(String(pane.LEAD_TEXT[lang][k]), String(LEAD_TEXT[lang][k]), k);
    }
    assert.equal(pane.LEAD_TEXT[lang].need.stalled('x'), LEAD_TEXT[lang].need.stalled('x'));
    assert.deepEqual([pane.LEAD_TEXT[lang].undoHow, pane.LEAD_TEXT[lang].verdict.damaged, pane.LEAD_TEXT[lang].need.halted], [LEAD_TEXT[lang].undoHow, LEAD_TEXT[lang].verdict.damaged, LEAD_TEXT[lang].need.halted]);
  }
});

test('every notification, desktop and Telegram, in both languages; without lead each is as it was', () => {
  const vars = { phase: '93', reason: 'owner question 93-01-t2: a login', minutes: 20, wakes: 2, id: 'abc', n: 2, list: '93-01 T2: which one?', turboRun: 'node turbo-run.mjs', file: 'f.md', names: 'a', more: 1, slot: 'D:/x.turbo/lane-1', config: 'c', log: 'l', restarts: 3, dir: 'D:/x', phases: '3, 4', undo: 'turbo-run answer 3 a --undo', range: '3–4', dep: '2', error: 'x', why: 'untrusted', project: 'app', since: '10:00', start: '/turbo-autonomous', reboot: '1', remote: 'origin', branch: 'main', findings: 'a.env', refusal: 'r1', count: 2, tries: 3, sha: 'abc', runs: 'ci', rounds: 2, repo: '', commit: 'abc', gate: 'prod-deploy', holder: '4', k: 1, line: 'open claude in D:/x once', action: '/gsd-verify-work 93', question: 'Which?', option: 'A', files: 'x', head: 'x' };
  assert.ok(MESSAGE_KEYS.length > 30);
  let named = 0;
  for (const lang of LANGS) {
    for (const key of MESSAGE_KEYS) {
      for (const v of [vars, { ...vars, reason: '', why: 'failed', reboot: '', error: '', slot: '', n: 1, more: 0 }]) {
        const m = msg(lang, key, v, { lead: true });
        clean(`${m.title} ${m.body}`, `${lang} ${key}`);
        assert.ok(m.title && m.body && !/undefined|\{\w+\}/.test(m.title + m.body), key);
      }
      const plain = msg(lang, key, vars);
      if (COMMAND.test(`${plain.title} ${plain.body}`)) named++;
    }
  }
  assert.ok(named > 40, 'the plain ones do name commands');
  assert.equal(msg('ru', 'laneHalted', vars).body, 'Перезапусков без продвижения: 3; супервизор остановился. Лог: l. Попробовать снова: /turbo-autonomous resume 93');
  // a recorded reason or error that names a command loses that part, and only that
  assert.equal(msg('en', 'laneNeedsOwner', { phase: '3', reason: 'items 1, 2 were not tested; if they stay, confirm: turbo-run uat defer 3 1,2; or test them now' }, { lead: true }).body, "items 1, 2 were not tested; if they stay, confirm: or test them now. The rest is in the project's chat with Claude.");
  // the lane markup's title keeps its rule
  assert.match(msg('en', 'questionsReady', { ...vars, phase: 'annotate' }, { lead: true }).title, /^Lane markup/);
});

const SITTING = { task: 2, kind: 'human-action', gate: 'blocking-human', decision: '', context: '', options: [], resumeSignal: 'Type "done"', whatBuilt: '', howToVerify: '', action: 'Conduct the live session with the owner', instructions: 'The orchestrator conducts this step together with the owner in an attended session.', verification: '' };
function sittingProject(lead, lang = 'en') {
  const root = tmpDir('sitting');
  fs.mkdirSync(path.join(root, '.planning', 'phases', '93-live'), { recursive: true });
  initConfig(root, { lang, lead });
  agree(root, { lead: true });
  const plan = `---\nphase: 93-live\nplan: 01\n---\n<tasks>\n<task type="checkpoint:human-action" gate="blocking-human">\n  <name>Task 2: Live sitting</name>\n  <action>The orchestrator conducts this live sitting together with the owner.</action>\n  <instructions>The live sitting needs the owner's replies while it runs.</instructions>\n  <resume-signal>Type "done"</resume-signal>\n</task>\n</tasks>\n`;
  fs.writeFileSync(path.join(root, '.planning', 'phases', '93-live', '93-01-PLAN.md'), plan);
  return root;
}

test('a live sitting: its card ahead and at the stop, every refusal of an answer to it, and a card written before the way changed', () => {
  for (const lang of LANGS) {
    for (const stopped of [false, true]) {
      const q = buildQuestion(SITTING, { phase: '93', plan: '93-01', lang, lead: true, stopped });
      assert.equal(q.sitting, true);
      for (const t of [q.question, ...q.options.flatMap((o) => [o.label, o.description])]) clean(t, `${lang} ${stopped}`);
    }
    const root = sittingProject(true, lang);
    const [ahead] = refreshQuestions(root, '93', { lang });
    assert.equal(ahead.sitting, true, 'the plan holds a sitting');
    assert.match(ahead.options[0].description, lang === 'ru' ? /Claude проведёт его вместе с вами в чате проекта/ : /Claude then does it together with you in the project's chat/);
    stopQuestion(root, '93', ahead.id, { agentId: 'a1', lang });
    const [q] = openQuestions(root);
    assert.match(q.question, lang === 'ru' ? /^Этому шагу нужны вы на несколько минут\. Когда будете готовы, напишите об этом в чат проекта с Claude/ : /^This step needs you for a few minutes\. When you are ready, write so in the project's chat with Claude/);
    for (const o of [{ option: 1 }, { text: 'done' }]) {
      assert.throws(() => answerQuestion({ root, phase: '93', id: q.id, by: 'pane', commit: () => ({}), ...o }), (e) => {
        clean(e.message, 'refusal');
        // the pane and Telegram say it in the owner's language
        const toast = pane.answerToast({ ui: { lang, lead: true } }, { code: 1, stdout: `refused: ${e.message}` });
        clean(toast, 'toast');
        if (o.text) assert.match(toast, lang === 'ru' ? /нужны вы на несколько минут: напишите в чат проекта с Claude/ : /needs you for a few minutes: write in the project's chat with Claude/);
        return e instanceof AnswerRefused;
      });
    }
    // the card of a phase that stopped before the user chose the way, and after they left it
    const setLead = (lead) => initLead(root, lead);
    setLead(false);
    assert.match(openQuestions(root)[0].question, /\/turbo-autonomous attend 93/);
    const old = readQuestions(root, '93').map((x) => ({ ...x, question: buildOld(lang) }));
    writeQuestions(root, '93', old);
    assert.match(openQuestions(root)[0].question, /\/turbo-autonomous attend 93/);
    setLead(true);
    clean(openQuestions(root)[0].question, 'an old card');
  }
});
const buildOld = (lang) => (lang === 'ru' ? 'Нужен живой сеанс с вами: запустите /turbo-autonomous attend 93 в новом окне Claude Code — там фаза проведёт этот шаг вместе с вами. Кнопки «Сделано» здесь нет: шаг проходит только в таком сеансе.' : 'A live sitting with you: run /turbo-autonomous attend 93 in a new Claude Code window, and the phase conducts this step there together with you. There is no Done here: the step happens only in that sitting.');
function initLead(root, lead) {
  const file = path.join(root, '.planning', 'turbo', 'config.json');
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), lead }));
}

test('the build\'s and the push card, the acceptance request, the way back from away, the update, the reports: nothing to type', () => {
  for (const lang of LANGS) {
    for (const kind of ['red', 'verify', 'slice', 'review', 'integrate', 'session']) {
      const q = haltQuestion(kind, { phase: '93', lang, lead: true });
      assert.doesNotThrow(() => laneQuestion({ ...q, phase: '93', id: 'ask-1', lang, planIds: [] }), `${kind}: a card turbo itself would refuse`);
      for (const t of [q.question, q.context ?? '', ...q.options.flatMap((o) => [o.label, o.description])]) clean(t, `halt ${kind}`);
    }
    assert.match(haltQuestion('red', { phase: '93', lang }).options.at(-1).description, /turbo-run resume 93/);
    // a change left in the phase's folder: Claude clears it, the user is told no command
    for (const kind of ['checkout', 'slice']) {
      const q = haltQuestion(kind, { phase: '93', lang, lead: true, facts: { left: ['docs/a.md'], variant: 'checkout' } });
      assert.match(q.context, /`docs\/a\.md`.*Claude/, kind);
      assert.doesNotMatch(q.context, /git |команд|command/, kind);
    }
    for (const hits of [[{ file: 'a.log', kind: 'forbidden name *.log', hash: 'h1' }], [{ file: '.env', kind: 'forbidden name .env', hash: 'h2' }, { file: 'a.js', line: 3, kind: 'credential assignment', hash: 'h3' }]]) {
      const root = tmpDir('push');
      initConfig(root, { lead: true, lang });
      agree(root, { lead: true });
      raisePushCard(root, '93', { refusal: 'r1', sha: 'a'.repeat(40), remote: 'origin', branch: 'main', findings: hits.map(({ file, kind }) => ({ file, kind })), allowable: hits }, { lang });
      const q = readQuestions(root, '93')[0];
      for (const t of [q.question, q.context, ...q.options.flatMap((o) => [o.label, o.description])]) clean(t, `push ${lang}`);
    }
    const rows = [{ number: 1, name: 'a', expected: 'b', result: 'pending', fields: {} }, { number: 2, name: 'c', result: 'skipped', fields: {} }];
    const req = ownerRequest({ phase: '93', tests: rows, lang, lead: true, file: 'x' });
    clean(req.text + req.reason, `uat ${lang}`);
    assert.match(ownerRequest({ phase: '93', tests: rows, lang }).text, /turbo-run uat defer/);
    const s = { wasAway: false, autoAnswered: [{ phase: '3', question: 'q', option: 'o', undo: 'turbo-run answer 3 a --undo' }], waiting: [{ phase: '3', question: 'q' }], progressed: [], commits: [], failures: [], since: '2026-01-01T10:00:00Z' };
    for (const wasAway of [true, false]) clean(formatBack({ ...s, wasAway }, lang, { lead: true }), 'back');
    clean(closedLine(['3'], lang, { lead: true }), 'closed');
  }
  const home = tmpDir('home');
  fs.mkdirSync(path.join(home, 'turbo'), { recursive: true });
  const env = { CLAUDE_CONFIG_DIR: home };
  fs.writeFileSync(path.join(home, 'turbo', 'update-check.json'), JSON.stringify({ latest: '99.0.0', checkedAt: new Date().toISOString() }));
  recordFailure({ cmd: 'status', error: new Error('boom') }, { env, home });
  for (const lang of LANGS) {
    const notice = updateNotice(lang, { env, installed: '0.1.0', lead: true });
    assert.ok(notice, 'a newer turbo is known');
    clean(notice, 'update');
    const reports = reportsLine(lang, { env, home, lead: true });
    if (reports) clean(reports, 'reports');
    const root = tmpDir('away');
    fs.mkdirSync(path.join(root, '.planning', 'turbo', 'run'), { recursive: true });
    const said = [];
    runAwayCommand('away', ['--set'], { root, out: (l) => said.push(l), deps: { env: {}, config: deepMerge(structuredClone(DEFAULTS), { lead: true, lang }), loadPhases: () => [], sup: null } });
    clean(said.join('\n'), 'away');
  }
});

test('what the settings say, the screen that asks for the yes and the notes of the way: nothing to type', () => {
  for (const lang of LANGS) {
    const c = deepMerge(structuredClone(DEFAULTS), { lead: true, lang, notify: { desktop: false } });
    for (const t of describeConfig(c)) clean(t.text, t.id);
    for (const n of notesFor(c, WAYS.full.toggles)) clean(n, 'note');
    for (const g of ['on', 'no-remote']) {
      const o = leadOffer(lang, { github: g });
      for (const l of [...o.say, o.question, ...o.options.flatMap((x) => [x.label, x.description])]) clean(l, 'offer');
    }
  }
  for (const c of planChanges(DEFAULTS, SET_UP.way).changes) clean(c.why, c.key);
});

// A project in every state status and the view have words for: a sitting, a stopped lane, a parked phase, an answer turbo
// took, a refused push, GSD's gates off, a session waiting for the usage limit.
function busyProject(lang, lead) {
  const root = tmpDir('busy');
  initConfig(root, { lang, lead });
  agree(root, { lead: true });
  const run = path.join(root, '.planning', 'turbo', 'run');
  const put = (name, v) => {
    fs.mkdirSync(path.dirname(path.join(run, name)), { recursive: true });
    fs.writeFileSync(path.join(run, name), JSON.stringify(v));
  };
  const at = new Date().toISOString();
  const later = new Date(Date.now() + 3600e3).toISOString();
  const lane = (phase, over) => ({ key: phase, job: 'phase', phase, slot: Number(phase), slotPath: path.join(root, '..', `lane-${phase}`), sessionId: `s${phase}`, launchedAt: at, restarts: 0, mode: 'full', ...over });
  put('supervisor.json', { pid: process.pid, updatedAt: at, startedAt: at, slotRefused: { 3: { at, why: 'its settings are not valid JSON: fix it, then run turbo-run lanes setup again' } }, lanesMode: 'slots', lanes: { 1: lane('1', {}), 2: lane('2', { halted: { why: 'noProgress', at } }), 3: lane('3', {}), 4: lane('4', { limit: { id: 's4', resets: '5pm', until: later } }) } });
  put('p3.json', { phase: '3', status: 'needs-owner', reason: 'owner question ask-1: which one; see turbo-run questions 3', at: later });
  put('p1-attend.json', { phase: '1', at, sessionId: 's1', owner: null });
  put('p3-questions.json', [{ id: 'ask-1', phase: '3', kind: 'decision', question: 'Which one?', context: '', options: [{ label: 'A', description: '' }], state: 'open', stopped: true, rev: 1, source: 'lane' }]);
  put('parked.json', { 9: { at } });
  put('away.json', { since: at, ackAt: null, snapshot: null });
  put('p6-push.json', { phase: '6', outcome: 'refused', refusal: 'r1', remote: 'origin', branch: 'main', findings: [{ file: 'a.env', kind: 'forbidden name .env' }] });
  fs.mkdirSync(path.join(root, '.planning', 'turbo', 'answers'), { recursive: true });
  fs.writeFileSync(path.join(root, '.planning', 'turbo', 'answers', 'p5.json'), JSON.stringify([{ id: '05-01-t1', by: 'auto', at: later, label: 'A', answer: 'A', question: 'q' }]));
  return root;
}

test('turbo-run status and the live view of a busy project: with lead nothing to type, without it the commands as before', () => {
  for (const lang of LANGS) {
    for (const lead of [true, false]) {
      const root = busyProject(lang, lead);
      const r = spawnSync(process.execPath, [path.resolve('bin/turbo-run.mjs'), 'status'], { cwd: root, encoding: 'utf8', windowsHide: true, env: { ...process.env, CLAUDE_CODE_SESSION_ID: 'abcdef123456', TURBO_LANE: '', TURBO_BUILD_LANE: '' }, timeout: 60000 });
      assert.equal(r.status, 0, r.stderr);
      for (const re of [/attended: phase 1/, /stopped \(no progress after restarts\)/,/usage limit/, /parked: phase 9/, lang === 'ru' ? /вопрос к вам: фаза 3/ : /owner question: phase 3/, lang === 'ru' ? /режим «ушёл»/ : /away: since/, lang === 'ru' ? /принято автоматически: фаза 5/ : /auto-answered: phase 5/, lang === 'ru' ? /отправка отклонена: фаза 6/ : /push refused: phase 6/]) assert.match(r.stdout, re);
      if (lead) for (const l of r.stdout.split('\n')) clean(l, `status ${lang}`);
      else for (const re of [/turbo-run attend 1 --done/, /turbo-run resume 2/, /turbo-run limit-reset/, /turbo-run park 9 --undo/, /\/turbo-autonomous answer/, /turbo-run back/, /turbo-run answer 5 05-01-t1 --undo/, /turbo-run push-allow 6/, /watch: claude attach s3/, /slot 3 not used .*turbo-run lanes setup again/, /claude --resume abcdef123456/]) assert.match(r.stdout, re);
      const config = JSON.parse(fs.readFileSync(path.join(root, '.planning', 'turbo', 'config.json'), 'utf8'));
      const sup = JSON.parse(fs.readFileSync(path.join(root, '.planning', 'turbo', 'run', 'supervisor.json'), 'utf8'));
      const view = buildView({ root, sup, running: true, config, env: { CLAUDE_CONFIG_DIR: tmpDir('home') }, commits: () => [] });
      assert.equal(view.ui.lead, lead ? true : undefined);
      const text = formatView(view);
      const drawn = pane.paneLines(pane.render(view)).join('\n');
      if (lead) {
        clean(text, `view ${lang}`);
        clean(drawn, `pane ${lang}`);
      } else for (const t of [text, drawn]) assert.match(t, /turbo-run answer 5 05-01-t1 --undo/);
    }
  }
});

test('withoutCommands takes out what names a command, in brackets or as a part of its own, and nothing else', () => {
  for (const [text, want] of [
    ['gsd-core not found (run turbo-run doctor)', 'gsd-core not found'],
    ['x.json is not valid JSON (line 3): fix it, then run turbo-run lanes setup again', 'x.json is not valid JSON (line 3): fix it'],
    ['npm ci in api failed (exit 1); turbo does not run it again until turbo-run start or resume', 'npm ci in api failed (exit 1)'],
    ['a live step: log in to the shop, then press Go', 'a live step: log in to the shop, then press Go'],
    ['run /turbo-autonomous attend 3', ''],
    ['items 2, 3 were not tested; test them with /gsd-verify-work 3', 'items 2, 3 were not tested'],
    ['', ''], [null, ''],
  ]) assert.equal(withoutCommands(text), want, String(text));
});

test('a session that writes to the owner is told so where Claude leads the project, and its prompt is as before where not', () => {
  const lane = { phase: '3', turboRun: 'node x', contextPct: 55, autonomy: 'standard' };
  for (const mode of ['full', 'safe']) {
    const led = laneSystemPrompt({ ...lane, mode, lead: true });
    assert.ok(led.includes(`\nWords for the owner: ${LEAD_ASK_RULE.en}\n`), mode);
    assert.equal(led.replace(`\nWords for the owner: ${LEAD_ASK_RULE.en}`, ''), laneSystemPrompt({ ...lane, mode }));
  }
  assert.doesNotMatch(LEAD_ASK_RULE.en, /["%<>]/, 'a plain argv value');
  for (const lang of LANGS) {
    const led = ownerQuestionText(lang, 'commit', { lead: true });
    assert.ok(led.endsWith(`${LEAD_ASK_RULE[lang]}\n`));
    assert.equal(led.replace(` ${LEAD_ASK_RULE[lang]}`, ''), ownerQuestionText(lang, 'commit'));
    for (const [kind, v] of [['discuss', { core: '/g', phase: '3' }], ['integrate', { files: ['a.js'] }]]) {
      assert.ok(stepPrompt(kind, { ...v, lang, lead: true }).includes(LEAD_ASK_RULE[lang]), kind);
      assert.ok(!stepPrompt(kind, { ...v, lang }).includes(LEAD_ASK_RULE[lang]), kind);
    }
  }
});
