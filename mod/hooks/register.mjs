// turbo-view: the gsd-turbo live view (spec §7). A thin shell over view-model.mjs: it finds the project's
// .planning/turbo/, reads `turbo-run view --json` on a clock, draws the pane and the band above the prompt, shows
// toasts, and sends pane answers to `turbo-run answer … --by pane --rev <n>`. Module state is lost on a reload; the
// next read rebuilds it.
import { BACKGROUND_MS, NO_FIELD, PANE_ID, PANE_TITLE, afterAnswer, ancestorDirs, answerArgv, briefArgv, answerToast, bandLine, bandStyle, cardKey, diffViews, firstLine, isWindowsPath, joinPath, keepDraft, nodeCandidates, notSentToast, openField, parseView, refreshMs, render, shouldAutoOpen, turboDir, turboRunPath, viewArgv, withBrief, wordsFor } from './view-model.mjs';

const VIEW_TIMEOUT_MS = 10000;
const ANSWER_TIMEOUT_MS = 30000;
// v0.10.0: how long a session start waits for the brief at most (a kept phase list makes it about half a second)
const BRIEF_TIMEOUT_MS = 15000;
const TOAST_MS = 8000;

let root = null; // the project directory whose .planning/ holds turbo/, or null
let bin = null; // turbo-run.mjs
let node = null; // the absolute node that runs it (findNode)
let view = null; // the last view read
let seen = {}; // each lane as last seen, for the toasts (view-model.mjs diffViews)
let error = null; // why the last read failed
let busy = false; // a read is running
let again = false; // a forced read was asked for while one was running
let timer = null;
let period = 0;
let clockError = null; // why the clock last failed to start, logged once
let live = false; // an interactive session started (a -p run never reads)
// The first band draw, /turbo-view or a session that started or resumed in a terminal started the reads.
// session.start may come before the folder is trusted (the docs do not say), so it looks up and spawns nothing
// itself: the classic SessionStart event (startup, resume, clear, compact) is what starts them at a session's start,
// since Claude Code runs it only in a folder it trusts.
let started = false;
let trusted = false; // classic SessionStart ran
let attached = true; // a surface is attached: only then the mod opens the pane and shows toasts
let opened = false; // the pane was opened once in this module's life; the clock never reopens a closed pane
// The mod's own open of the pane waits undrawn: Claude Code places a pane nobody asked for only from 144 columns (110
// for one the person opened before). The band says how to open it, and the owner's next prompt opens it (askAgain).
let waiting = false;
let closedByOwner = false; // the owner closed the pane by hand: never opened again unasked
let askedOnce = false; // the owner's prompt opened it once in this module's life: never retried on every prompt
// How long the owner's prompt waits for that open at most: a hung open never holds the prompt.
const ASK_WAIT_MS = 1500;
// The "Other…" field (view-model.mjs): every read redraws the pane, so what is typed is kept here and drawn back.
let field = NO_FIELD;
const sending = new Set(); // questions with an answer on its way (view-model.mjs cardKey: two phases may each have an ask-1)

// The first directory up from the session's that has .planning/ (the project turbo-run finds), if it has turbo/.
async function locate($) {
  root = null;
  for (const dir of ancestorDirs(await $.session.cwd())) {
    if (!(await $.fs.exists(joinPath(dir, '.planning')))) continue;
    if (await $.fs.exists(joinPath(dir, '.planning', 'turbo'))) root = dir;
    return;
  }
}

async function findBin($) {
  return turboRunPath({ bin: await $.env.get('TURBO_VIEW_BIN'), configDir: await $.env.get('CLAUDE_CONFIG_DIR'), home: (await $.env.get('USERPROFILE')) || (await $.env.get('HOME')) });
}

// The absolute node every child process of the mod runs with: the first absolute PATH directory that has it. A bare
// `node` would be looked up in the project (the child's working directory) first on Windows.
async function findNode($, at = root) {
  const pathVar = (await $.env.get('PATH')) || (await $.env.get('Path')) || '';
  for (const file of nodeCandidates({ pathVar, windows: isWindowsPath(at) })) {
    if (await $.fs.exists(file)) return file;
  }
  throw new Error('node not found in PATH');
}

// Whether a terminal or an app is attached to the session; true when the surfaces cannot be read.
async function isAttached($) {
  try {
    return (await $.session.surfaces()).length > 0;
  } catch {
    return true;
  }
}

