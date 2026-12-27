import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { runDir, stateRoot } from './paths.mjs';
import { ensureDir, readJson, renameWithRetry, writeFileDurable, writeJsonAtomic } from './fsx.mjs';
import { leadsAt } from './lead.mjs';
import { maskSecrets } from './secrets.mjs';
import { findPhaseDir, phaseArtifacts } from './phase-files.mjs';
import { listedSignals, parseCheckpoints, quotedSignal, sittingCheckpoint } from './checkpoints.mjs';
import { noteStep } from './phase-progress.mjs';
import { writeLaneStatus } from './run-status.mjs';
import { CLASSES as UAT_CLASSES, FIX_CHOSEN, classifyItem, rowClass } from './uat-classify.mjs';

// Owner questions (spec §5.1–§5.4, S1). One question per checkpoint task of a plan without a SUMMARY yet.

export const QUESTION_ID = /^[A-Za-z0-9._-]{1,64}$/;
export const AGENT_ID = /^[A-Za-z0-9_-]{1,64}$/;
const HEADER_MAX = 12;
// the turbo-view mod (S3) draws a question and its option labels in full up to these limits
const QUESTION_MAX = 300;
const CONTEXT_MAX = 600;
// v0.13.2: the steps of an action or a check are all the owner has to do it by: they are not cut at 600
const STEPS_MAX = 2000;
// a sign-off card's context also lists the rows it signs (F1, review 1), each of them whole: what the owner was not
// shown in full, their Accept never signs (signRowsShown). In UTF-16 units, as Telegram counts a message, so that every
// channel shows it whole beside the question and the options
const SIGN_CONTEXT_MAX = 2000;
const LABEL_MAX = 80;
// v0.8.1: an option's description is cut at a word, with an ellipsis, never in the middle of a phrase at 200
const DESCRIPTION_MAX = 400;
// what an option stands for to the phase (the plan's own answer), never cut to its label
const SIGNAL_MAX = 400;
// v0.8.1: a card's technical lines (test names, a slice, a log path) for whoever helps the owner judge it; turbo's own
// text, so not held to the plain-words check; shown under the context, never instead of it
const DETAIL_MAX = 300;
const DETAILS_MAX = 12;

// turbo's own options and conditions, in the owner's language (config.lang). [label, description].
const LABELS = {
  en: {
    accept: ['Accept if the checks pass', 'The phase accepts it once all the automatic checks of the plan pass, and keeps the proof.'],
    show: ['Stop and show me', 'The phase stops at this step and asks you then.'],
    approved: ['Approved', 'You checked it the way the plan describes.'],
    later: ['I will do it when the phase asks', 'The phase stops at this step and asks you then.'],
    done: ['Done', 'You did it; the phase checks the result and goes on.'],
    planAnswer: 'The phase gets this answer as the plan wrote it and goes on as the plan says.',
    park: ['Park it — let the other phases go on', 'The question stays open: answer it when you are ready. The phases waiting for this one start without it.'],
    inSlot: (dir) => `The files of this phase reach your main project folder only when the phase is merged; until then open them in the lane's folder: ${dir}.`,
    again: ['Check again', 'You changed something; the phase checks once more. Or write what to do instead.'],
    doLater: ['I will do it later', 'The phase goes on with what it can do without it and asks again when it cannot go on without it.'],
    sign: ['Accept', 'turbo ran none of these checks: Accept records each as passed with your signature, so accept only what you checked yourself; the phase then goes on.'],
    signLater: ['Not now', 'Nothing is signed; the phase waits until you check the items yourself or resume it to be asked again.'],
    // v0.8.1: the third way out of a sign-off card (the build path's): the rows wait for what comes after the phase
    signDefer: ['Defer', 'These items cannot be checked yet (they wait for the merge of the phase or a live step): they are recorded as open follow-ups, not signed, and the phase goes on.'],
    // #30: the fourth way out (the build path's): the rows are problems to fix, not to accept as they are
    signFix: ['Fix', 'Nothing is signed: these items are recorded as problems to fix, and instead of waiting the phase runs a round of fixes for them; then they are checked again.'],
    signList: 'To sign: ',
    // v0.13.2: the rows that did not fit; the owner request file (turbo-run uat owner-request) has every row in full
    signMore: (n, file) => `Not on this card: ${n} more. Accept does not sign them; they come on a card of their own next. All of them in full: ${file}.`,
    // #17: what each row on a sign-off card is, in front of its text
    signKind: { owner: 'only you can do it: your own account, a signature, keys, money or your decision', live: 'a live check on a running system', deploy: 'it waits for a deploy', unchecked: 'turbo did not check it' },
    need: 'You are needed: ',
    verify: 'Verify: ',
    action: 'Action: ',
    decisionCondition: 'the checkpoint offers the options the plan lists',
    verifyCondition: 'every automated check in how-to-verify passed, and the evidence is attached',
    sitting: 'Live sitting: ',
    sittingLater: (phase) => ['I will join the sitting when the phase asks', `The phase stops at this step; then run /turbo-autonomous attend ${phase} in a new Claude Code window: the phase conducts the step there together with you.`],
    sittingStop: (phase) => `A live sitting with you: run /turbo-autonomous attend ${phase} in a new Claude Code window, and the phase conducts this step there together with you. There is no Done here: the step happens only in that sitting.`,
    // v0.13.0 (lib/lead.mjs): Claude leads the project and conducts the sitting in the user's one chat
    leadLater: ['I will join when the phase asks', "The phase stops at this step and asks you for a few minutes; Claude then does it together with you in the project's chat."],
    leadStop: "This step needs you for a few minutes. When you are ready, write so in the project's chat with Claude: it does the step there together with you. There is no Done here: the step happens only in that conversation.",
    step: 'The step: ',
    stepsIn: (file, task) => `This list is not shown in full here; all of it is in the file ${file}, task ${task}.`,
  },
  ru: {
    accept: ['Принять, если проверки прошли', 'Фаза примет сама, когда пройдут все автоматические проверки из плана, и сохранит доказательства.'],
    show: ['Остановиться и показать мне', 'Фаза остановится на этом шаге и спросит вас тогда.'],
    approved: ['Принято', 'Вы проверили так, как описано в плане.'],
    later: ['Сделаю, когда фаза попросит', 'Фаза остановится на этом шаге и спросит вас тогда.'],
    done: ['Сделано', 'Вы это сделали; фаза проверит результат и продолжит.'],
    planAnswer: 'Фаза получит этот ответ так, как он записан в плане, и поступит по плану.',
    park: ['Отложить — пусть другие фазы идут', 'Вопрос останется открытым, ответить можно позже. Фазы, которые ждут эту, начнут без неё.'],
    inSlot: (dir) => `Файлы этой фазы попадут в основную папку проекта только после слияния фазы; пока открывайте их в папке полосы: ${dir}.`,
    again: ['Проверить ещё раз', 'Вы что-то изменили; фаза проверит ещё раз. Или напишите, что делать вместо этого.'],
    doLater: ['Сделаю позже', 'Фаза пока сделает то, что можно без этого, и спросит снова, когда без этого не обойтись.'],
    sign: ['Принимаю', 'turbo не запускал эти проверки: «Принимаю» запишет каждую как пройденную с вашей подписью, поэтому принимайте только то, что проверили сами; потом фаза пойдёт дальше.'],
    signLater: ['Не сейчас', 'Ничего не подписано; фаза подождёт, пока вы сами проверите пункты или перезапустите её, чтобы она спросила снова.'],
    signDefer: ['Отложить', 'Эти пункты пока нельзя проверить (они ждут слияния фазы или «живого» шага): они записываются как открытые хвосты, без подписи, и фаза идёт дальше.'],
    signFix: ['Исправить', 'Ничего не подписано: эти пункты записываются как проблемы, и вместо ожидания фаза проводит по ним круг доработки; потом их проверят снова.'],
    signList: 'На подпись: ',
    signMore: (n, file) => `Не поместилось на этой карточке: ещё ${n}. «Принимаю» их не подписывает, они придут следующей карточкой. Все пункты целиком: ${file}.`,
    signKind: { owner: 'это можете только вы: ваш аккаунт, подпись, ключи, деньги или ваше решение', live: 'живая проверка на работающей системе', deploy: 'ждёт выкладки', unchecked: 'turbo это не проверял' },
    need: 'Нужно от вас: ',
    verify: 'Проверка: ',
    action: 'Действие: ',
    decisionCondition: 'на чекпоинте те же варианты, что в плане',
    verifyCondition: 'все автоматические проверки из плана прошли, и доказательства приложены',
    sitting: 'Живой сеанс: ',
    sittingLater: (phase) => ['Проведу сеанс, когда фаза попросит', `Фаза остановится на этом шаге; тогда запустите /turbo-autonomous attend ${phase} в новом окне Claude Code: там фаза проведёт этот шаг вместе с вами.`],
    sittingStop: (phase) => `Нужен живой сеанс с вами: запустите /turbo-autonomous attend ${phase} в новом окне Claude Code — там фаза проведёт этот шаг вместе с вами. Кнопки «Сделано» здесь нет: шаг проходит только в таком сеансе.`,
    leadLater: ['Присоединюсь, когда фаза попросит', 'Фаза остановится на этом шаге и попросит вас на несколько минут; тогда Claude проведёт его вместе с вами в чате проекта.'],
    leadStop: 'Этому шагу нужны вы на несколько минут. Когда будете готовы, напишите об этом в чат проекта с Claude: он проведёт шаг там вместе с вами. Кнопки «Сделано» здесь нет: шаг проходит только в таком разговоре.',
    step: 'Шаг: ',
    stepsIn: (file, task) => `Здесь список показан не полностью; весь он в файле ${file}, задача ${task}.`,
  },
};

// A live sitting's card with the way in said for how the project works now: lead (Claude conducts it in the project's
// chat) or the attend command; a card that says neither stays as it is.
export function sittingWords(q, lead) {
  for (const L of Object.values(LABELS)) {
    if (q.stopped && [L.leadStop, L.sittingStop(q.phase)].includes(q.question)) return { ...q, question: lead ? L.leadStop : L.sittingStop(q.phase) };
    const at = (q.options ?? []).findIndex((o) => [L.leadLater[1], L.sittingLater(q.phase)[1]].includes(o?.description));
    if (at >= 0) {
      const [label, description] = lead ? L.leadLater : L.sittingLater(q.phase);
      return { ...q, options: q.options.map((o, i) => (i === at ? { ...o, label, description } : o)) };
    }
  }
  return q;
}