// Gap 1 (v0.4.0): a session that starts or resumes (claude --resume after a crash) in a turbo project reads the run
// at once and opens the pane by itself (refresh, shouldAutoOpen) without waiting for a draw or /turbo-view. Only an
// interactive session (live) in a trusted folder with a surface attached: a background session no terminal is
// attached to, or one whose surfaces cannot be read, waits for its first band draw as before.
async function startReads($) {
  if (!live || !trusted || started) return;
  try {
    if (!(await $.session.surfaces()).length) return;
  } catch {
    return;
  }
  void refresh($, false);
}

// v0.10.0: turbo-run brief --session-start in this project, or '' (no turbo here, turbo-run silent or failing, time
// out): the session's start never waits longer than BRIEF_TIMEOUT_MS for it and never fails for it.
async function sessionBrief($) {
  try {
    if (!root) await locate($);
    // v0.13.0: also in the folder that holds a project's slots, where turbo-run says which folder to open instead
    const at = root ?? (await slotsFolder($));
    if (!at) return '';
    await runner($, at);
    const r = await $.process.run(briefArgv({ node, turboRun: bin, root: at }), { cwd: turboDir(bin) || at, timeoutMs: BRIEF_TIMEOUT_MS });
    return r?.exitCode === 0 ? String(r.stdout ?? '') : '';
  } catch {
    return '';
  }
}

// The session's own directory when turbo's slots lie right in it (lane-<k> with turbo's record), else null.
async function slotsFolder($) {
  const dir = await $.session.cwd();
  for (const k of [1, 2, 3]) if (await $.fs.exists(joinPath(dir, `lane-${k}`, '.git', 'turbo-lane.json'))) return dir;
  return null;
}

// bin and node as a read or an answer needs them, looked up again when missing: a press after a failed read still
// answers, or the error says why it cannot.
async function runner($, at = root) {
  bin = bin || (await findBin($));
  if (!bin) throw new Error('cannot find turbo-run: neither CLAUDE_CONFIG_DIR nor a home directory is set');
  // checked every time: node run on a missing script prints only its loader's stack
  if (!(await $.fs.exists(bin))) throw new Error(`turbo-run not found at ${bin}`);
  node = node || (await findNode($, at));
}

// One clock for every read: view.refresh_seconds while a surface is attached (also when the surfaces cannot be
// read), 15 s otherwise and outside turbo. A clock that failed to start stays null, so the next call starts it.
async function arm($, known) {
  attached = known ?? (await isAttached($));
  const ms = root ? refreshMs(view, attached) : BACKGROUND_MS;
  if (timer && ms === period) return;
  if (timer) timer.cancel();
  timer = null;
  timer = $.clock.every(ms, () => {
    void refresh($, false);
  });
  period = ms;
}

// arm, with a failure logged once until the clock runs again: the band retries it on every draw.
async function keepClock($, known) {
  try {
    await arm($, known);
    clockError = null;
  } catch (err) {
    const why = firstLine(err?.message ?? err);
    if (why !== clockError) $.ui.log(`turbo-view: clock not set: ${why}`);
    clockError = why;
  }
}

// Reads the view once: finds the project first, then runs turbo-run view --json in it.
async function read($) {
  if (!root) await locate($);
  if (!root) {
    view = null;
    error = null;
    return;
  }
  await runner($);
  let r;
  try {
    r = await $.process.run(viewArgv({ node, turboRun: bin, root }), { cwd: turboDir(bin) || root, timeoutMs: VIEW_TIMEOUT_MS });
  } catch (err) {
    node = null; // looked up again at the next read: node moved, or a version manager switched it
    throw err;
  }
  if (r.exitCode !== 0) throw new Error(firstLine(r.stderr) || `turbo-run view exited with ${r.exitCode}`);
  const next = parseView(r.stdout);
  const changes = diffViews(view, next, seen);
  // nobody looks at a session without a surface (a background lane): what changed is kept, not shown
  if (attached) for (const text of changes.toasts) $.ui.toast(text, { timeoutMs: TOAST_MS });
  seen = changes.seen;
  view = next;
  error = null;
  field = keepDraft(field, next);
}