// v0.4.0 (auto-answer): the condition a verification answered for the owner holds only under, in their language
export const verifyCondition = (lang) => (Object.hasOwn(LABELS, lang) ? LABELS[lang] : LABELS.en).verifyCondition;

// The card's last resort when no owner text of the plan passes the plain-words check: plan number within the phase
// and task number only.
const PENDING = {
  en: (plan, task) => `Plan ${plan}, task ${task} is waiting for your decision: see the plan for details`,
  ru: (plan, task) => `План ${plan}, задача ${task} ждёт вашего решения: подробности в плане`,
};

// by code points, so a surrogate pair is never split; masked first, so a cut never hides a secret from the rules
const cut = (s, n) => [...String(s ?? '')].slice(0, n).join('');
const show = (s, n) => cut(maskSecrets(String(s ?? '')), n);

// The owner's text cut to n code points (masked first), at a word where one is near the end, with an ellipsis; and what
// was cut, as it goes on ('' when nothing was).
function split(s, n) {
  const m = maskSecrets(String(s ?? ''));
  if ([...m].length <= n) return [m, ''];
  const head = cut(m, n - 1);
  const space = head.lastIndexOf(' ');
  const kept = space > head.length * 0.8 ? head.slice(0, space) : head;
  return [`${kept}…`, `…${m.slice(kept.length).trim()}`];
}
export const fit = (s, n) => split(s, n)[0];

// Review of 2026-12-24: a label cut in the middle of a word at 80, with no mark, lost a «not» or an «except» at its end,
// and the rest stood nowhere on the card. A long label is cut with …, and the whole of it opens its description; a long
// question goes on in its context.
function optionText(label, description) {
  const [l, rest] = split(label, LABEL_MAX);
  const whole = rest ? `${maskSecrets(String(label)).replace(/([^.!?…])$/, '$1.')} ` : '';
  return { label: l, description: fit(`${whole}${description ?? ''}`.trim(), DESCRIPTION_MAX) };
}
function questionText(question, context) {
  const [q, rest] = split(question, QUESTION_MAX);
  return { question: q, context: [rest, context].filter(Boolean).join(' ') };
}

export const questionId = (plan, task) => `${plan}-t${task}`;

// v0.4.0: whether a plan question's card fell back to PENDING ("see the plan"): turbo never answers such a question by
// itself, the owner could not tell what was taken.
export function pendingCard(q) {
  if (!q?.plan || !q?.task) return false;
  const number = (/-([^-]+)$/.exec(String(q.plan))?.[1] ?? String(q.plan)).replace(/^0+(?=\d)/, '');
  return Object.values(PENDING).some((f) => String(q.question ?? '').endsWith(f(number, q.task)));
}

// v0.13.2: whether words of a lane's card did not fit on it, on one an older turbo wrote as well: until this version a text ended
// where its room did, with no … (laneQuestion marks its own cards by autoOk).
export function cutCard(q) {
  const full = (t, max) => [...String(t ?? '')].length >= max && !String(t).endsWith('…');
  const options = Array.isArray(q?.options) ? q.options : [];
  return full(q?.question, QUESTION_MAX) || full(q?.context, CONTEXT_MAX) || options.some((o) => full(o?.label, LABEL_MAX))
    || [q?.context, ...options.map((o) => o?.description)].some((t) => String(t ?? '').endsWith('…'));
}

// The owner's text of a checkpoint (owner cards). A plan written for the owner keeps the executor's instructions next
// to the owner's words, often in another language; the card shows the owner's words only. The heuristic:
// - <action> is the executor's. It is a human-action's question only as GSD's own template writes it: one plain
//   sentence with no executor line ("<action>Complete the email verification</action>"), and only after the
//   owner block's short verdict and the task name.
// - A line that introduces the owner's text (OWNER_INTRO: it ends with a colon and says "for the owner", "to the
//   owner", «для владельца» or «владельцу») ends the executor's part of a field: only the lines after it are read.
// - A line addressed to the executor (EXECUTOR_LINE) is left out with the lines indented under it: it names the
//   executor, says "before presenting", tells to present something to the owner (or as is, as prepared, exactly,
//   first), starts with "run verify", or starts with a command in backticks.
// - Tags, bold and heading marks and list bullets are taken out; a paragraph, a list item or a bold label
//   ("**Коротко:**") is a unit, its sentences checked like turbo-run ask's texts: a sentence with an id (jargonIn) is
//   left out, and so is, for a Russian owner, one with English words and no Russian one.
// The question: a decision's <decision>, then the first sentence of a «Коротко» / "In short" / "Summary" / "Verdict"
// unit, then the task <name> (human-action: then the plain <action>); a human-verify's what-built first sentence after
// its verdict. A Russian owner's question holds a Russian word. Nothing plain: PENDING, in the card's language.
const EXECUTOR_LINE = [
  /\bexecutor\b/i,
  /(?:^|[^а-яё])исполнител/i,
  /\bbefore presenting\b|перед показом/i,
  /\bpresent\b.*\b(?:to the owner|as is|as prepared|exactly|first)\b/i,
  /^(?:[-*+]\s*|\d+[.)]\s*|\([a-z0-9]\)\s*)?run verify\b/i,
];
// a command in backticks first: the executor's in an <action> or a <context>; in the owner's own fields (what-built,
// how-to-verify, instructions, verification) a command the owner runs
const COMMAND_LINE = /^(?:[-*+]\s*|\d+[.)]\s*|\([a-z0-9]\)\s*)?`[^`]+`/;
const OWNER_INTRO = /(?:\b(?:for|to) the owner\b|для владельца|владельцу)[^:]*:$/i;
const SHORT_LABEL = /^(?:коротко|кратко|вкратце|итог|вердикт|in short|short|summary|verdict|tl;?dr)$/i;
const TAG = /<\/?[a-z][a-z0-9_-]*(?:\s+[a-z_][\w-]*\s*=\s*(?:"[^"]*"|'[^']*'))*\s*\/?>/g;
const ENTITY = { lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'", amp: '&' };
const decodeText = (s) => String(s ?? '').replace(/&(lt|gt|quot|apos|#39|amp);/g, (_, e) => ENTITY[e]);
const squashText = (s) => decodeText(s).replace(/\s+/g, ' ').trim();
const BOLD_LABEL = /^(?:\*\*|__)([^*_\n]+?):?(?:\*\*|__):?\s*/;
const LIST_ITEM = /^(?:[-*+•]\s+|\d+[.)]\s)/;
// a line without its tags, heading or quote mark (entities read first, so an encoded tag goes too)
const bareLine = (s) => decodeText(s).replace(TAG, '').replace(/^#+\s+|^>\s?/, '').trim();
// a one-line text (a decision, a task name, an action) as the owner reads it: no tag, bullet or bold mark
const cleanText = (s) => String(s ?? '').split('\n').map((l) => bareLine(l).replace(/^[-*+•]\s+/, '').replace(/\*\*|__/g, ''))
  .join(' ').replace(/\s+/g, ' ').trim();
// a sentence ends at . ! ? or … and a space; "1." of a numbered step is no sentence of its own
const sentencesOf = (s) => s.replace(/\s+/g, ' ').trim().split(/(?<=[^\d\s][.!?…]|[!?…])\s+/).filter(Boolean);
const indentOf = (l) => l.length - l.trimStart().length;

// The lines of a field the owner reads, secrets masked: after the line that introduces the owner's text (when what
// precedes it is the executor's), without the executor's lines and the lines indented under them. commands: a line
// that starts with a command in backticks is the executor's too.
function ownerLines(text, { plain = () => true, commands = true } = {}) {
  let lines = String(text ?? '').split('\n').map((l) => maskSecrets(l));
  const executor = (t) => EXECUTOR_LINE.some((re) => re.test(t)) || (commands && COMMAND_LINE.test(t));
  const intro = lines.findIndex((l) => OWNER_INTRO.test(l.trim()));
  if (intro >= 0) {
    const before = lines.slice(0, intro).map((l) => l.trim()).filter(Boolean);
    if (before.some(executor) || !before.some(plain)) lines = lines.slice(intro + 1);
  }
  // a first line written on the tag's line has no indent of its own: it takes the smallest of the others
  const others = lines.slice(1).filter((l) => l.trim()).map(indentOf);
  const out = [];
  let drop = null;
  lines.forEach((line, i) => {
    const t = line.trim();
    const indent = i === 0 && indentOf(line) === 0 && others.length ? Math.min(...others) : indentOf(line);
    if (drop !== null && t && indent > drop) return;
    drop = null;
    if (executor(t)) {
      drop = indent;
      return;
    }
    out.push(t);
  });
  return out;
}

// The text without the ids an owner cannot read (jargonIn's, files apart), each cut out as …; a command in backticks and a
// URL stay as they are: the owner copies them.
function withoutIds(text, planIds) {
  const ids = [...planIds.map((id) => new RegExp(`(?<![\\w.-])${escapeRe(String(id))}(?![\\w-])`, 'g')), ...JARGON.filter(([kind]) => kind !== 'file name' && kind !== 'path').map(([, re]) => new RegExp(re.source, `${re.flags}g`))];
  return text.split(/(`[^`\n]*`|\b[a-z][a-z0-9+.-]*:\/\/\S+)/i).map((part, i) => (i % 2 ? part : ids.reduce((t, re) => t.replace(re, '…'), part))).join('');
}