// force: read again right after a read that is already running (after an answer), instead of skipping.
async function refresh($, force) {
  if (busy) {
    if (force) again = true;
    return;
  }
  busy = true;
  started = true;
  attached = await isAttached($);
  try {
    await read($);
  } catch (err) {
    error = firstLine(err?.message ?? err) || 'unknown error';
  } finally {
    busy = false;
  }
  if (attached && !opened && shouldAutoOpen(view)) {
    opened = true;
    try {
      const r = await $.ui.open({ id: PANE_ID, title: PANE_TITLE });
      // a close by the owner while the open ran stands
      waiting = !closedByOwner && r?.isPlaced === false;
    } catch (err) {
      $.ui.log(`turbo-view: pane not opened: ${firstLine(err?.message ?? err)}`);
    }
  } else if (waiting) await checkPlaced($);
  await keepClock($, attached);
  $.ui.invalidate('ui.render');
  if (again) {
    again = false;
    await refresh($, false);
  }
}

// A waiting pane is placed once the terminal widens to the floor: the band stops saying how to open it.
async function checkPlaced($) {
  try {
    const pane = (await $.ui.panes()).find((p) => p.id === PANE_ID);
    waiting = Boolean(pane && !pane.isPlaced);
  } catch {
    // the panes cannot be read: the hint stays until the pane opens
  }
}

// The owner's own prompt counts as asking (Claude Code places such an open at any width): a pane the mod opened that
// waits undrawn is opened again here, once per module life, and never after the owner closed it by hand. The prompt
// goes on unchanged whatever the open does.
async function askAgain($) {
  if (!live || !waiting || closedByOwner || askedOnce) return;
  askedOnce = true;
  try {
    const r = await $.ui.open({ id: PANE_ID, title: PANE_TITLE });
    waiting = !closedByOwner && r?.isPlaced === false;
  } catch (err) {
    $.ui.log(`turbo-view: pane not opened: ${firstLine(err?.message ?? err)}`);
  }
  $.ui.invalidate('ui.render');
}

// The time now for an answer's toast; NaN (no time shown) when the clock cannot be read.
async function now($) {
  try {
    return await $.clock.now();
  } catch {
    return NaN;
  }
}

// One answer per question at a time. S1's arbiter exits with a code for every outcome (answered, already answered,
// changed since it was shown, refused); the toast says it in words from that code and what was sent (view-model.mjs
// answerToast), never the arbiter's line with its ids. The pane reads the run again at once.
async function send($, q, choice, sent) {
  const card = cardKey(q);
  if (sending.has(card)) return;
  sending.add(card);
  try {
    if (!root) throw new Error('no .planning/turbo/ in this directory or above it');
    await runner($);
  } catch (err) {
    sending.delete(card);
    $.ui.toast(notSentToast(view, firstLine(err?.message ?? err)), { timeoutMs: TOAST_MS });
    return;
  }
  try {
    const r = await $.process.run(answerArgv({ node, turboRun: bin, root, question: q, ...choice }), { cwd: turboDir(bin) || root, timeoutMs: ANSWER_TIMEOUT_MS });
    const nowMs = r.exitCode === 0 ? await now($) : NaN;
    $.ui.toast(answerToast(view, { code: r.exitCode, stdout: r.stdout, stderr: r.stderr, sent, nowMs }), { timeoutMs: TOAST_MS });
    field = afterAnswer(field, q, r.exitCode);
  } catch (err) {
    $.ui.toast(notSentToast(view, firstLine(err?.message ?? err)), { timeoutMs: TOAST_MS });
  } finally {
    sending.delete(card);
  }
  await refresh($, true);
}

// A press in the pane (view-model.mjs render): an option answers at once, Other… opens the field.
function press($, act) {
  if (act.other) {
    field = openField(field, act.question);
    $.ui.invalidate('ui.render');
    return;
  }
  void send($, act.question, { option: act.option }, act.label);
}

// The pane's node tree drawn with the surface's elements; the controls get their handlers here.
function draw($, E, node) {
  if (typeof node === 'string') return node;
  if (node.type === 'Button') return E.Button({ ...node.props, onPress: () => press($, node.press) });
  if (node.type === 'Input') {
    const q = node.input.question;
    return E.Input({
      ...node.props,
      onInput: (value) => {
        field = { ...field, draft: value, draftFor: cardKey(q) };
      },
      onSubmit: (value) => {
        const text = value.trim();
        if (text) {
          // kept if the answer is refused or the question changed meanwhile
          field = { ...field, draft: value, draftFor: cardKey(q) };
          void send($, q, { text }, text);
          return;
        }
        field = NO_FIELD;
        $.ui.invalidate('ui.render');
      },
    });
  }
  return E[node.type]({ ...node.props, children: (node.children ?? []).map((c) => draw($, E, c)) });
}