// The owner's units of a field: { label, sentences }, the sentences that pass plain().
// step (v0.13.2): a field of steps the owner follows. A numbered one never goes: a card went from «1.» to «4.» where a step
// was a command alone or a menu path as the screen shows it, or named an id, and the owner pressed Done on half a
// procedure. What plain() refuses there comes as step(sentence) gives it. A numbered list with no word of the owner's
// language in it (mine) is the executor's, and goes as before.
function ownerUnits(text, plain, commands, { step = null, mine = () => true } = {}) {
  const units = [];
  let cur = null;
  for (const raw of ownerLines(text, { plain, commands })) {
    const line = bareLine(raw);
    if (!line) {
      cur = null;
      continue;
    }
    const label = BOLD_LABEL.exec(line);
    if (label || LIST_ITEM.test(line) || !cur) {
      cur = { label: label && plain(label[1]) ? label[1].trim() : '', numbered: /^\d+[.)]\s/.test(line), text: [] };
      units.push(cur);
    }
    const rest = (label ? line.slice(label[0].length) : line).replace(/^[-*+•]\s+/, '').replace(/\*\*|__/g, '').trim();
    if (rest) cur.text.push(rest);
  }
  const whole = Boolean(step) && units.some((u) => u.numbered && mine(u.text.join(' ')));
  const read = (u) => sentencesOf(u.text.join(' ')).map((s) => (plain(s) ? s : whole && u.numbered ? step(s) : null)).filter(Boolean);
  return units.map((u) => ({ label: u.label, sentences: read(u) }))
    .filter((u) => u.label || u.sentences.length);
}

// The units as one line; skip: the [unit, sentence] the question took (a unit it empties goes, label and all).
function renderUnits(units, skip = null) {
  return units.map((u, i) => {
    const s = u.sentences.filter((_, k) => !(skip && skip[0] === i && skip[1] === k));
    if (skip && skip[0] === i && !s.length) return '';
    return [u.label && `${u.label}:`, ...s].filter(Boolean).join(' ');
  }).filter(Boolean).join(' ');
}

// The question and context of a checkpoint in the owner's words (see the heuristic above); shortened: an id was cut out of
// a step, or no step or question of the plan is in the owner's words (another language, say) and the card only says so; so too
// where the task's name is all it holds (an <action> with no instructions is the executor's, in any language).
function ownerCard(cp, { phase, plan, lang, planIds }) {
  const plain = (s) => {
    const t = String(s ?? '').trim();
    return Boolean(t) && !jargonIn(t, planIds) && !(lang === 'ru' && ENGLISH_WORD.test(t) && !CYRILLIC.test(t));
  };
  // the steps the owner follows (an action's instructions, a check's how-to-verify) keep the files they name: the owner
  // opens them (live run 34-05: the step naming the runbook went, and the card skipped from 1. to 3.)
  const steps = (s) => {
    const t = String(s ?? '').trim();
    return Boolean(t) && !jargonIn(t, planIds, { files: true }) && !(lang === 'ru' && ENGLISH_WORD.test(t) && !CYRILLIC.test(t));
  };
  const asked = (s) => plain(s) && (lang !== 'ru' || CYRILLIC.test(s));
  // a field's lines when they are the field's text (a caller may have set the field alone)
  const text = (k) => (cp.raw && squashText(cp.raw[k]) === String(cp[k] ?? '') ? cp.raw[k] : cp[k]) ?? '';
  let shortened = false;
  const step = (s) => {
    const t = withoutIds(s, planIds);
    if (t !== s) shortened = true;
    return t;
  };
  const mine = (s) => lang !== 'ru' || CYRILLIC.test(s);
  const units = (k) => {
    if (k !== 'instructions' && k !== 'howToVerify') return ownerUnits(text(k), plain, k === 'context');
    const us = ownerUnits(text(k), steps, false, { step, mine });
    if (!us.length && text(k).trim()) shortened = true;
    return us;
  };
  const at = (us, pick) => {
    const u = us.findIndex(pick);
    return u >= 0 ? { s: us[u].sentences[0], skip: [u, 0] } : null;
  };
  const short = (us) => at(us, (x) => SHORT_LABEL.test(x.label) && x.sentences.length);
  const first = (us) => at(us, (x) => x.sentences.length);
  const line = (s) => (s ? { s, skip: null } : null);
  const name = line(cleanText(text('name')).replace(/^(?:task|задача)\s*\d+\s*[:.)—–-]\s*/i, ''));
  const pick = (list) => list.find((c) => c && asked(c.s)) ?? null;
  let q;
  let context;
  if (cp.kind === 'decision') {
    const ctx = units('context');
    q = pick([line(cleanText(text('decision'))), short(ctx), name]);
    context = renderUnits(ctx, q?.skip);
  } else if (cp.kind === 'human-verify') {
    const built = units('whatBuilt');
    q = pick([short(built), first(built), name]);
    context = [renderUnits(built, q?.skip), renderUnits(units('howToVerify'))].filter(Boolean).join(' ');
  } else {
    const ins = units('instructions');
    const action = text('action');
    const lines = action.split('\n').filter((l) => l.trim());
    const own = ownerLines(action).filter(Boolean);
    const sentences = sentencesOf(own.join(' '));
    const clean = own.length === lines.length && sentences.length === 1 ? line(cleanText(action)) : null;
    q = pick([short(ins), name, clean, first(ins)]);
    context = [renderUnits(ins, q?.skip), renderUnits(units('verification'))].filter(Boolean).join(' ');
  }
  const bare = (t) => cleanText(t).replace(/[.!]$/, '');
  const told = cp.kind === 'human-action' ? units('instructions').length > 0 : Boolean(context);
  if (q === name && !told && ['decision', 'context', 'whatBuilt', 'howToVerify', 'action'].some((k) => bare(text(k)) && bare(text(k)) !== bare(name?.s))) shortened = true;
  // the plan's number within its phase (32-09 -> 9, 02.1-03 -> 3), never its id
  const number = (/-([^-]+)$/.exec(String(plan))?.[1] ?? String(plan)).replace(/^0+(?=\d)/, '');
  const pending = (Object.hasOwn(PENDING, lang) ? PENDING[lang] : PENDING.en)(number, cp.task);
  return { question: q ? q.s : pending, context, shortened: shortened || !q };
}

// The question for one checkpoint (spec §5.1). stopped: the lane stands at it now, so the options are the
// answers the waiting agent takes: no condition, no "ask me then".
// planIds: the phase's plans, whose ids no owner text holds (jargonIn).
// own: the question in the lane's own words (dynamicQuestion, or a human action that did not work), shown as given,
// with ownContext as its context. again: the lane's diagnosis failed once already, so a human action offers to check
// again (or the owner's own words), never Done for the same step.
// cpHash: the checkpoint as the plan wrote it; an answer given ahead holds only for it (refreshQuestions).
// lead: Claude leads the project: a live sitting's way in is the project's chat.
// file (v0.13.2): where the owner opens the plan (planPlace): named when the card cannot hold all of its steps.
export function buildQuestion(cp, { phase, plan, lang = 'en', lead = false, stopped = false, planIds = [], own = null, ownContext = '', again = false, file = null }) {
  const L = Object.hasOwn(LABELS, lang) ? LABELS[lang] : LABELS.en;
  const owner = own === null ? ownerCard(cp, { phase, plan, lang, planIds }) : { question: String(own).trim(), context: String(ownContext ?? '').trim() };
  const option = ([label, description], signal, more = {}) => ({
    ...optionText(label, description),
    recommended: false,
    signal: signal === null ? null : show(signal, SIGNAL_MAX),
    defer: false,
    ...more,
  });
  let question = owner.question;
  let context = owner.context;
  let options;
  let condition = null;
  let allowOther = true;
  const sitting = sittingCheckpoint(cp);
  if (sitting) {
    // a live sitting (checkpoints.mjs sittingCheckpoint): the phase conducts it with the owner in an attended session, so
    // no card ever offers Done. Ahead: the owner's preference to be asked then, with the way in. At the stop: the way in
    // (/turbo-autonomous attend) is the question, the step its context, and the owner's own words stay (no option)
    if (stopped) {
      context = [`${L.step}${question.replace(/([^.!?…])$/, '$1.')}`, context].filter(Boolean).join(' ');
      question = lead ? L.leadStop : L.sittingStop(phase);
      options = [];
    } else {
      question = `${L.sitting}${question}`;
      options = [option(lead ? L.leadLater : L.sittingLater(phase), null, { defer: true })];
      allowOther = false;
    }
  } else if (cp.kind === 'decision') {
    // recommended only where the plan itself marked it (auto_select), listed first
    const list = cp.options.map((o) => option(
      [o.name || o.id, [o.pros && `+ ${o.pros}`, o.cons && `− ${o.cons}`].filter(Boolean).join(' ')],
      o.id || o.name,
      { recommended: Boolean(cp.autoSelect) && o.id === cp.autoSelect },
    ));
    options = [...list.filter((o) => o.recommended), ...list.filter((o) => !o.recommended)];
    if (!stopped) condition = L.decisionCondition;
  } else if (cp.kind === 'human-verify') {
    question = `${L.verify}${question}`;
    const signal = quotedSignal(cp.resumeSignal, 'approved');
    options = stopped ? [option(L.approved, signal)] : [option(L.accept, signal), option(L.show, null, { defer: true })];
    if (!stopped) condition = L.verifyCondition;
  } else {
    question = `${L.action}${question}`;
    // ahead only "I will do it when the lane asks": a human action always stays a stop (spec §5.1)
    // at the stop, the answers the plan lists (its go first, then e.g. «move it to another day»): Done carries the go,
    // each other one its own words
    const listed = again ? [] : listedSignals(cp.resumeSignal);
    const planned = listed.length > 1 ? [option([L.done[0], listed[0]], listed[0]), ...listed.slice(1).map((s) => option([s, L.planAnswer], s))] : null;
    // and, at the stop, park: no answer (answers.mjs), the phases waiting for this one go on (lib/park.mjs)
    options = stopped ? [...(planned ?? [option(again ? L.again : L.done, quotedSignal(cp.resumeSignal, 'done'))]), option(L.park, null, { park: true })] : [option(L.later, null, { defer: true })];
    allowOther = stopped;
    // nobody has done what the card does not say: no Done where it holds nothing of the steps, nor the file they stand in
    if (stopped && owner.shortened && !context && !file) options.shift();
  }
  const text = questionText(question, context);
  const max = cp.kind === 'decision' ? CONTEXT_MAX : STEPS_MAX;
  const where = file && own === null ? L.stepsIn(file, cp.task) : '';
  const all = !where || (!owner.shortened && (cp.kind === 'decision' || [...text.context].length <= max));
  text.context = all ? fit(text.context, max) : `${fit(text.context, max - [...where].length - 1)} ${where}`.trim();
  return {
    id: questionId(plan, cp.task),
    phase: String(phase),
    plan: String(plan),
    task: String(cp.task),
    kind: cp.kind,
    gate: cp.gate || 'blocking',
    header: cut(`${plan} T${cp.task}`, HEADER_MAX),
    question: text.question,
    context: text.context,
    options,
    allowOther,
    condition,
    class: cp.kind === 'human-action' ? 'owner-only' : 'decision',
    topic: null,
    classified: false,
    agentId: null,
    stopped,
    state: 'open',
    answer: null,
    delivery: null,
    rev: 1,
    source: 'plan',
    cpHash: checkpointHash(cp),
    ...(sitting ? { sitting: true } : {}),
  };
}