export function register(on) {
  on('session.start', async ($, e, next) => {
    // a -p run draws nowhere and nobody answers there: the mod stays idle
    if (!e.isInteractive) return next(e);
    live = true;
    try {
      await $.command.register({ name: 'turbo-view', description: 'Open the gsd-turbo live view: lanes, subagents, questions, commits', immediate: true });
    } catch (err) {
      $.ui.log(`turbo-view: /turbo-view not registered: ${firstLine(err?.message ?? err)}`);
    }
    // a band drawn before this hook ran (live was still false: it started nothing) is drawn again, and that draw
    // starts the reads; a classic SessionStart that came first starts them now
    $.ui.invalidate('ui.render');
    await startReads($);
    return next(e);
  });

  // Gap 1: every session start and resume (also /clear and a compaction, which find the reads started) in a folder
  // Claude Code trusts: the reads start, and the pane opens by itself when there is something to watch. Where an
  // organization manages Claude Code this event skips installed plugins: the band's first draw starts the reads there.
  // A failure here never holds the session's start (.catch).
  // v0.10.0: and the model of the new session gets turbo's one-page brief in its context (sessionBrief).
  on('classic.SessionStart', async ($, e, next) => {
    trusted = true;
    await startReads($);
    const r = await next(e);
    return withBrief(r, await sessionBrief($));
  }).catch(($, e, next) => next(e));

  on('command.run', { command: 'turbo-view' }, async ($) => {
    if (!root) await locate($);
    if (!root) return { text: 'turbo-view: no .planning/turbo/ in this directory or above it' };
    opened = true;
    closedByOwner = false;
    try {
      waiting = (await $.ui.open({ id: PANE_ID, title: PANE_TITLE, focus: true }))?.isPlaced === false;
    } catch (err) {
      // Claude Code names the mod in the message already: "turbo-view: $.ui.open: <reason>"
      $.ui.toast(wordsFor(view).paneNotOpened(firstLine(err?.message ?? err).replace(/^turbo-view: /, '')), { timeoutMs: TOAST_MS });
    }
    // reads at once, and starts the clock again if it failed to start
    void refresh($, true);
    return {};
  });

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    // the first draw starts the reads; after that, a clock that failed to start is tried again on every draw
    if (live && !started) void refresh($, false);
    else if (live && !timer) void keepClock($);
    const line = bandLine(view, { error, paneWaiting: waiting });
    if (!line) return next(e);
    const { Box, Text } = $.ui.resolve(e);
    // one colour, the verdict's: green all fine, amber an answer waits or a phase is silent, red stopped or CI red
    const mine = Text({ children: [line], wrap: 'truncate-end', ...bandStyle(view, { error }) });
    const theirs = await next(e);
    return theirs ? Box({ flexDirection: 'column', children: [mine, theirs] }) : mine;
  });

  // w1: the owner's own prompt (typed or queued at the prompt: origin composer; never a task notification, a peer, a
  // schedule or the SDK) opens a pane that waits undrawn. The prompt waits ASK_WAIT_MS at most, then goes on as it came.
  on('prompt.submit', async ($, e, next) => {
    if (e.origin?.kind === 'composer') {
      try {
        await Promise.race([askAgain($), $.clock.sleep(ASK_WAIT_MS)]);
      } catch {
        // never in the prompt's way
      }
    }
    return next(e);
  });

  // a pane the owner closes by hand stays closed: neither the clock nor a prompt opens it again; /turbo-view does
  on('ui.close', { id: PANE_ID }, async ($, e, next) => {
    if (e.origin?.kind === 'person') {
      closedByOwner = true;
      waiting = false;
    }
    return next(e);
  });

  // the pane: view-model.mjs render's tree (sections, question cards, colours), the field drawn with what was typed,
  // sized to the pane's width so a long action is cut before a helper's time
  on('ui.render', { component: 'Pane', requestId: 'turbo-view' }, async ($, e) => draw($, $.ui.resolve(e), render(view, { error, field, columns: e.props?.bodyColumns })));
}