// A live sitting is never answered done (journal 2026-10-14): turbo's Done and Check again (the card a sitting showed
// before it was told apart, v0.3.3) and own words that start with the owner's word for it ("done, but …" too).
const DONE_LABELS = new Set(Object.values(LABELS).flatMap((L) => [L.done[0], L.again[0]]).map((s) => s.toLowerCase()));
const DONE_WORDS = /^(?:done|completed?|finished|сделано|сделал[аи]?|готово|выполнено)(?!\p{L})/iu;
export const doneAnswer = (r) => Boolean(r) && !r.defer
  && (DONE_LABELS.has(String(r.label ?? '').trim().toLowerCase()) || DONE_WORDS.test(String(r.answer ?? '').trim()));

// Whether a question is a live sitting: its mark, else (a question written before the mark, a released stop of
// v0.3.3) its checkpoint in the plans; planned() reads them (planCheckpoints) only when needed.
export function sittingQuestion(q, planned) {
  if (q?.sitting === true) return true;
  if (q?.kind !== 'human-action' || !q.plan || q.source === 'lane') return false;
  const found = planned().items.find((x) => questionId(x.plan, x.cp.task) === q.id);
  return Boolean(found) && sittingCheckpoint(found.cp);
}

// planned() for sittingQuestion: the plans of the phase in root, read once.
export function plansOnce(root, phase) {
  let p = null;
  return () => (p ??= planCheckpoints(root, phase));
}

// spec §4.2: a lane in a slot commits to its own branch, so the phase's new files reach the owner's main folder only
// when the phase merges. An owner action or check whose text names such a file (in backticks: in the slot, not in the
// control root) says where it is now (live run 34-05: the card said «git pull» for a runbook only the lane had).
const NAMED_FILE = /`([\w.-]+(?:\/[\w.-]+)+)`/g;
export function slotContext(root, q, { lang = 'en', env = process.env } = {}) {
  if (!['human-action', 'human-verify'].includes(q?.kind)) return q;
  let control;
  try {
    control = stateRoot(root, env);
  } catch {
    return q;
  }
  if (path.resolve(control) === path.resolve(root)) return q;
  const only = [...String(q.context ?? '').matchAll(NAMED_FILE)].map((m) => m[1])
    .some((rel) => fs.existsSync(path.join(root, rel)) && !fs.existsSync(path.join(control, rel)));
  if (!only) return q;
  const L = Object.hasOwn(LABELS, lang) ? LABELS[lang] : LABELS.en;
  return { ...q, context: `${L.inSlot(path.resolve(root))} ${q.context}` };
}

// Where the owner opens a file of the phase: from the project folder, or, while a lane's slot has it, its whole path there.
function planPlace(root, file) {
  let control = root;
  try {
    control = stateRoot(root);
  } catch { /* the project folder */ }
  return path.resolve(control) === path.resolve(root) ? path.relative(root, file).split(path.sep).join('/') : path.resolve(file);
}

// The checkpoint as the plan wrote it (its parsed fields), never the card's text, which follows the plan ids known.
export const checkpointHash = (cp) => createHash('sha256').update(JSON.stringify(cp ?? null)).digest('hex').slice(0, 16);

// A checkpoint that is no task of the plan (an authentication gate, an unmet precondition), named by the lane at
// the stop with an id <plan>-t<task>.
export function dynamicQuestion({ phase, id, kind, question, context = '', lang = 'en', again = false }) {
  const m = /^(.+)-t(\d+)$/.exec(String(id));
  if (!m) throw new Error(`question id ${id} is not <plan>-t<task>`);
  const cp = { task: Number(m[2]), kind, gate: 'blocking-human', decision: '', context: '', options: [], resumeSignal: '', whatBuilt: question, howToVerify: '', action: question, instructions: '', verification: '' };
  return { ...buildQuestion(cp, { phase, plan: m[1], lang, stopped: true, own: question, ownContext: context, again }), source: 'stop' };
}

// v0.3.3 (D2): what owner text must never hold — turbo's and GSD's own ids. [what it is, pattern], first match named.
// Narrow on purpose (review 1): ranges, times, versions, standards (SHA-256, RFC-7231) and product names (Node.js)
// pass. Finding codes are GSD's review (CR, BL, WR, IN) and gap (G) codes; a hash has 3 digits or more and a letter
// a-f; a file name has a code extension after an all-lowercase or all-uppercase stem; a path has a slash.
const JARGON = [
  ['finding code', /\b(?:[A-Z0-9]+-)*(?:CR|BL|WR|IN)-\d+\b|\bG-\d+(?:-\d+)?\b/],
  ['question id', /\bask-\d+\b|(?<![\w.-])\d+(?:\.\d+)?(?:-\d+)+-t\d+\b/i],
  ['commit hash', /\b(?=(?:[a-f]*\d){3})(?=[0-9]*[a-f])[0-9a-f]{7,40}\b/],
  ['file name', /(?<![\w.-])(?:[a-z0-9][a-z0-9_-]*|[A-Z0-9][A-Z0-9_-]*)(?:\.[a-z0-9_-]+)*\.(?:md|json|mjs|cjs|js|ts|tsx|py|ya?ml)\b/],
  // a path: ./ or ../ first, three segments or more, or two with a code-like one (my_util, a.b, x-y); «and/or», «on/off»
  // and dates are no path, and a URL is left out before any check
  ['path', /(?<![\w/.])\.{1,2}\/[\w./-]*|(?<![\w/.])(?=[\w./-]*[a-z])[\w.-]+(?:\/[\w.-]+){2,}|(?<![\w/.])(?=[\w./-]*[a-z])(?=[\w./-]*[A-Za-z0-9][._-][A-Za-z0-9])[\w.-]+\/[\w.-]+/],
];
const CYRILLIC = /[А-Яа-яЁё]/;
// a Latin word of 3 letters or more with a lowercase one: "Fix first", not "CI" or "OK"
const ENGLISH_WORD = /\b(?=[A-Za-z]*[a-z])[A-Za-z]{3,}\b/;
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Why an owner text is not plain, or null: the first id it holds, named with its kind. planIds: the phase's plans,
// whose ids alone count as plan ids (a range such as 10-20 is no plan).
// files: a file name or path is the owner's to open (the steps of an owner action or check), never jargon.
export function jargonIn(text, planIds = [], { files = false } = {}) {
  // a URL (scheme://…) is the owner's to open, never jargon
  const t = String(text ?? '').replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, ' ');
  for (const id of planIds) {
    const m = new RegExp(`(?<![\\w.-])${escapeRe(String(id))}(?![\\w-])`).exec(t);
    if (m) return `plan id ${m[0]}`;
  }
  for (const [kind, re] of JARGON) {
    if (files && (kind === 'file name' || kind === 'path')) continue;
    const m = re.exec(t);
    if (m) return `${kind} ${m[0]}`;
  }
  return null;
}

// The lane's own owner texts, [where, text] pairs: plain words (jargonIn) in the owner's language. A command in
// backticks is the owner's to copy as it is (a file name or a path in it is no jargon), never their reading. Throws the
// first reason; own: the question itself, which a Russian owner reads with a Russian word in it.
const prose = (t) => String(t ?? '').replace(/`[^`\n]*`/g, ' ');
// v0.6.1: more Cyrillic letters than Latin ones (a Russian label quoted in an English sentence is still English)
const mostlyCyrillic = (t) => (t.match(/[А-Яа-яЁё]/g) ?? []).length > (t.match(/[A-Za-z]/g) ?? []).length;
// script false (v0.6.1): the language checks are skipped (the build path's last resort after a session wrote its card
// twice in another language: the card goes as it is rather than the build failing).
export function plainWords(texts, { planIds = [], lang = 'en', own = null, script = true } = {}) {
  for (const [where, t] of texts) {
    const bad = jargonIn(prose(t), planIds);
    if (bad) throw new Error(`${where} holds the ${bad}: the owner reads plain words, so say what it is instead (no ids, plan numbers, finding codes, hashes, file names or paths; a command the owner runs goes in backticks)`);
    if (!script) continue;
    // review 1: every text of a Russian owner, the action and the options included; an acronym (CI, OK) alone is no English
    if (lang === 'ru' && ENGLISH_WORD.test(prose(t)) && !CYRILLIC.test(prose(t))) throw new Error(`${where} has no Russian word: config.lang is ru, so write it in Russian, in plain words`);
    // v0.6.1 (live demo: lang en, a session that followed a Russian CLAUDE.md over its prompt): the other way round
    if (lang !== 'ru' && mostlyCyrillic(prose(t))) throw new Error(`${where} is not in English: config.lang is ${lang}, so write it in English, in plain words (a name shown to the owner in another language may stay, in backticks)`);
  }
  if (script && own !== null && lang === 'ru' && !CYRILLIC.test(prose(own))) throw new Error('the question has no Russian word: config.lang is ru, so write it in Russian, in plain words');
}
// A refusal of plainWords for the language alone.
export const LANGUAGE_REFUSAL = /has no Russian word: config\.lang is ru|is not in English: config\.lang is/;

export const LANE_OPTIONS_MIN = 2;
export const LANE_OPTIONS_MAX = 4;
export const ASK_ID = /^ask-(\d+)$/;

// v0.3.3 (D1, D2): the question a lane asks at a stop that is no checkpoint, with its own options (a decision) or
// turbo's done / later (owner-only work, action). Written in the owner's language with no ids: every text is checked
// (jargonIn), a Russian owner's question must hold a Russian word. Capped and masked like buildQuestion; the
// recommended option goes first, marked. Throws with the reason, so nothing is written.
// autoOk (v0.4.0): turbo may take the recommended option itself after owner.auto_answer_minutes (lib/auto-answer.mjs).
// sign (F1): the UAT rows the owner is asked to sign, with turbo's accept / not now; only the owner's own accept signs
// them (turbo-run uat sign), so the card has no recommended option and is never answered automatically. signText
// (review 1): each row's text (itemText), kept on the question for uat sign and listed in the context in turbo's words
// (the owner's own UAT rows, so not held to the plain-words check), so the owner sees what the Accept signs.
// signClass (#17): the class turbo-uat recorded on each row (recordedClass), or none; with the row text's own floor it
// names, in the card's language, what each row is (owner-only, a live check, waiting for a deploy, unchecked), and a
// technical line per row follows the caller's details. signDefer (v0.8.1) and signFix (#30), the build path's card:
// Defer, then Fix (marked fix: true, which turbo-run uat fix looks for), after accept / not now. Fix signs nothing, so
// the owner's assistant may choose it; only Accept is the owner's alone (answerQuestion, uat sign).
// askedBy 'session' (review 2 of 0.11.10): a session asked the card itself (turbo-run ask, a build session's OWNER
// QUESTION) and takes its answer as a message (answers.mjs laneDeliveryMessage), so a condition given with an option
// reaches it; turbo's own cards (a halt, the merge card, the markup card) are acted on by the option alone.
// push (#43): the supervisor's card for a refused push ({ refusal }: the refusal it names; lib/push.mjs raisePushCard).
// Its option marked allow: true allows that refusal at the answer (lib/answers.mjs); it takes its options only, no own
// words, and is never answered automatically (autoOk stays false).
// A row no sign-off card can show whole, even alone (signRowsShown): nothing is asked; the owner reads it in the owner
// request file and closes it in the UAT itself.
export class RowsTooLong extends Error {}

// Review of 2026-12-24 (a phase that left eight checks to the owner: the card ended in the middle of the fifth, no word
// said that rows were missing, and Accept recorded all eight as checked by them): a card signs only the rows its context
// shows whole. The rows are taken in order while the list, and the line that says how many are left and where to read
// them, fit beside the caller's context; the caller asks again for the others (they still wait: ownerRequest sign).
// texts: each row as the card shows it. The caller's own context goes before a row does.
// -> { context, kept: indexes of the rows shown } | throws RowsTooLong
function signRowsShown(L, context, texts, file) {
  const render = (ctx, kept) => maskSecrets([ctx, `${L.signList}${kept.map((i) => texts[i]).join('; ')}`, kept.length < texts.length ? L.signMore(texts.length - kept.length, file) : ''].filter(Boolean).join(' '));
  for (const ctx of context ? [fit(context, CONTEXT_MAX), ''] : ['']) {
    let kept = [];
    for (const i of texts.keys()) if (render(ctx, [...kept, i]).length <= SIGN_CONTEXT_MAX) kept = [...kept, i];
    if (kept.length) return { context: render(ctx, kept), kept };
  }
  throw new RowsTooLong(`no card can show ${texts.length > 1 ? 'any of these rows' : 'this row'} whole (${SIGN_CONTEXT_MAX} characters at most), and the owner signs only what they were shown: they read it in ${file}, which says how to close it`);
}
// The rows an Accept may sign: a card's own list, or, on a card an older turbo wrote (no signLeft), those of its rows that
// its context shows whole; the phase asks again for the others.
export const rowsShown = (q) => (Array.isArray(q.signLeft) || !Array.isArray(q.signText) ? q.sign
  : q.sign.filter((_, i) => String(q.context ?? '').includes(maskSecrets(String(q.signText[i]).replace(/\s+/g, ' ').trim()))));

const SIGN_KIND_DETAIL = { owner: 'owner-only', live: 'live', deploy: 'waits for a deploy', unchecked: 'turbo did not check it' };
export function laneQuestion({ phase, id, question = '', context = '', options = [], recommended = null, action = null, sign = null, signText = [], signClass = [], signRetest = [], lang = 'en', planIds = [], autoOk = false, script = true, header = '', details = [], signDefer = false, signFix = false, askedBy = null, push = null }) {
  const L = Object.hasOwn(LABELS, lang) ? LABELS[lang] : LABELS.en;
  const option = ([label, description], rec = false) => {
    const whole = String(label ?? '').trim();
    if (!whole) throw new Error('every --option needs a label before its |: "<label>|<description>"');
    return { ...optionText(whole, String(description ?? '').trim()), recommended: rec, signal: show(whole, SIGNAL_MAX), defer: false };
  };
  let kind;
  let text;
  let list;
  if (action !== null && action !== undefined) {
    if (options.length || recommended !== null) throw new Error('--action takes no --option and no --recommended: its options are turbo\'s (done, later)');
    if (!String(action).trim()) throw new Error('--action needs the one thing the owner must do, in plain words');
    kind = 'human-action';
    text = `${L.need}${String(action).trim()}`;
    list = [option(L.done), option(L.doLater)];
  } else if (sign !== null && sign !== undefined) {
    if (options.length || recommended !== null || autoOk) throw new Error("--sign takes no --option, --recommended or --auto-ok: its options are turbo's (accept, not now), and a signature is never answered automatically");
    if (!Array.isArray(sign) || !sign.length || sign.some((n) => !Number.isInteger(n) || n < 1)) throw new Error('--sign needs the numbers of the UAT rows the owner signs');
    if (!String(question).trim()) throw new Error('--question needs what the owner signs, in plain words: each item and why only the owner can accept it');
    if (!Array.isArray(signText) || signText.length !== sign.length) throw new Error('a sign-off card needs the text of each row it signs');
    kind = 'decision';
    text = String(question).trim();
    list = [option(L.sign), option(L.signLater), ...(signDefer ? [option(L.signDefer)] : []), ...(signFix ? [{ ...option(L.signFix), fix: true }] : [])];
  } else {
    if (!String(question).trim()) throw new Error('--question needs the question in plain words: what was done, what is asked, why it matters');
    if (options.length < LANE_OPTIONS_MIN || options.length > LANE_OPTIONS_MAX) throw new Error(`a question needs ${LANE_OPTIONS_MIN} to ${LANE_OPTIONS_MAX} options (--option "<label>|<description>")`);
    if (!Number.isInteger(recommended) || recommended < 1 || recommended > options.length) throw new Error(`--recommended needs the number of the recommended option, 1 to ${options.length}`);
    kind = 'decision';
    text = String(question).trim();
    // v0.11.7: an option that accepts verification gaps keeps its mark (answerQuestion: never the assistant's answer)
    // v0.11.10: so does an option that allows a red-tests fixer's files outside its slice (answerQuestion: never by the
    // assistant's own words; lib/build.mjs grantsOf: taken by its place on the card)
    const built = options.map((o, i) => ({ ...option([o.label, o.description], i + 1 === recommended), ...(o.accepts === true ? { accepts: true } : {}), ...(o.grants === true ? { grants: true } : {}), ...(push && o.allow === true ? { allow: true } : {}) }));
    list = [...built.filter((o) => o.recommended), ...built.filter((o) => !o.recommended)];
  }
  // the lane's own words: the action without turbo's prefix, the options a decision has (turbo's are plain already)
  const own = kind === 'human-action' ? String(action).trim() : text;
  // turbo's own options (an action's, a sign-off card's) are plain already
  const laneOptions = kind === 'decision' && !sign;
  const texts = [['the question', own], ['the context', context], ...(laneOptions ? list.flatMap((o, i) => [[`option ${i + 1}`, o.label], [`option ${i + 1}`, o.description]]) : [])];
  plainWords(texts, { planIds, lang, own, script });
  // #17: a row's class is the one recorded on it raised to the floor of its text; a deploy row says so; a row neither
  // classes is one turbo did not check (never a live check by default)
  // #31: the class by uat-classify's rowClass, as the plan and the recorder have it (signRetest: the rows with a retest:
  // line, so a fix-or-accept row re-tested after its fix is a check of that fix)
  const rows = (sign ?? []).map((n, i) => {
    const floor = classifyItem(signText[i]);
    const recorded = Array.isArray(signClass) && UAT_CLASSES.includes(signClass[i]) ? signClass[i] : null;
    const rc = rowClass({ text: signText[i], recorded, retest: Array.isArray(signRetest) && signRetest[i] === true });
    const cls = rc.class;
    const what = floor.rule.startsWith('deploy') ? 'deploy' : cls === 'D' ? 'owner' : cls === 'C' ? 'live' : 'unchecked';
    const whence = !cls ? 'no class' : rc.rule === FIX_CHOSEN ? `class ${cls}, ${FIX_CHOSEN}` : `class ${cls} ${cls === recorded ? 'recorded by turbo-uat' : 'from the row text'}`;
    return { n, whence, what, text: `${n}. [${L.signKind[what]}] ${String(signText[i] ?? '').replace(/\s+/g, ' ').trim()}` };
  });
  const asked = questionText(text, String(context ?? '').trim());
  const card = sign ? signRowsShown(L, asked.context, rows.map((r) => r.text), `.planning/turbo/run/p${phase}-owner.md`) : null;
  const left = card ? sign.filter((_, i) => !card.kept.includes(i)) : [];
  const signLines = (card?.kept ?? []).map((i) => rows[i]).map((r) => `UAT row ${r.n}: ${r.whence} (${SIGN_KIND_DETAIL[r.what]}); Accept writes result: pass, source: owner on it (turbo-run uat sign)${signDefer ? ', Defer records it as an open follow-up' : ''}${signFix ? ', Fix records it as an issue for a gap round (turbo-run uat fix)' : ''}`);
  const lines = [...(Array.isArray(details) ? details : []), ...(left.length ? [`UAT rows not on this card (they do not fit whole) and not signed by it: ${left.join(', ')}`] : []), ...signLines].map((d) => show(String(d ?? '').replace(/\s+/g, ' ').trim(), DETAIL_MAX)).filter(Boolean).slice(0, DETAILS_MAX);
  const shown = card ? card.context : fit(asked.context, kind === 'human-action' ? STEPS_MAX : CONTEXT_MAX);
  // v0.13.2: turbo answers by itself only what its deny list lets by, and that reads the card (auto-answer.mjs): words cut
  // off here were read by nobody («… then deploy it to production»), so a card with a cut text is the owner's
  const whole = ![shown, ...list.map((o) => o.description)].some((t) => t.endsWith('…'));
  return {
    id, phase: String(phase), plan: null, task: null, kind, gate: 'blocking', header: cut(String(header ?? '').trim(), HEADER_MAX),
    question: asked.question, context: shown,
    // #46: a sign-off card takes one of its options only: own words typed at it (a question about a row) were recorded
    // as the answer, and the build read them as «not now» and stopped the phase
    options: list, allowOther: !sign, condition: null,
    class: kind === 'human-action' ? 'owner-only' : 'decision', topic: null, classified: true,
    agentId: null, stopped: true, state: 'open', answer: null, delivery: null, rev: 1, source: 'lane', autoOk: autoOk === true && whole,
    ...(card ? { sign: card.kept.map((i) => sign[i]), signText: card.kept.map((i) => String(signText[i])), signLeft: left } : {}),
    ...(lines.length ? { details: lines } : {}),
    ...(askedBy === 'session' ? { askedBy: 'session' } : {}),
    ...(push ? { push: { refusal: String(push.refusal) }, allowOther: false, autoOk: false } : {}),
  };
}

// turbo-run ask N (D2): the lane's question goes in as ask-<k> (k after every ask id of the questions and the answers
// file: an answer in git outlives the run directory), an older open lane question of the phase is superseded, and the
// lane's needs-owner record names it. Returns { question, superseded }.
// keepRunning (Stage 6, the build path): a held card (held: true) holds only the work that needs its answer; it writes
// no lane status, supersedes nothing, and no later ask supersedes it.
// plansIn: where the phase's plans are, whose ids no card may name, when that is not root (plans written ahead).
export function askOwner(root, phase, input, { lang = 'en', now = new Date(), keepRunning = false, plansIn = root } = {}) {
  const r = withPhaseLock(root, phase, () => {
    const list = readQuestions(root, phase);
    const used = [...list, ...readAnswers(root, phase)].map((x) => ASK_ID.exec(x.id)).filter(Boolean).map((m) => Number(m[1]));
    const n = Math.max(lastAsk(root, phase), ...used) + 1;
    const id = `ask-${n}`;
    const dir = findPhaseDir(plansIn, phase);
    const planIds = dir ? phaseArtifacts(dir).plans.map((p) => p.id) : [];
    const question = { ...laneQuestion({ ...input, phase, id, lang, planIds }), askedAt: now.toISOString(), ...(keepRunning ? { held: true } : {}) };
    const superseded = keepRunning ? [] : list.filter((q) => q.source === 'lane' && q.state === 'open' && !q.held).map((q) => q.id);
    writeQuestions(root, phase, [...list.filter((q) => !superseded.includes(q.id)), question]);
    try {
      fs.writeFileSync(lastAskFile(root, phase), `${n}\n`);
    } catch { /* numbered past the questions and answers files' ids alone, as before */ }
    return { question, superseded };
  });
  if (!keepRunning) writeLaneStatus(root, phase, 'needs-owner', { reason: `owner question ${r.question.id}`, at: now.toISOString() });
  return r;
}

// v0.13.4: a held card that still stands open, about more of the same than when it was asked (lib/build.mjs haltMerge): its words and
// details anew, under the same id, with the same options, so whoever has it before them answers it as they saw it.
// input: askOwner's. -> the question | null when it is no longer open
export function rewordCard(root, phase, id, input, { lang = 'en' } = {}) {
  return withPhaseLock(root, phase, () => {
    const list = readQuestions(root, phase);
    const q = list.find((x) => x.id === id && x.held && x.state === 'open');
    if (!q) return null;
    const dir = findPhaseDir(root, phase);
    const planIds = dir ? phaseArtifacts(dir).plans.map((p) => p.id) : [];
    const { question, context, details } = laneQuestion({ ...input, phase, id, lang, planIds });
    Object.assign(q, { question, context, details });
    writeQuestions(root, phase, list);
    return q;
  });
}

// spec §5.1: the lane's classes. consent:deploy is a deploy consent (class consent, topic deploy), the only one the
// standing deploy rule answers.
export const CLASSES = Object.freeze(['owner-only', 'consent', 'consent:deploy', 'decision', 'verify']);

// run/p<N>-questions.json (git-ignored) holds the questions; .planning/turbo/answers/p<N>.json (in git) the answers,
// newest last. Both change only inside withPhaseLock, so the first answer wins whichever channel sent it.
export const questionsFile = (root, phase) => path.join(runDir(root), `p${phase}-questions.json`);
export const answersRel = (phase) => `.planning/turbo/answers/p${phase}.json`;
// spec §4.2: the owner's answers live in the control root, also when a lane in a slot reads or writes them
const answersFile = (root, phase) => path.join(stateRoot(root), ...answersRel(phase).split('/'));
export const lockFile = (root, phase) => path.join(runDir(root), `p${phase}-questions.lock`);
// Review of 0.11.9: the highest ask-<n> askOwner handed out in the phase, kept beside the questions file and not in it (its
// readers see the same list). A card withdrawn unanswered (dropLaneQuestions: the build's card on another report, a
// step's card of another session, a phase's restart) is in neither the questions nor the answers file: its id was handed
// out again, and a late answer to the old card (a messenger button, turbo-run answer) landed on the new one.
const lastAskFile = (root, phase) => path.join(runDir(root), `p${phase}-questions.last`);
const lastAsk = (root, phase) => {
  try {
    const n = Number(fs.readFileSync(lastAskFile(root, phase), 'utf8').trim());
    return Number.isInteger(n) && n > 0 ? n : 0;
  } catch {
    return 0;
  }
};

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const listOf = (file) => {
  const v = readJson(file, []);
  return Array.isArray(v) ? v.filter((x) => isObj(x) && typeof x.id === 'string') : [];
};
export const readQuestions = (root, phase) => listOf(questionsFile(root, phase));
export const readAnswers = (root, phase) => listOf(answersFile(root, phase));
export const writeQuestions = (root, phase, list) => writeJsonAtomic(questionsFile(root, phase), list);
// The answers directory holds only p<N>.json in git: its own .gitignore keeps out everything else, the temporary
// files of writeJsonAtomic (p<N>.json.tmp-<pid>, also one a crash left) included, so a commit of the whole directory
// (the lane's, the skill's Commit the answers) never takes one in. Checked before every write by its content (a crash
// may have left it empty or cut; line endings aside) and written atomically: its temporary file lies in the
// git-ignored run directory, never in answers/, and its rename is tried again while Windows refuses it. A rule that
// still cannot be written never costs the answer: writeAnswers writes the answer and warns.
export const ANSWERS_IGNORE_REL = '.planning/turbo/answers/.gitignore';
const ANSWERS_IGNORE = '*\n!p*.json\n!.gitignore\n';
function ensureAnswersIgnore(root) {
  const file = path.join(root, ...ANSWERS_IGNORE_REL.split('/'));
  let now = null;
  try {
    now = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
  } catch { /* absent */ }
  if (now === ANSWERS_IGNORE) return;
  ensureDir(path.dirname(file));
  ensureDir(runDir(root));
  const tmp = path.join(runDir(root), `answers-gitignore.tmp-${process.pid}-${randomUUID()}`);
  try {
    writeFileDurable(tmp, ANSWERS_IGNORE);
    renameWithRetry(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}
const stderrLine = (line) => process.stderr.write(`${line}\n`);
export function writeAnswers(root, phase, list, { warn = stderrLine } = {}) {
  let why = null;
  try {
    ensureAnswersIgnore(stateRoot(root));
  } catch (err) {
    why = String(err?.message ?? err).split(/\r?\n/)[0];
  }
  writeJsonAtomic(answersFile(root, phase), list);
  if (why) warn(`warn: ${ANSWERS_IGNORE_REL} not written (${why}); the answer is written all the same`);
}

// The answer that stands for a question: its newest record that no stop superseded.
export function liveAnswer(records, id) {
  for (let i = records.length - 1; i >= 0; i--) if (records[i].id === id && !records[i].superseded) return records[i];
  return null;
}

const LOCK_WAIT_MS = 5000;
const LOCK_STALE_MS = 30000;
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// Windows reports a lock file that another process is deleting (delete pending) as EPERM or EACCES, on open and on
// stat: there that is a busy lock, not an error.
const busy = (err, platform) => err?.code === 'EEXIST' || (platform === 'win32' && (err?.code === 'EPERM' || err?.code === 'EACCES'));

// The lock file's time and owner token, or null while it is gone or being deleted.
function lockState(file) {
  try {
    const { mtimeMs } = fs.statSync(file);
    return { mtimeMs, token: fs.readFileSync(file, 'utf8') };
  } catch {
    return null;
  }
}

// Takes over a lock a crash left: it is moved aside under a name only this process uses, so of two processes that
// judged the same lock stale only one moves it. When what was moved is not the lock judged stale (another process
// took the lock meanwhile), it is put back, never over a lock taken since: a hard link, or without hard links an
// exclusive copy. Returns true when the stale lock is gone. A window stays: a third process may take the free lock
// between the move and the putting back; then the one whose lock was moved has lost it (its release then leaves the
// third one's lock alone), and two writers may overlap once. It needs two stealers and a fresh lock within
// microseconds of each other, after a crash.
function takeOver(file, seen, token) {
  const aside = `${file}.stale-${token}`;
  try {
    fs.renameSync(file, aside);
  } catch {
    return false; // gone, moved by another process, or not movable here: waited on like a live lock
  }
  const moved = lockState(aside);
  const stale = !moved || (moved.token === seen.token && moved.mtimeMs === seen.mtimeMs);
  if (!stale) {
    try {
      fs.linkSync(aside, file);
    } catch (err) {
      if (err.code !== 'EEXIST') try { fs.copyFileSync(aside, file, fs.constants.COPYFILE_EXCL); } catch { /* taken again meanwhile */ }
    }
  }
  fs.rmSync(aside, { force: true });
  return stale;
}

// withPhaseLock waited waitMs in vain: nothing was changed, and the same call may work a moment later.
export class PhaseLocked extends Error {}

// One writer at a time on a lock file, an exclusive file holding its owner's token. A writer waits up to waitMs; a
// lock older than staleMs was left by a crash and is taken over (takeOver). The lock is released only while it still
// holds this writer's token. locked() makes the error thrown after waitMs in vain. alive(token), when given, says
// whether the lock's owner still runs: a live owner's lock is never taken over, however old.
export function withFileLock(file, fn, { waitMs, staleMs, platform = process.platform, locked, alive = null }) {
  ensureDir(path.dirname(file));
  const token = `${process.pid}-${randomUUID()}`;
  const until = Date.now() + waitMs;
  for (;;) {
    let fd = null;
    try {
      fd = fs.openSync(file, 'wx');
    } catch (err) {
      if (!busy(err, platform)) throw err;
    }
    if (fd !== null) {
      try {
        fs.writeSync(fd, token);
      } catch (err) {
        fs.closeSync(fd);
        fs.rmSync(file, { force: true });
        throw err;
      }
      fs.closeSync(fd);
      break;
    }
    const seen = lockState(file);
    // a stale lock moved aside: try at once; one that cannot be moved is waited on like a live lock
    if (seen && Date.now() - seen.mtimeMs > staleMs && !alive?.(seen.token) && takeOver(file, seen, token)) continue;
    if (Date.now() >= until) throw locked();
    sleepSync(seen ? 25 : 5);
  }
  try {
    return fn();
  } finally {
    if (lockState(file)?.token === token) fs.rmSync(file, { force: true });
  }
}

// Every change to a phase's questions or answers runs inside this lock.
export function withPhaseLock(root, phase, fn, { waitMs = LOCK_WAIT_MS, staleMs = LOCK_STALE_MS, platform = process.platform } = {}) {
  const file = lockFile(root, phase);
  return withFileLock(file, fn, { waitMs, staleMs, platform, locked: () => new PhaseLocked(`the questions of phase ${phase} are locked by another turbo-run (${path.basename(file)}); try again`) });
}

// Every checkpoint of the phase's plans, the plans still open (no SUMMARY), and the plan files whose name cannot make
// a question id (QUESTION_ID: a space, a quote or a percent sign would reach a wake prompt, and turbo-run answer
// refuses such an id): their checkpoints are no questions. ids: every plan of the phase (no owner text holds one).
export function planCheckpoints(root, phase) {
  const dir = findPhaseDir(root, phase);
  const items = [];
  const open = new Set();
  const skipped = [];
  const ids = [];
  if (!dir) return { items, open, skipped, ids };
  for (const p of phaseArtifacts(dir).plans) {
    ids.push(p.id);
    if (!p.hasSummary) open.add(p.id);
    let text;
    try {
      text = fs.readFileSync(path.join(dir, p.file), 'utf8');
    } catch {
      continue;
    }
    const list = parseCheckpoints(text);
    if (list.some((cp) => !QUESTION_ID.test(questionId(p.id, cp.task)))) {
      skipped.push({ plan: p.id, file: p.file });
      continue;
    }
    const file = planPlace(root, path.join(dir, p.file));
    for (const cp of list) items.push({ plan: p.id, cp, file });
  }
  return { items, open, skipped, ids };
}

// The question's state and answer summary from the answers file: open, answered, deferred (the owner wants to be
// asked at the stop), or delivered (kept once the lane delivered it).
function withAnswer(q, live, delivered) {
  if (!live) return { ...q, state: 'open', answer: null };
  const answer = { option: live.option, label: live.label, answer: live.answer, by: live.by, at: live.at, conditional: live.conditional };
  return { ...q, answer, state: live.defer ? 'deferred' : delivered ? 'delivered' : 'answered' };
}

// taken: whether an executor got the answer that stands (answers.mjs handPreAnswers)
const KEEP = ['class', 'topic', 'classified', 'agentId', 'stopped', 'delivery', 'askedAt', 'diagnosis', 'taken'];

// What a rebuilt question keeps from its earlier version: the lane's class, the agent and the stop, the delivery, the
// time it was asked (v0.4.0, the auto-answer clock). rev counts changes of its options, so a channel that showed the
// old ones knows they are gone; new options are a new question: their clock starts again (now).
// rewritten (v0.13.2): the plan changed the checkpoint itself (its cpHash). Every verification asked ahead has the same
// two options and every action the same one, so by its options alone a rewritten one was still the old question: the
// button under the old text accepted the new check, and turbo did too, on the old one's clock and class. The class was
// given to the old text, so the lane classifies it again; a card that reads the same needs no second one.
const OF_THE_TEXT = ['class', 'topic', 'classified', 'taken'];
function carry(fresh, old, answers, now = null, { rewritten = false } = {}) {
  const q = { ...fresh };
  if (old) {
    for (const k of KEEP) if (old[k] !== undefined && !(rewritten && OF_THE_TEXT.includes(k))) q[k] = old[k];
    const same = JSON.stringify(old.options) === JSON.stringify(fresh.options) && old.allowOther === fresh.allowOther
      && !(rewritten && (old.question !== fresh.question || old.context !== fresh.context));
    q.rev = same ? old.rev || 1 : (old.rev || 1) + 1;
    if (!same) delete q.askedAt;
  }
  if (now && !q.askedAt) q.askedAt = now.toISOString();
  return withAnswer(q, liveAnswer(answers, q.id), old?.state === 'delivered');
}

// turbo-run questions N: the questions of the plans without a SUMMARY, rebuilt from the plans (spec §5.1). warn gets
// one line per open plan whose name cannot make a question id.
export function refreshQuestions(root, phase, { lang = 'en', lead = leadsAt(root), warn = () => {}, now = new Date() } = {}) {
  return withPhaseLock(root, phase, () => {
    const { items, open, skipped, ids } = planCheckpoints(root, phase);
    for (const s of skipped) {
      if (open.has(s.plan)) warn(`plan ${s.file}: its name cannot make a question id (letters, digits, . _ - only, at most 64 characters with -t<task>), so its checkpoints are no owner questions; for the owner: rename the plan file; a lane never renames plan files`);
    }
    const prev = new Map(readQuestions(root, phase).map((q) => [q.id, q]));
    const answers = readAnswers(root, phase);
    const next = [];
    let superseded = false;
    for (const { plan, cp, file } of items) {
      if (!open.has(plan)) continue;
      const id = questionId(plan, cp.task);
      const old = prev.get(id);
      const built = slotContext(root, buildQuestion(cp, { phase, plan, lang, lead, stopped: Boolean(old?.stopped), planIds: ids, file }), { lang });
      // a stop that carries the lane's diagnosis keeps it (stopQuestion): the plan's text is what did not work
      const words = old?.stopped && old.diagnosis > 0 && built.kind === 'human-action' && !built.sitting ? { question: old.question, context: old.context, options: old.options } : {};
      // an answer given ahead holds for the checkpoint it answered: when the plan changed it (a checker's revision while
      // the phase plans, a task renumbered), the answer is set aside and the question asked anew
      const live = liveAnswer(answers, id);
      const changed = Boolean(live?.cpHash) && !live.defer && live.cpHash !== built.cpHash && !old?.stopped && old?.state !== 'delivered';
      // a done on a live sitting (recorded before sittings were told apart, at a stop or ahead) is no answer: set aside,
      // the question opens with the way into the sitting, unless the lane already took it (delivered)
      const doneSitting = !changed && Boolean(built.sitting) && doneAnswer(live) && old?.state !== 'delivered';
      if (changed || doneSitting) {
        Object.assign(live, { superseded: now.toISOString(), supersededBy: changed ? 'plan-change' : 'sitting' });
        superseded = true;
      }
      // an answer the lane took (delivered) is history; a question an older turbo wrote has no cpHash to tell by
      const rewritten = changed || (Boolean(old?.cpHash) && old.cpHash !== built.cpHash && old.state !== 'delivered');
      const q = carry({ ...built, ...words }, old, answers, now, { rewritten });
      if ((changed || doneSitting) && old && q.rev === (old.rev || 1)) Object.assign(q, { rev: q.rev + 1, askedAt: now.toISOString() });
      next.push(q);
    }
    if (superseded) writeAnswers(root, phase, answers);
    // v0.13.2: no plan of the phase in this checkout: they are in the slot of its lane, and the list here is that lane's.
    // Rebuilt from nothing, it lost every checkpoint the lane had stopped for, and the lane waited for good
    if (!ids.length) for (const q of prev.values()) if (q.source !== 'lane') next.push(carry(q, q, answers));
    // a checkpoint the lane named at a stop stays while its plan is open
    for (const q of prev.values()) {
      if (q.source === 'stop' && open.has(q.plan) && !next.some((x) => x.id === q.id)) next.push(carry(q, q, answers));
    }
    // a lane's own question (v0.3.3) stays until the lane took its answer
    for (const q of prev.values()) if (q.source === 'lane' && q.state !== 'delivered') next.push(carry(q, q, answers));
    writeQuestions(root, phase, next);
    return next;
  });
}

// turbo-run phase-step N --reset (v0.13.2): the number is a new phase's (a milestone that counts from 1 again), whose plans
// make the same ids. The old phase's questions go, and its answers, kept in the file, stand no more: a stop at the new
// phase's checkpoint got «answered» at once, with what the owner had said to another question of another milestone.
// before (the supervisor's new lane, lib/supervisor.mjs dropOldRound): only what was asked or answered before that time, the
// old phase's merge; the owner may have answered the new phase's questions ahead since. -> how many answers were set aside
export function resetQuestions(root, phase, { now = new Date(), before = null } = {}) {
  const old = (at) => before === null || !(Date.parse(at) >= Date.parse(before));
  return withPhaseLock(root, phase, () => {
    const answers = readAnswers(root, phase);
    const live = answers.filter((r) => !r.superseded && old(r.at));
    for (const r of live) Object.assign(r, { superseded: now.toISOString(), supersededBy: 'reset' });
    if (live.length) writeAnswers(root, phase, answers);
    const list = readQuestions(root, phase);
    if (list.some((q) => old(q.askedAt))) writeQuestions(root, phase, list.filter((q) => !old(q.askedAt)));
    return live.length;
  });
}

export function parseClasses(spec) {
  const pairs = String(spec ?? '').split(',').map((s) => s.trim()).filter(Boolean).map((s) => {
    const at = s.indexOf('=');
    return at > 0 ? [s.slice(0, at).trim(), s.slice(at + 1).trim()] : [s, ''];
  });
  if (!pairs.length) throw new Error('--class needs <id>=<class>[,<id>=<class>…]');
  for (const [id, c] of pairs) if (!CLASSES.includes(c)) throw new Error(`unknown class ${c || '(none)'} for ${id}: use one of ${CLASSES.join(', ')}`);
  return pairs;
}

// turbo-run questions N --class <id>=<class>,…: the lane's classification (spec §5.1). Only class and topic change.
export function classifyQuestions(root, phase, spec) {
  const pairs = parseClasses(spec);
  return withPhaseLock(root, phase, () => {
    const list = readQuestions(root, phase);
    const missing = pairs.map(([id]) => id).filter((id) => !list.some((q) => q.id === id));
    if (missing.length) throw new Error(`no question ${missing.join(', ')} in phase ${phase}`);
    for (const [id, c] of pairs) {
      const [cls, topic] = c.split(':');
      Object.assign(list.find((q) => q.id === id), { class: cls, topic: topic || null, classified: true });
    }
    writeQuestions(root, phase, list);
    return list;
  });
}

export const DELIVERY_PATHS = Object.freeze(['same-agent', 'continuation', 'lane']);

// The lane stands at a checkpoint (spec §5.3): the executor agentId returned it. An answer that stands (not a
// preference to be asked, not one whose condition the executor reports unmet, not one already delivered to this
// checkpoint: an agent that returns the same checkpoint after its answer asks again) is delivered at once:
// "answered". Otherwise the question opens again as a stop, with the options the waiting agent takes: "stopped". A
// superseded answer stays in the answers file, marked with the time.
// A human action the owner answered that comes back (its check failed after Done) takes the lane's own words when it
// gives them, question (the shortest fix) and context (what it saw, why the last attempt did not work), instead of the
// instructions that did not work; diagnosis counts those stops. Other kinds always keep the plan's text and options.
export function stopQuestion(root, phase, id, { agentId, unmet = false, kind = null, question = '', context = '', lang = 'en', lead = leadsAt(root), now = new Date() } = {}) {
  // a checkpoint of a plan whose file name cannot make a question id (refreshQuestions skips it): the owner's
  if (!QUESTION_ID.test(String(id))) throw new Error(`not a question id: ${id}: its plan's file name cannot make an owner question; stop for the owner, and never rename the plan file`);
  if (!AGENT_ID.test(String(agentId ?? ''))) throw new Error('--agent needs the id of the agent that returned the checkpoint');
  return withPhaseLock(root, phase, () => {
    const list = readQuestions(root, phase);
    const at = list.findIndex((q) => q.id === id);
    const q = at >= 0 ? list[at] : null;
    const answers = readAnswers(root, phase);
    const live = liveAnswer(answers, id);
    const plans = plansOnce(root, phase);
    // a done on a live sitting (one recorded before sittings were told apart) is never delivered: the stop asks again
    const doneSitting = Boolean(q) && doneAnswer(live) && sittingQuestion(q, plans);
    if (q && live && !live.defer && !unmet && q.state !== 'delivered' && !doneSitting) {
      list[at] = { ...q, agentId, stopped: true };
      writeQuestions(root, phase, list);
      return { status: 'answered', question: list[at] };
    }
    const planned = q?.source === 'stop' ? null : plans();
    const found = planned?.items.find((x) => questionId(x.plan, x.cp.task) === id);
    const words = String(question).trim();
    // a live sitting's card is always the plan's (the way into the sitting), never a diagnosis of a failed action
    const sitting = found ? sittingCheckpoint(found.cp) : q?.sitting === true;
    const human = !sitting && (found ? found.cp.kind : q?.kind) === 'human-action' && (Boolean(found) || q?.source === 'stop');
    // the owner answered it (Done, or own words; a wish to be asked later is no attempt) and its check failed
    const tried = Boolean(q) && ((Boolean(live) && !live.defer) || q.state === 'delivered');
    const reword = human && tried && Boolean(words);
    // the lane's words go to the owner as they are: plain words in their language, checked before anything is written
    if (reword) plainWords([['the question', words], ['the context', context]], { planIds: (planned ?? planCheckpoints(root, phase)).ids, lang, own: words });
    if (live) {
      // why the stop set it aside (releaseStops keeps the answer of a stop that only came back, 'stop'): a preference
      // asked at the stop, a done on a live sitting, an answer whose condition did not hold, the lane's new diagnosis of
      // a failed action
      const by = live.defer ? 'defer' : doneSitting ? 'sitting' : unmet ? 'unmet' : reword ? 'diagnosis' : 'stop';
      Object.assign(live, { superseded: now.toISOString(), supersededBy: by });
      writeAnswers(root, phase, answers);
    }
    let fresh;
    let diagnosis = 0;
    if (reword) {
      diagnosis = (q.diagnosis || 0) + 1;
      const again = diagnosis >= 2;
      fresh = found
        ? buildQuestion(found.cp, { phase, plan: found.plan, lang, stopped: true, planIds: planned.ids, own: words, ownContext: context, again })
        : dynamicQuestion({ phase, id, kind: q.kind, question: words, context, lang, again });
    } else if (human && !words && q?.diagnosis > 0) {
      // a stop without new words keeps the lane's last diagnosis: never the instructions that did not work again
      fresh = q;
      diagnosis = q.diagnosis;
    } else if (found) fresh = slotContext(root, buildQuestion(found.cp, { phase, plan: found.plan, lang, lead, stopped: true, planIds: planned.ids, file: found.file }), { lang });
    else if (q) {
      fresh = q;
      diagnosis = q.diagnosis || 0;
    } else if (['human-verify', 'human-action'].includes(kind) && words) fresh = dynamicQuestion({ phase, id, kind, question: words, context, lang });
    else throw new Error(`no question ${id} in phase ${phase}: for a checkpoint that is no task of the plan, add --kind human-verify|human-action and --question <one line>`);
    const next = {
      ...fresh,
      class: q?.class ?? fresh.class, topic: q?.topic ?? null, classified: Boolean(q?.classified),
      diagnosis,
      agentId, stopped: true, state: 'open', answer: null, delivery: null, rev: q ? (q.rev || 1) + 1 : 1,
      // v0.4.0: the auto-answer clock starts again at the stop
      askedAt: now.toISOString(),
    };
    if (at >= 0) list[at] = next;
    else list.push(next);
    writeQuestions(root, phase, list);
    return { status: 'stopped', question: next };
  });
}

// The lane question a needs-owner reason names (owner question ask-<k>), or null.
export const askNamed = (reason) => /^owner questions?\s+(ask-\d+)\b/i.exec(String(reason ?? ''))?.[1] ?? null;

// review 1: the phase starts or restarts a step (a fresh lane, the owner's resume, the hand-back of a sitting): its lane
// questions not yet delivered are dropped, so a stale one never blocks a wake or answers another step; the restarted
// step asks again. The answers file keeps what was answered. Returns the ids dropped.
// Held cards (askOwner keepRunning) stay: the build closes one itself by naming it in `ids`, which drops only the
// undelivered lane questions among them. open (v0.13.7): only one nobody has answered, looked at under the lock an answer is written
// under too, so that no answer is accepted and thrown away at the same moment.
export function dropLaneQuestions(root, phase, { ids = null, open = false } = {}) {
  return withPhaseLock(root, phase, () => {
    const list = readQuestions(root, phase);
    const drop = list.filter((q) => q.source === 'lane' && (open ? q.state === 'open' : q.state !== 'delivered') && (ids === null ? !q.held : ids.includes(q.id))).map((q) => q.id);
    if (drop.length) writeQuestions(root, phase, list.filter((q) => !drop.includes(q.id)));
    return drop;
  });
}

// The stops of a phase (spec §5.5.1): waiting (still open) and ready (answered, not yet delivered, with an agent).
// Only questions with a usable id: their ids go into wake and resume prompts.
// ask (review 1): when given (an id or null), only the lane question the lane's current needs-owner record names counts;
// any other lane question is stale and neither waits nor is delivered.
export function deliveryState(root, phase, { ask } = {}) {
  const stops = readQuestions(root, phase).filter((q) => q.stopped && QUESTION_ID.test(q.id) && (ask === undefined || q.source !== 'lane' || q.id === ask));
  // a done on a live sitting (recorded before sittings were told apart; the same test as deliveries: its mark, else its
  // plan) is nothing to deliver: the stop still waits, and the next refresh opens it with the way into the sitting
  const plans = plansOnce(root, phase);
  const doneSitting = (q) => q.state === 'answered' && doneAnswer(q.answer) && sittingQuestion(q, plans);
  // a lane's own question has no agent: the lane session itself takes its answer (v0.3.3, D4)
  return {
    waiting: stops.filter((q) => q.state === 'open' || doneSitting(q)),
    ready: stops.filter((q) => q.state === 'answered' && !doneSitting(q) && (q.agentId || q.source === 'lane')),
  };
}

// turbo-run questions N --delivered <id> --path <how> (spec §5.5.4): the path on the question and in the step's note.
export function markDelivered(root, phase, id, how, { now = new Date() } = {}) {
  if (!DELIVERY_PATHS.includes(how)) throw new Error(`--path must be ${DELIVERY_PATHS.join(' or ')}`);
  const q = withPhaseLock(root, phase, () => {
    const list = readQuestions(root, phase);
    const one = list.find((x) => x.id === id);
    if (!one) throw new Error(`no question ${id} in phase ${phase}`);
    if (one.source === 'lane' && how !== 'lane') throw new Error(`lane question ${id} is delivered on the lane path: --path lane`);
    if (one.source !== 'lane' && how === 'lane') throw new Error(`--path lane is only a lane question's (turbo-run ask); ${id} is a checkpoint's`);
    if (one.state !== 'answered') throw new Error(`question ${id} is ${one.state}, not answered`);
    Object.assign(one, { state: 'delivered', delivery: { path: how, at: now.toISOString() } });
    writeQuestions(root, phase, list);
    return one;
  });
  noteStep(root, phase, `owner answer ${id}: ${how}`, { now });
  return q;
}
