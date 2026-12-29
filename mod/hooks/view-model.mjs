// The turbo-view mod's view model (spec §7): what the pane, the band above the prompt and the toasts show for one
// `turbo-run view --json` object (S0's contract, v 1), in plain words: a verdict first, then the phase, its helpers,
// the questions waiting for the owner and the latest commits. Pure functions without imports or host APIs: the mod's
// hooks module imports this file, and node --test runs it in CI (test/view-model.test.mjs).

export const PANE_ID = 'turbo-view';
export const PANE_TITLE = 'turbo';
// How often a session nobody looks at (no surface attached) reads the view, and how often the mod looks for
// .planning/turbo/ again outside a turbo project.
export const BACKGROUND_MS = 15000;
export const DEFAULT_REFRESH_SECONDS = 3;
// S1's limits on what a question holds: the question text and each option label
const QUESTION_MAX = 300;
const LABEL_MAX = 80;
// An option's text on its button: a longer one is cut there with … and listed in full above the buttons, so two long
// options never read alike on their buttons alone
const BUTTON_MAX = 30;
// A question card's context and each option's description are wrapped and shown whole: lib/questions.mjs already holds each
// to its own limit (600 characters, 2000 for the steps the owner follows and for the rows a sign-off card signs). Cuts
// made here at 200 (v0.8.1), at the sign-off rows (#17) and at 400 (v0.13.2: what happens to the work a blocked slice
// keeps was past it) each hid what the owner had to know. In terminal cells, two for a wide character: a bound against a
// questions file nobody checked, no more
const CARD_TEXT_MAX = 4000;
const ACTIVE = new Set(['running', 'quiet']);
const STOPPED = new Set(['needs-owner', 'failed']);
// S2's CI states; none and superseded show no mark, cancelled (nothing was tested) shows as unknown
const CI_MARK = { green: 'CI ✓', red: 'CI ✗', pending: 'CI …', timeout: 'CI ?', cancelled: 'CI ?' };
// The look of each tone: theme keys, so the colours follow the person's theme
export const TONES = Object.freeze({ ok: { color: 'success' }, warn: { color: 'warning' }, bad: { color: 'error' }, dim: { dimColor: true }, plain: {} });

const ruPlural = (n, one, few, many) => {
  const a = n % 10;
  const b = n % 100;
  return a === 1 && b !== 11 ? one : a >= 2 && a <= 4 && (b < 12 || b > 14) ? few : many;
};
// Phase ids as words: `phase 34`, `phases 33, 34` (one and many name the word in the case the phrase needs).
const ids = (l) => [].concat(l ?? []).map(String);
const idList = (l, one, many) => (ids(l).length > 1 ? `${many} ${ids(l).join(', ')}` : `${one} ${ids(l)[0] ?? ''}`.trim());

// The /turbo-phase steps (lib/phase-progress.mjs STEPS, and ci) and the subagent types, in words; anything else is
// shown as written. lib/view.mjs keeps the same tables for turbo-run view and status --watch (test/view.test.mjs
// holds the two equal).
export const WORDS = {
  en: {
    step: { freshness: 'freshness check', discuss: 'discussion', prologue: 'planning prep', plan: 'planning', 'gates-off': 'execution prep', execute: 'running plans', restore: 'restoring settings', fanout: 'quality checks', fix: 'fixes', 'final-gate': 'final check', uat: 'acceptance', close: 'wrap-up', integrate: 'merge into main', ci: 'CI check' },
    // Stage 6 B4: a build phase's steps (lib/build.mjs BUILD_STEPS) and its slices' states (lib/build-queue.mjs SLICE_STATES)
    buildStep: { begin: 'starting the build', discuss: 'discussing the phase', research: 'researching', slice: 'cutting the work into slices', build: 'building slices', review: 'reviewing the code', verify: 'checking the phase goals', security: 'checking security', uat: 'checking it works', tests: 'running all tests', close: 'closing the phase' },
    // #01122: the same steps as nouns, for the phase's steps and what comes next (buildStep is what the build does now)
    buildNoun: { begin: 'start', discuss: 'discussion', research: 'research', slice: 'work plan', build: 'building slices', review: 'code review', verify: 'goal check', security: 'security check', uat: 'acceptance', tests: 'all tests', close: 'merge and close' },
    // v0.13.2: what a build failed in, before its reason, which is turbo's own and technical (whyOf)
    buildFailed: { begin: 'the build could not start', discuss: 'the discussion of the phase did not come out', research: 'the research did not come out', slice: 'no work plan came out', build: 'a part of the work could not be built', review: 'the code review did not come through', verify: 'the check against the goals did not pass', security: 'the security check did not pass', uat: 'the check of the finished work did not pass', tests: 'the tests did not pass', close: 'the merge and the close of the phase did not work' },
    buildStopped: 'stopped at the step',
    sliceState: { waiting: 'waits', dispatched: 'starting', running: 'building', merged: 'merged', owner: 'waits for you', failed: 'failed', blocked: 'blocked', 'done-before': 'done before' },
    agent: { 'gsd-executor': 'Executor', 'gsd-verifier': 'Verifier', 'gsd-code-reviewer': 'Reviewer', 'gsd-code-fixer': 'Fixer', 'gsd-planner': 'Planner', 'gsd-plan-checker': 'Plan checker', 'gsd-phase-researcher': 'Researcher', 'gsd-security-auditor': 'Security auditor', 'gsd-nyquist-auditor': 'Test auditor', 'gsd-integration-checker': 'Integration checker', 'gsd-debugger': 'Debugger', 'turbo-uat': 'Acceptance tester', 'general-purpose': 'Helper', Explore: 'Scout' },
  },
  ru: {
    step: { freshness: 'проверка актуальности', discuss: 'обсуждение', prologue: 'подготовка к планированию', plan: 'планирование', 'gates-off': 'подготовка к выполнению', execute: 'выполняются планы', restore: 'восстановление настроек', fanout: 'проверки качества', fix: 'исправления', 'final-gate': 'финальная проверка', uat: 'приёмка', close: 'завершение', integrate: 'слияние с основной веткой', ci: 'проверка CI' },
    buildStep: { begin: 'запускаю сборку', discuss: 'обсуждаю фазу', research: 'исследую', slice: 'режу работу на куски', build: 'собираю куски', review: 'ревью кода', verify: 'сверяю с целями фазы', security: 'проверяю безопасность', uat: 'проверяю, что работает', tests: 'гоняю все тесты', close: 'закрываю фазу' },
    buildNoun: { begin: 'начало', discuss: 'обсуждение', research: 'разведка', slice: 'план работ', build: 'сборка кусков', review: 'ревью кода', verify: 'сверка с целями', security: 'проверка защиты', uat: 'приёмка', tests: 'все тесты', close: 'слияние и закрытие' },
    buildFailed: { begin: 'сборка не смогла начаться', discuss: 'обсуждение фазы не получилось', research: 'разведка не получилась', slice: 'план работ не получился', build: 'часть работы не удалось собрать', review: 'ревью кода не прошло до конца', verify: 'сверка с целями не прошла', security: 'проверка защиты не прошла', uat: 'проверка готовой работы не прошла', tests: 'тесты не прошли', close: 'слить и закрыть фазу не получилось' },
    buildStopped: 'остановлена на шаге',
    sliceState: { waiting: 'ждёт', dispatched: 'запускается', running: 'собирается', merged: 'слит', owner: 'ждёт вас', failed: 'не получился', blocked: 'заблокирован', 'done-before': 'был готов' },
    // all masculine, so «… молчит» and «… закончил» agree with each
    agent: { 'gsd-executor': 'Исполнитель', 'gsd-verifier': 'Проверяющий', 'gsd-code-reviewer': 'Ревьюер', 'gsd-code-fixer': 'Исправляющий', 'gsd-planner': 'Планировщик', 'gsd-plan-checker': 'Контролёр плана', 'gsd-phase-researcher': 'Исследователь', 'gsd-security-auditor': 'Аудитор безопасности', 'gsd-nyquist-auditor': 'Аудитор тестов', 'gsd-integration-checker': 'Контролёр связей', 'gsd-debugger': 'Отладчик', 'turbo-uat': 'Приёмщик', 'general-purpose': 'Помощник', Explore: 'Разведчик' },
  },
};

// The words of the run (verdicts, steps, helpers, questions, commits, the supervisor): lib/view.mjs carries the same
// for turbo-run view and status --watch; test/view.test.mjs holds every one of them equal. The mod's own (controls,
// the band, toasts) follow in TEXT.
// v0.13.2: what a wait for the account waits for, and when it ends. blind: Claude Code named no reset turbo could read, so the
// time is only the next try's (lib/headless.mjs limitWait), or 'auth' | 'payment': no usage limit at all (accountStop).
// #68: or 'network': the API could not be reached, since when (networkStop); outage { n, of }: from the second one on with no progress
// between them, at: when the session goes on.
const LIMIT_WAIT = {
  en: (at, blind, since, outage) => (blind === 'network' && outage
    ? `waits for the network: the connection to the API broke off, outage ${outage.n} of ${outage.of} with no progress between them (goes on by itself about ${at}; at once`
    : blind === 'network'
    ? `waits for the network: the API cannot be reached${since ? ` since ${since}` : ''} (goes on by itself once it can, tried again about ${at} at the latest; back already`
    : blind === 'auth' || blind === 'payment'
    ? `${blind === 'auth' ? 'waits for your login: Claude Code is signed out, run /login' : 'waits for your account: its payment or credit has to be settled'} (it tries again about ${at}, then every hour; done already`
    : `waits for the account's usage limit to reset (${blind ? `turbo could not read when: it tries again about ${at}, then every hour` : `about ${at}`}; renewed sooner`),
  ru: (at, blind, since, outage) => (blind === 'network' && outage
    ? `ждёт сеть: связь с API оборвалась, обрыв ${outage.n} из ${outage.of} без продвижения между ними (продолжит сам около ${at}; чтобы сразу`
    : blind === 'network'
    ? `ждёт сеть: API недоступен${since ? ` с ${since}` : ''} (продолжит сам, как только связь появится, и не позже ${at} попробует снова; если она уже есть`
    : blind === 'auth' || blind === 'payment'
    ? `${blind === 'auth' ? 'ждёт входа: Claude Code вышел из аккаунта, выполните /login' : 'ждёт аккаунт: нужно уладить вопрос с оплатой или пополнить счёт'} (пробует снова около ${at}, дальше каждый час; если уже сделано`
    : `ждёт сброса лимита подписки (${blind ? `когда именно, turbo прочитать не смог: пробует снова около ${at}, дальше каждый час` : `около ${at}`}; если его обновили раньше`),
};
const VIEW_WORDS = {
  en: {
    ...WORDS.en,
    allDone: 'all steps done',
    phase: (p) => `Phase ${p}`,
    phaseOnly: (p) => `phase ${p}`,
    plan: (p, task) => `plan ${p}${task ? `, task ${task}` : ''}`,
    plans: (done, total) => `${done} of ${total} plans done`,
    run: 'Run',
    took: (d) => `took ${d}`,
    // a stopped phase names its step as a noun: `step: plan execution`
    stepAt: { execute: 'plan execution' },
    atStep: (s) => `step: ${s}`,
    stoppedAt: (s) => (s ? `stopped at step: ${s}` : 'stopped'),
    verdict: {
      fine: 'all fine', answer: (n) => `needs your answer (${n})`, ciRed: (asked) => (asked ? 'CI red — needs your answer' : 'CI red — needs your decision'), ciFixing: (n, m) => `CI red — the phase fixes it itself (attempt ${n} of ${m}), nothing needed from you`,
      ciLast: "CI red — the phase's last attempt; if it fails, it will ask you", fullMode: 'waits for you: its final checks need full mode',
      needsOwner: (asked) => (asked ? 'stopped — waits for your answer' : 'stopped — waits for your decision'), failed: 'stopped by a failure',
      // a lane waits for the owner while another lane runs: the run has not stopped
      ownerOthersRun: (asked, phases) => ((p) => `going on — ${p.length > 1 ? `phases ${p.join(', ')} wait` : `phase ${p[0] ?? ''} waits`} for your ${asked ? 'answer' : 'decision'}`)([].concat(phases ?? [])),
      // a silent lane says what turbo did about it (lane.wake): it wakes the session, woke, restarted or could not wake it
  // before, or gave up
      quiet: (d) => `silent${d ? ` for ${d}` : ''} — turbo is waking the session`, quietAgain: (d, how) => `silent${d ? ` for ${d}` : ''} — ${how === 'restarted' ? 'restarted the session' : how === 'tried' ? 'could not wake the session' : 'woke the session'}, waking it again`,
      // #55: a command at a permission prompt (lane.prompt): turbo wakes the session itself, or can do no more
      permission: 'a command waits for a permission nobody can see — turbo wakes the session itself', permissionStands: 'a command waits for a permission nobody can see — the session stands still',
      quietTold: (d) => `silent${d ? ` for ${d}` : ''} — waking the session did not help: needs you`, quietHelper: (who, d, more) => `running, but ⚠️ ${who} silent${d ? ` for ${d}` : ''}${more ? ` (and ${more} more)` : ''}`,
      paused: 'paused: needs a fresh context', done: 'done', halted: 'supervisor stopped', failing: (at) => `supervisor failing${at ? ` since ${at}` : ''}`,
      attended: (p) => `phase ${p} is running in your session`, supStopped: 'supervisor not running', finished: 'all phases done', never: 'supervisor never started',
      // Stage 4: a lane the supervisor stopped alone; a lane whose turn ended and that is merged into main
      laneHalted: 'a lane stopped — the other lanes go on', merging: 'done — being merged into the main branch', closeOwed: 'merged into the main branch — the phase still has to be closed',
      // supervisor.json exists but holds no state (lib/sup-state.mjs): never «never started»
      damaged: 'supervisor state damaged (likely a machine crash) — run turbo-run start, it rebuilds the lanes',
    },
    reason: 'Reason',
    life: (d) => `last activity ${d} ago`,
    doing: { edit: (x) => `editing ${x}`, write: (x) => `writing ${x}`, read: (x) => `reading ${x}`, search: 'searching the code', files: 'looking for files', tests: 'running tests', commit: 'committing', command: (x) => `running a command: ${x}`, helper: 'started a helper', skill: 'using a skill', web: 'searching the web', todo: 'updating its to-do list', message: 'messaging a helper', browser: 'using the browser', working: 'working', asks: 'waits for your answer in the session' },
    state: { completed: 'done', stopped: 'stopped', failed: 'failed' },
    idle: (d) => `silent${d ? ` for ${d}` : ''}`,
    quietAgent: (who, d) => `⚠️ ${who} silent${d ? ` for ${d}` : ''}`,
    // a command in flight within its timeout: busy, never silent (lib/liveness.mjs)
    busy: (d) => `a long command is running${d ? ` · ${d}` : ''}`,
    // Stage 6 B4: a build phase's slices (buildRows); v0.6.1: one build line with the step and the fix round
    buildHead: (step) => `Build: ${step}`,
    // v0.8.1: a build that no longer runs is never worded as going on (the lane record, or its runner's dead record)
    buildOver: { done: () => 'Build finished: the phase is closed', ready: () => 'Build finished: the phase is built and waits for its merge and close', merged: () => 'Build finished: the phase is merged into the main branch and waits for its close', failed: (step) => `Build stopped by a failure at: ${step}`, dead: (step) => `Build is not running: it stopped at: ${step}` },
    slicesHead: (m, n) => `slices ${m} of ${n} merged`,
    slicesBuilding: (k) => `${k} building`,
    // #34 (v0.11.9): slices whose builder finished and whose merge waits, counted apart from the ones still building;
    // such a slice's row, and why its merge waits when the phase tests are red
    slicesBuilt: (k) => `${k} built, waiting to merge`,
    sliceBuilt: 'built, waits for its merge',
    sliceBuiltRed: 'the phase tests are red',
    slicesWaiting: (k) => `${k} waiting`,
    // #62: seats are free and slices are ready, and no builder starts: a merge is being tested
    slicesUntested: (ids) => `no new one starts until the tests after ${ids} are done`,
    slicesYours: (k) => `${k} ${k === 1 ? 'waits' : 'wait'} for you`,
    slicesRed: 'tests red, fixing',
    slicesRedNow: { alone: 'tests red, running them again alone', full: 'tests red but green alone, running all tests once more', waits: 'tests red, the fix waits for the slices being built' },
    // #74 (v0.13.13): the phase base is asked whether the red tests were red before the phase (lib/build.mjs askBase)
    slicesBase: (b) => `tests red, checking whether they were red before the phase (${b.whole ? 'all tests run on the code from before it' : `${b.done} of ${b.of} test files checked`})`,
    // v0.8.1: a red put off (tests a later part of the work updates): said, so a build that goes on with red tests is no surprise
    slicesRedOff: (n, loose = 0) => [n - loose ? `${n - loose} test${n - loose === 1 ? '' : 's'} red on purpose until a later part updates ${n - loose === 1 ? 'it' : 'them'}` : '', loose ? `${loose} red test${loose === 1 ? '' : 's'} put off until the later parts are built` : ''].filter(Boolean).join(', '),
    // #35: and the owner's command for a limit renewed before that time
    slicesLimit: (at, blind, since, outage) => `${LIMIT_WAIT.en(at, blind, since, outage)}: turbo-run limit-reset)`,
    // #55: with the command that asks, when the transcripts show it
    permission: (what, d) => `a command ${d ? `has waited ${d}` : 'waits'} for a permission nobody can see${what ? `: ${what}` : ''}`,
    // prep.slice_ahead: the plans of the next phase written while this one is checked (view.ahead)
    planAhead: (p, asked) => `Phase ${p}: its work plan is already being made${asked ? ' — it waits for your answer' : ''}`,
    gapRound: (k) => `gap round ${k}`,
    fixRound: (k) => `fix round ${k}`,
    // #01122: a build step's session (buildRows' Now row): its age, never read as the time of the action beside it
    sessionRuns: (d) => `session running ${d}`,
    // #69: what the one before it with the same job was ended for (lib/build.mjs endedPid)
    sessionAfter: { limit: 'started anew: the session before it reached its time limit', silence: 'started anew: the session before it had gone silent', stop: 'started anew: the session before it was ended with the build' },
    // (v0.13.10: in the row of a slice, which names no session)
    sliceAfter: (w) => `session ${w}`,
    // #01122 look: one build lane's parts row (buildBlock): its label and the count beside the bar
    partsHead: 'Slices',
    partsCount: (m, n) => `${m} of ${n}`,
    helpersDone: (n, more) => `${n} ${more ? 'more ' : ''}${n === 1 ? 'helper' : 'helpers'} finished`,
    askHead: (n) => `Needs your answer (${n}):`,
    // v0.4.0: sleep mode and the answers turbo took itself (lib/auto-answer.mjs)
    awayOn: 'Away mode — turbo takes the safe questions itself; when you are back: turbo-run back',
    autoHead: (n) => `Accepted automatically while you were away (${n}):`,
    undo: 'undo',
    holds: 'The phase waits for this answer',
    ahead: (running) => (running ? 'you can answer ahead — the phase is not waiting' : 'you can answer ahead'),
    recommended: 'recommended',
    changes: 'Latest changes in this folder (not in the lanes):',
    ago: (d) => `${d} ago`,
    justNow: 'just now',
    days: (n) => `${n}d`,
    // attended: attend stopped the supervisor (checkout mode); attend N --done starts it again
    sup: { running: 'Supervisor running', stopped: 'Supervisor not running', finished: 'Supervisor finished', halted: 'Supervisor stopped', never: 'Supervisor never started', attended: (p) => `Supervisor paused: phase ${p} is running in your session`, damaged: 'Supervisor state damaged' },
    phases: (from, to) => `phases ${from}–${to}`,
    duration: (h, m, s) => (h ? `${h}h ${m}m` : m ? `${m}m` : `${s}s`),
    // v0.3.3: what the phase does now, its steps, what comes next, when the owner is needed, the commits by kind
    nowHead: 'Now',
    now: {
      ciFix: (n, m) => `fixing the red CI — attempt ${n} of ${m}`, ciLast: 'fixing the red CI — the last attempt', ciWait: 'waiting for CI',
      executors: (n) => (n > 1 ? `writing code for ${n} plans at once` : 'writing code for a plan'), helpers: (n) => `${n} ${n === 1 ? 'helper' : 'helpers'} at work`,
      agent: { 'gsd-code-fixer': 'fixing what the review found', 'gsd-debugger': 'looking for the cause of a failure', 'gsd-code-reviewer': 'reviewing the code', 'gsd-security-auditor': 'checking security', 'gsd-nyquist-auditor': 'checking the tests cover the work', 'gsd-integration-checker': 'checking the parts fit together', 'gsd-verifier': 'checking the phase reached its goal', 'turbo-uat': 'acceptance: checking the items itself', 'gsd-planner': 'writing the plans', 'gsd-plan-checker': 'checking the plans', 'gsd-phase-researcher': 'researching how to build the phase' },
      step: { freshness: 'checking the plans are still current', discuss: 'thinking the phase through', prologue: 'preparing the planning', plan: 'planning', 'gates-off': 'preparing to run the plans', execute: 'running the plans', restore: 'restoring settings', fanout: 'starting the quality checks', fix: 'fixing what the checks found', 'final-gate': 'running the final tests', uat: 'acceptance', close: 'wrapping up the phase', integrate: 'merging the phase into the main branch' },
      gapPlan: 'writing plans to close the gaps the checks found',
    },
    // a lane past its planning whose planner works again: it plans the closing of the gaps a check found
    gapPlan: 'planning gap fixes',
    // a phase the owner attends (turbo-run attend N): it runs in their own session, not in its lane
    inSession: 'is running in your session',
    // an attended phase's questions, left out of the view: where they are and how to go on (a sitting paused or cut off)
    sittingAsks: (n, p) => `${n} ${n === 1 ? 'question' : 'questions'} of the phase in your session · go on: /turbo-autonomous attend ${p} · give the phase back: turbo-run attend ${p} --done`,
    stepsHead: 'Phase steps:',
    // the same list while another lane prepares or marks up: another phase is on the screen too
    stepsOf: (p) => `Steps of phase ${p}:`,
    stepNow: (s) => `${s} — now`,
    stepStopped: (s) => `${s} — stopped here`,
    stepBeside: (s) => `${s} — now, beside the review`,
    stepReady: (s) => `${s} — its report is ready`,
    nextHead: 'What comes next:',
    nextPhase: 'next phase',
    runEnd: 'end of the run',
    need: {
      none: 'Nothing needed from you now', held: 'Needed from you: answer the question above — the phase waits for it', ahead: (n) => `You can answer ${n === 1 ? 'the question' : `the ${n} questions`} above ahead`,
      decide: 'Needed from you: the phase waits for your decision — the reason is above', failed: 'Needed from you: the phase stopped by a failure and will not go on by itself', fullMode: 'Needed from you: its final checks need full mode',
      ciLast: 'If the last CI attempt fails, the phase will ask you',
      halted: 'Needed from you: a stopped lane waits for you to resume it',
      // v0.13.2: the supervisor itself (stands)
      down: 'Needed from you: the run stands still and does not go on by itself — start it again: /turbo-autonomous', failing: 'Needed from you: the supervisor cannot go on — see why: /turbo-autonomous status',
      permission: (id) => `Needed from you: a command waits for your permission — to answer: claude attach ${id}`,
      stalled: (id) => `Needed from you: the phase stays silent after turbo woke it — to look inside: claude attach ${id}`,
      // an attended phase: its session asks the owner now, or its questions wait there
      inSession: (asking, n) => (asking ? 'Your session waits for your answer' : `The phase's questions (${n}) wait for you in your session`),
    },
    kind: {
      feat: (n) => `${n} new ${n === 1 ? 'feature' : 'features'}`, fix: (n) => `${n} ${n === 1 ? 'fix' : 'fixes'}`, refactor: (n) => `${n} ${n === 1 ? 'code rework' : 'code reworks'}`,
      test: (n) => `${n} test ${n === 1 ? 'change' : 'changes'}`, docs: (n) => `${n} docs ${n === 1 ? 'change' : 'changes'}`, other: (n) => `${n} other ${n === 1 ? 'change' : 'changes'}`,
    },
    lastAgo: (ago) => `latest ${ago}`,
    // Stage 4: several lanes (spec §8): a lane's slot, what a prep or annotate lane does, the summary line, why the next
    // phase waits (supervisor.json next: its why, the phases it waits for, a shared resource by name)
    lane: (k) => `lane ${k}`,
    // reconcile R12: the annotate job's questions (pseudo-phase annotate)
    markup: 'lane markup',
    stoppedLane: 'stopped — the other lanes go on',
    laneHead: (k) => `Lane ${k}`,
    lanesCount: (n) => `${n} ${n === 1 ? 'lane' : 'lanes'}`,
    questionsCount: (n) => `${n} ${n === 1 ? 'question' : 'questions'}`,
    job: { prep: (s) => `getting ready ahead: ${s}`, annotate: 'working out which phases can run together' },
    gate: { 'prod-deploy': 'the deploy', 'owner-live': 'your live check', 'owner-signature': 'your signature', 'packaged-build': 'the packaged build' },
    waits: {
      deps: (p, l) => `next: phase ${p} waits for ${idList(l, 'phase', 'phases')}`,
      areas: (p, l) => `next: phase ${p} waits for ${idList(l, 'phase', 'phases')} — they change the same files`,
      gates: (p, l, g) => (ids(l).length ? `next: phase ${p} waits for ${idList(l, 'phase', 'phases')} — both need ${g}` : `next: phase ${p} waits its turn for ${g}`),
      slots: (p) => `next: phase ${p} waits for a free lane`,
      annotation: (p) => `next: phase ${p} waits until turbo knows which phases can run together`,
      merge: (p, l) => `next: phase ${p} waits for ${idList(l, 'phase', 'phases')} to be merged`,
    },
  },
  ru: {
    ...WORDS.ru,
    allDone: 'все шаги пройдены',
    phase: (p) => `Фаза ${p}`,
    phaseOnly: (p) => `фаза ${p}`,
    plan: (p, task) => `план ${p}${task ? `, задача ${task}` : ''}`,
    plans: (done, total) => `${done} из ${total} планов готово`,
    run: 'Прогон',
    took: (d) => `заняла ${d}`,
    stepAt: { execute: 'выполнение планов' },
    atStep: (s) => `шаг: ${s}`,
    stoppedAt: (s) => (s ? `остановлена на шаге: ${s}` : 'остановлена'),
    verdict: {
      fine: 'всё в порядке', answer: (n) => `нужен ваш ответ (${n})`, ciRed: (asked) => (asked ? 'CI красный — нужен ваш ответ' : 'CI красный — нужно ваше решение'), ciFixing: (n, m) => `CI красный — фаза чинит сама (попытка ${n} из ${m}), от вас ничего не нужно`,
      ciLast: 'CI красный — последняя попытка фазы; если не выйдет, она спросит вас', fullMode: 'ждёт вас: для финальных проверок нужен полный режим',
      needsOwner: (asked) => (asked ? 'остановилась — ждёт вашего ответа' : 'остановилась — ждёт вашего решения'), failed: 'остановилась из-за сбоя',
      ownerOthersRun: (asked, phases) => ((p) => `идёт — ${p.length > 1 ? `фазы ${p.join(', ')} ждут` : `фаза ${p[0] ?? ''} ждёт`} вашего ${asked ? 'ответа' : 'решения'}`)([].concat(phases ?? [])),
      quiet: (d) => `тишина${d ? ` ${d}` : ''} — turbo будит сессию`, quietAgain: (d, how) => `тишина${d ? ` ${d}` : ''} — ${how === 'restarted' ? 'перезапустил сессию' : how === 'tried' ? 'не смог разбудить сессию' : 'разбудил сессию'}, будит ещё раз`,
      permission: 'команда ждёт разрешения, которого никто не видит — turbo сам разбудит сессию', permissionStands: 'команда ждёт разрешения, которого никто не видит — сессия стоит',
      quietTold: (d) => `тишина${d ? ` ${d}` : ''} — разбудить сессию не вышло: нужны вы`, quietHelper: (who, d, more) => `идёт, но ⚠️ ${who} молчит${d ? ` ${d}` : ''}${more ? ` (и ещё ${more})` : ''}`,
      paused: 'на паузе: нужен новый контекст', done: 'готова', halted: 'супервизор остановился', failing: (at) => `супервизор сбоит${at ? ` с ${at}` : ''}`,
      attended: (p) => `фаза ${p} идёт у вас в этой сессии`, supStopped: 'супервизор не работает', finished: 'все фазы готовы', never: 'супервизор не запускался',
      laneHalted: 'полоса остановилась — остальные идут дальше', merging: 'готова — вливается в основную ветку', closeOwed: 'влита в основную ветку — осталось закрыть фазу',
      damaged: 'состояние супервизора повреждено (вероятно, сбой машины) — запустите turbo-run start, он восстановит полосы',
    },
    reason: 'Причина',
    life: (d) => `последнее действие ${d} назад`,
    doing: { edit: (x) => `правит ${x}`, write: (x) => `создаёт ${x}`, read: (x) => `читает ${x}`, search: 'ищет в коде', files: 'ищет файлы', tests: 'запустил тесты', commit: 'делает коммит', command: (x) => `выполняет команду: ${x}`, helper: 'запустил помощника', skill: 'запустил навык', web: 'ищет в интернете', todo: 'обновляет список дел', message: 'пишет помощнику', browser: 'работает в браузере', working: 'работает', asks: 'ждёт вашего ответа в сессии' },
    state: { completed: 'готов', stopped: 'остановлен', failed: 'сбой' },
    idle: (d) => `тишина${d ? ` ${d}` : ''}`,
    quietAgent: (who, d) => `⚠️ ${who} молчит${d ? ` ${d}` : ''}`,
    busy: (d) => `идёт долгая команда${d ? ` · ${d}` : ''}`,
    buildHead: (step) => `Сборка: ${step}`,
    buildOver: { done: () => 'Сборка закончена: фаза закрыта', ready: () => 'Сборка закончена: фаза собрана, ждёт слияния и закрытия', merged: () => 'Сборка закончена: фаза влита в основную ветку, ждёт закрытия', failed: (step) => `Сборка остановлена сбоем на шаге: ${step}`, dead: (step) => `Сборка не идёт: остановилась на шаге: ${step}` },
    slicesHead: (m, n) => `куски: слито ${m} из ${n}`,
    slicesBuilding: (k) => `собираются ${k}`,
    slicesBuilt: (k) => `собраны, ждут слияния ${k}`,
    sliceBuilt: 'собран, ждёт слияния',
    sliceBuiltRed: 'тесты фазы красные',
    slicesWaiting: (k) => `в очереди ${k}`,
    slicesUntested: (ids) => `новые не запускаются, пока не закончатся тесты после ${ids}`,
    slicesYours: (k) => `ждут вас ${k}`,
    slicesRed: 'тесты красные, чиню',
    slicesRedNow: { alone: 'тесты красные, прогоняю их ещё раз отдельно', full: 'тесты красные, а отдельно зелёные, прогоняю все тесты ещё раз', waits: 'тесты красные, починка ждёт, пока соберутся начатые куски' },
    slicesBase: (b) => `тесты красные, проверяю, были ли они красными до фазы (${b.whole ? 'идут все тесты на коде до неё' : `проверено файлов с тестами: ${b.done} из ${b.of}`})`,
    slicesRedOff: (n, loose = 0) => [n - loose ? `красных по плану тестов: ${n - loose} (их обновит одна из следующих частей)` : '', loose ? `красных тестов отложено: ${loose} (до сборки следующих частей)` : ''].filter(Boolean).join(', '),
    slicesLimit: (at, blind, since, outage) => `${LIMIT_WAIT.ru(at, blind, since, outage)}: turbo-run limit-reset)`,
    permission: (what, d) => `команда ждёт разрешения, которого никто не видит${d ? `, уже ${d}` : ''}${what ? `: ${what}` : ''}`,
    planAhead: (p, asked) => `Фаза ${p}: план работ уже составляется заранее${asked ? ' — ждёт вашего ответа' : ''}`,
    gapRound: (k) => `круг доработки ${k}`,
    fixRound: (k) => `круг исправлений ${k}`,
    sessionRuns: (d) => `сессия идёт ${d}`,
    sessionAfter: { limit: 'начата заново: прошлая сессия упёрлась в свой лимит времени', silence: 'начата заново: прошлая сессия замолчала', stop: 'начата заново: прошлую остановили вместе со сборкой' },
    sliceAfter: (w) => `сессия ${w}`,
    partsHead: 'Части',
    partsCount: (m, n) => `${m} из ${n}`,
    helpersDone: (n, more) => `${more ? 'ещё ' : ''}${n} ${ruPlural(n, 'помощник закончил', 'помощника закончили', 'помощников закончили')}`,
    askHead: (n) => `Нужен ваш ответ (${n}):`,
    awayOn: 'Режим «ушёл» — безопасные вопросы turbo решает сам; когда вернётесь: turbo-run back',
    autoHead: (n) => `Принято автоматически, пока вас не было (${n}):`,
    undo: 'отменить',
    holds: 'Фаза ждёт этот ответ',
    ahead: (running) => (running ? 'можно ответить заранее — фаза не стоит' : 'можно ответить заранее'),
    recommended: 'рекомендуется',
    changes: 'Последние изменения в этой папке (не в полосах):',
    ago: (d) => `${d} назад`,
    justNow: 'только что',
    days: (n) => `${n} дн`,
    sup: { running: 'Супервизор работает', stopped: 'Супервизор не работает', finished: 'Супервизор закончил', halted: 'Супервизор остановился', never: 'Супервизор не запускался', attended: (p) => `Супервизор на паузе: фаза ${p} идёт у вас в сессии`, damaged: 'Состояние супервизора повреждено' },
    phases: (from, to) => `фазы ${from}–${to}`,
    duration: (h, m, s) => (h ? `${h} ч ${m} мин` : m ? `${m} мин` : `${s} с`),
    nowHead: 'Сейчас',
    now: {
      ciFix: (n, m) => `чинит красный CI — попытка ${n} из ${m}`, ciLast: 'чинит красный CI — последняя попытка', ciWait: 'ждёт результат CI',
      executors: (n) => (n > 1 ? `пишет код по ${n} планам сразу` : 'пишет код по плану'), helpers: (n) => `работают помощники: ${n}`,
      agent: { 'gsd-code-fixer': 'исправляет найденное ревью', 'gsd-debugger': 'ищет причину сбоя', 'gsd-code-reviewer': 'идёт ревью кода', 'gsd-security-auditor': 'проверяет безопасность', 'gsd-nyquist-auditor': 'проверяет, хватает ли тестов', 'gsd-integration-checker': 'проверяет, как части работают вместе', 'gsd-verifier': 'проверяет, достигнута ли цель фазы', 'turbo-uat': 'приёмка: проверяет пункты сама', 'gsd-planner': 'пишет планы', 'gsd-plan-checker': 'проверяет планы', 'gsd-phase-researcher': 'изучает, как сделать фазу' },
      step: { freshness: 'проверяет, не устарели ли планы', discuss: 'обдумывает фазу', prologue: 'готовит планирование', plan: 'планирует', 'gates-off': 'готовится выполнять планы', execute: 'выполняет планы', restore: 'возвращает настройки', fanout: 'запускает проверки качества', fix: 'исправляет найденное проверками', 'final-gate': 'гоняет финальные тесты', uat: 'приёмка', close: 'завершает фазу', integrate: 'вливает фазу в основную ветку' },
      gapPlan: 'пишет планы доработок по итогам проверки',
    },
    gapPlan: 'планирование доработок',
    inSession: 'идёт у вас в этой сессии',
    sittingAsks: (n, p) => `${n} ${ruPlural(n, 'вопрос', 'вопроса', 'вопросов')} фазы — в вашей сессии · продолжить: /turbo-autonomous attend ${p} · вернуть фазу: turbo-run attend ${p} --done`,
    stepsHead: 'Шаги фазы:',
    stepsOf: (p) => `Шаги фазы ${p}:`,
    stepNow: (s) => `${s} — сейчас`,
    stepStopped: (s) => `${s} — остановилась здесь`,
    stepBeside: (s) => `${s} — сейчас, вместе с ревью`,
    stepReady: (s) => `${s} — отчёт готов`,
    nextHead: 'Что дальше:',
    nextPhase: 'следующая фаза',
    runEnd: 'конец прогона',
    need: {
      none: 'От вас сейчас ничего не нужно', held: 'Нужны вы: ответить на вопрос выше — фаза ждёт его', ahead: (n) => (n === 1 ? 'На вопрос выше можно ответить заранее' : `На вопросы выше (${n}) можно ответить заранее`),
      decide: 'Нужны вы: фаза ждёт вашего решения — причина выше', failed: 'Нужны вы: фаза остановилась из-за сбоя и сама не продолжит', fullMode: 'Нужны вы: финальным проверкам нужен полный режим',
      ciLast: 'Если последняя попытка починить CI не выйдет, фаза спросит вас',
      halted: 'Нужны вы: остановленная полоса ждёт, что вы её возобновите',
      down: 'Нужны вы: работа стоит и сама не продолжится — запустите её снова: /turbo-autonomous', failing: 'Нужны вы: супервизор не может продолжить — посмотрите почему: /turbo-autonomous status',
      permission: (id) => `Нужны вы: команда ждёт вашего разрешения — ответить: claude attach ${id}`,
      stalled: (id) => `Нужны вы: фаза молчит и после пробуждений — посмотреть: claude attach ${id}`,
      inSession: (asking, n) => (asking ? 'Ваша сессия ждёт вашего ответа' : `Вопросы фазы (${n}) ждут вас в вашей сессии`),
    },
    kind: {
      feat: (n) => `${n} ${ruPlural(n, 'новая возможность', 'новые возможности', 'новых возможностей')}`, fix: (n) => `${n} ${ruPlural(n, 'исправление', 'исправления', 'исправлений')}`, refactor: (n) => `${n} ${ruPlural(n, 'переделка кода', 'переделки кода', 'переделок кода')}`,
      test: (n) => `${n} ${ruPlural(n, 'правка тестов', 'правки тестов', 'правок тестов')}`, docs: (n) => `${n} ${ruPlural(n, 'правка документов', 'правки документов', 'правок документов')}`, other: (n) => `${n} ${ruPlural(n, 'служебное изменение', 'служебных изменения', 'служебных изменений')}`,
    },
    lastAgo: (ago) => `последнее ${ago}`,
    lane: (k) => `полоса ${k}`,
    markup: 'разметка полос',
    stoppedLane: 'остановилась — остальные полосы идут дальше',
    laneHead: (k) => `Полоса ${k}`,
    lanesCount: (n) => `${n} ${ruPlural(n, 'полоса', 'полосы', 'полос')}`,
    questionsCount: (n) => `${n} ${ruPlural(n, 'вопрос', 'вопроса', 'вопросов')}`,
    job: { prep: (s) => `готовится заранее: ${s}`, annotate: 'разбирает, какие фазы могут идти вместе' },
    // the case after «используют» and «очереди на»
    gate: { 'prod-deploy': 'деплой', 'owner-live': 'вашу живую проверку', 'owner-signature': 'вашу подпись', 'packaged-build': 'сборку пакета' },
    waits: {
      deps: (p, l) => `следующая: фаза ${p} ждёт ${idList(l, 'фазу', 'фазы')}`,
      areas: (p, l) => `следующая: фаза ${p} ждёт ${idList(l, 'фазу', 'фазы')} — они меняют одни и те же файлы`,
      gates: (p, l, g) => (ids(l).length ? `следующая: фаза ${p} ждёт ${idList(l, 'фазу', 'фазы')} — обе используют ${g}` : `следующая: фаза ${p} ждёт своей очереди на ${g}`),
      slots: (p) => `следующая: фаза ${p} ждёт свободную полосу`,
      annotation: (p) => `следующая: фаза ${p} ждёт, пока turbo разберёт, какие фазы могут идти вместе`,
      merge: (p, l) => `следующая: фаза ${p} ждёт слияния ${idList(l, 'фазы', 'фаз')}`,
    },
  },
};

export const TEXT = {
  en: {
    ...VIEW_WORDS.en,
    other: 'Your own answer…',
    answer: 'Your answer',
    answerHint: 'type and press Enter',
    send: 'send',
    loading: 'reading the run…',
    failed: 'Could not read the run',
    bandPhase: (p, step) => `phase ${p}: ${step}`,
    stoppedShort: 'stopped',
    waiting: (n) => `❓ ${n} ${n === 1 ? 'question waits' : 'questions wait'} for you`,
    pushFailed: 'push ✗',
    newQuestion: (p, q) => `New question (phase ${p}): “${q}”`,
    newQuestions: (n) => `${n} new questions`,
    newMarkupQuestion: (q) => `New question (lane markup): “${q}”`,
    phaseDone: (p) => `Phase ${p} done`,
    ciRed: (p, fix, asked) => `CI red: phase ${p} — ${fix ? (fix.last ? 'last attempt; if it fails, it will ask you' : `fixing it itself (attempt ${fix.n} of ${fix.m})`) : asked ? 'needs your answer' : 'needs your decision'}`,
    laneNeedsOwner: (p, why) => `Phase ${p} stopped — needs your answer${why ? `: ${why}` : ''}`,
    laneFailed: (p, why) => `Phase ${p} stopped by a failure${why ? `: ${why}` : ''}`,
    halted: 'The supervisor stopped',
    answered: (what, at, note) => `Answer recorded: “${what}”${at ? ` · ${at}` : ''}${note ? ` · not committed to git: ${note}` : ''}`,
    parkedToast: (phase) => `Phase ${phase} parked: the phases waiting for it may start; its question stays open`,
    already: (what, how, at) => `Already answered${how || at ? ` (${[how, at].filter(Boolean).join(', ')})` : ''}${what ? `: “${what}”` : ''}`,
    channel: { session: 'in a session', pane: 'in the pane', telegram: 'in Telegram', agent: 'by your assistant, not by you', 'standing-rule': 'by a standing rule', auto: 'by turbo itself' },
    changed: 'The question changed — the pane now shows the new one; answer again',
    refused: (why) => `Not recorded: ${why}`,
    refusal: { secret: 'the answer looks like it holds a secret — say it without', tooLong: (n) => `the answer is longer than ${n} characters`, empty: 'the answer is empty', gone: 'the question is closed', noOption: 'no such option', optionsOnly: 'this question takes one of its options only', sitting: (p) => `this is a live sitting, never answered done: run /turbo-autonomous attend ${p} in a new Claude Code window`, lane: "a phase's own session cannot answer" },
    usage: 'Answer not sent: turbo-run did not take the call (exit 2)',
    exited: (code) => `Answer not sent: turbo-run exited with ${code}`,
    notSent: (why) => `Answer not sent: ${why}`,
    paneNotOpened: (why) => `turbo-view: pane not opened: ${why}`,
    paneHint: 'open the pane: /turbo-view',
  },
  ru: {
    ...VIEW_WORDS.ru,
    other: 'Свой ответ…',
    answer: 'Ваш ответ',
    answerHint: 'напишите и нажмите Enter',
    send: 'отправить',
    loading: 'читаю прогон…',
    failed: 'Не удалось прочитать прогон',
    bandPhase: (p, step) => `фаза ${p}: ${step}`,
    stoppedShort: 'остановлена',
    waiting: (n) => `❓ ${n} ${ruPlural(n, 'вопрос ждёт', 'вопроса ждут', 'вопросов ждут')} вас`,
    pushFailed: 'отправка ✗',
    newQuestion: (p, q) => `Новый вопрос (фаза ${p}): «${q}»`,
    newQuestions: (n) => `Новых вопросов: ${n}`,
    newMarkupQuestion: (q) => `Новый вопрос (разметка полос): «${q}»`,
    phaseDone: (p) => `Фаза ${p} готова`,
    ciRed: (p, fix, asked) => `CI красный: фаза ${p} — ${fix ? (fix.last ? 'последняя попытка; если не выйдет, спросит вас' : `чинит сама (попытка ${fix.n} из ${fix.m})`) : asked ? 'нужен ваш ответ' : 'нужно ваше решение'}`,
    laneNeedsOwner: (p, why) => `Фаза ${p} остановилась — нужен ваш ответ${why ? `: ${why}` : ''}`,
    laneFailed: (p, why) => `Фаза ${p} остановилась из-за сбоя${why ? `: ${why}` : ''}`,
    halted: 'Супервизор остановился',
    answered: (what, at, note) => `Ответ принят: «${what}»${at ? ` · ${at}` : ''}${note ? ` · не сохранён в git: ${note}` : ''}`,
    parkedToast: (phase) => `Фаза ${phase} отложена: фазы, которые её ждут, могут начинать; её вопрос остаётся открытым`,
    already: (what, how, at) => `Уже отвечено${how || at ? ` (${[how, at].filter(Boolean).join(', ')})` : ''}${what ? `: «${what}»` : ''}`,
    channel: { session: 'в сессии', pane: 'в панели', telegram: 'в Telegram', agent: 'вашим помощником, не вами', 'standing-rule': 'по постоянному правилу', auto: 'самим turbo' },
    changed: 'Вопрос изменился — панель показала новый, ответьте ещё раз',
    refused: (why) => `Не принято: ${why}`,
    refusal: { secret: 'похоже, в ответе секрет — напишите без него', tooLong: (n) => `ответ длиннее ${n} символов`, empty: 'пустой ответ', gone: 'вопрос уже закрыт', noOption: 'такого варианта нет', optionsOnly: 'этот вопрос принимает только варианты из списка', sitting: (p) => `это живой сеанс, «сделано» здесь не ответ: запустите /turbo-autonomous attend ${p} в новом окне Claude Code`, lane: 'из сессии самой фазы отвечать нельзя' },
    usage: 'Ответ не отправлен: turbo-run не принял команду (код 2)',
    exited: (code) => `Ответ не отправлен: turbo-run завершился с кодом ${code}`,
    notSent: (why) => `Ответ не отправлен: ${why}`,
    paneNotOpened: (why) => `turbo-view: панель не открылась: ${why}`,
    paneHint: 'откройте панель: /turbo-view',
  },
};

// v0.13.0: the words where Claude leads the project (ui.lead: the config key lead), laid over the ones above: no command to
// type, no window to open. LEAD_WORDS is lib/view.mjs's; LEAD_OWN the mod's own.
const LEAD_WORDS = {
  en: {
    verdict: { damaged: "supervisor state damaged (likely a machine crash) — Claude rebuilds it in the project's chat", fullMode: "waits: its final checks need full mode — Claude deals with it in the project's chat" },
    slicesLimit: (at, blind, since, outage) => `${LIMIT_WAIT.en(at, blind, since, outage)}: tell Claude in the project's chat)`,
    awayOn: "Away mode — turbo takes the safe questions itself; when you are back, write in the project's chat",
    undoHow: "say so in the project's chat with Claude",
    sittingAsks: (n) => `${n} ${n === 1 ? 'question' : 'questions'} of the phase in its sitting · it goes on in the project's chat with Claude`,
    need: {
      failed: "The phase stopped by a failure — Claude deals with it in the project's chat", fullMode: "The final checks need full mode — Claude deals with it in the project's chat",
      down: "The run stands still — Claude starts it again; if it has said nothing about it yet, write «go on» in the project's chat", failing: "The supervisor cannot go on — Claude deals with it in the project's chat",
      permission: () => "A command waits for a permission — Claude deals with it in the project's chat",
      halted: "A lane stopped — Claude starts it again from the project's chat", stalled: () => "The phase stays silent after turbo woke it — Claude looks into it in the project's chat",
    },
  },
  ru: {
    verdict: { damaged: 'состояние супервизора повреждено (вероятно, сбой машины) — Claude восстановит его в чате проекта', fullMode: 'ждёт: для финальных проверок нужен полный режим — этим займётся Claude в чате проекта' },
    slicesLimit: (at, blind, since, outage) => `${LIMIT_WAIT.ru(at, blind, since, outage)}, скажите Claude в чате проекта)`,
    awayOn: 'Режим «ушёл» — безопасные вопросы turbo решает сам; когда вернётесь, напишите в чат проекта',
    undoHow: 'скажите об этом в чате проекта с Claude',
    sittingAsks: (n) => `${n} ${ruPlural(n, 'вопрос', 'вопроса', 'вопросов')} фазы — в её сеансе · он продолжается в чате проекта с Claude`,
    need: {
      failed: 'Фаза остановилась из-за сбоя — этим займётся Claude в чате проекта', fullMode: 'Финальным проверкам нужен полный режим — этим займётся Claude в чате проекта',
      down: 'Работа стоит — Claude запустит её снова; если он ещё не написал об этом, напишите «продолжай» в чат проекта', failing: 'Супервизор не может продолжить — этим займётся Claude в чате проекта',
      permission: () => 'Команда ждёт разрешения — Claude разберётся в чате проекта',
      halted: 'Полоса остановилась — Claude запустит её снова из чата проекта', stalled: () => 'Фаза молчит и после пробуждений — Claude разберётся в чате проекта',
    },
  },
};
const LEAD_OWN = {
  en: {
    refusal: { sitting: () => "this step needs you for a few minutes: write in the project's chat with Claude when you are ready, and it does the step there with you" },
    usage: 'Answer not sent: turbo did not take it (code 2)',
    exited: (code) => `Answer not sent: turbo stopped with code ${code}`,
    paneHint: 'the pane opens with your next message, or in a wider window',
  },
  ru: {
    refusal: { sitting: () => 'этому шагу нужны вы на несколько минут: напишите в чат проекта с Claude, когда будете готовы, и он проведёт шаг там вместе с вами' },
    usage: 'Ответ не отправлен: turbo его не принял (код 2)',
    exited: (code) => `Ответ не отправлен: turbo остановился с кодом ${code}`,
    paneHint: 'панель откроется с вашим следующим сообщением или в более широком окне',
  },
};
const isGroup = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const overlay = (base, over) => Object.fromEntries(Object.entries({ ...base, ...over }).map(([k, v]) => [k, isGroup(v) && isGroup(base[k]) ? { ...base[k], ...v } : v]));
export const LEAD_TEXT = { en: overlay(TEXT.en, { ...LEAD_WORDS.en, ...LEAD_OWN.en }), ru: overlay(TEXT.ru, { ...LEAD_WORDS.ru, ...LEAD_OWN.ru }) };
const textFor = (lang, lead = false) => (lead ? LEAD_TEXT : TEXT)[lang === 'ru' ? 'ru' : 'en'];
const textOf = (view) => textFor(view?.ui?.lang, view?.ui?.lead === true);
// The words of the view's language (en before the first read), for the toasts the mod raises itself.
export const wordsFor = textOf;
const list = (v) => (Array.isArray(v) ? v : []);

// Repository data (commit subjects, reasons, questions, agent actions) can hold terminal escapes and bidi controls:
// OSC 52 rewrites the clipboard, ESC[2J clears the screen, U+202E reverses what follows. clean drops escape
// sequences (CSI, OSC, DCS/SOS/PM/APC, two-character ones), C0/C1 controls except tab and newline, and bidi
// overrides and isolates. Every string the mod draws goes through it.
const ESCAPES = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)?|[PX^_][^\x1b]*(?:\x1b\\)?|[@-Z\\-_])/g;
const CONTROLS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f‪-‮⁦-⁩]/g;
export const clean = (text) => String(text ?? '').replace(ESCAPES, '').replace(CONTROLS, '');

// Grapheme clusters (what a terminal draws as one character: an emoji with its skin tone or ZWJ sequence, a flag, a
// letter with its combining marks); code points where the runtime has no Intl.Segmenter.
const SEGMENTER = typeof Intl === 'object' && typeof Intl.Segmenter === 'function' ? new Intl.Segmenter('en', { granularity: 'grapheme' }) : null;
const graphemes = (s) => (SEGMENTER ? Array.from(SEGMENTER.segment(s), (x) => x.segment) : Array.from(s));

// East Asian Wide and Fullwidth code points, drawn two cells wide.
const WIDE = [[0x1100, 0x115f], [0x2329, 0x232a], [0x2e80, 0x303e], [0x3040, 0x3247], [0x3250, 0x4dbf], [0x4e00, 0xa4c6], [0xa960, 0xa97c], [0xac00, 0xd7a3], [0xf900, 0xfaff], [0xfe10, 0xfe19], [0xfe30, 0xfe6b], [0xff01, 0xff60], [0xffe0, 0xffe6], [0x1b000, 0x1b001], [0x1f200, 0x1f251], [0x20000, 0x3fffd]];
const EMOJI = /\p{Emoji_Presentation}|\p{Extended_Pictographic}️|\p{Regional_Indicator}|⃣/u;
const ZERO_WIDTH = /^[\p{Mn}\p{Me}\p{Cf}\p{Cc}]+$/u;

function cellWidth(g) {
  if (ZERO_WIDTH.test(g)) return 0;
  if (EMOJI.test(g)) return 2;
  const cp = g.codePointAt(0);
  return WIDE.some(([a, b]) => cp >= a && cp <= b) ? 2 : 1;
}

// The terminal cells a text takes: two for a wide character or an emoji, one for others.
export const textWidth = (text) => graphemes(String(text ?? '')).reduce((n, g) => n + cellWidth(g), 0);

// One line at most max cells wide, whitespace collapsed, cut between grapheme clusters (an emoji, a flag or a letter
// with its marks is never split) and ended with … when cut.
export function cut(text, max) {
  const s = clean(text).replace(/\s+/g, ' ').trim();
  if (textWidth(s) <= max) return s;
  let out = '';
  let w = 0;
  for (const g of graphemes(s)) {
    const cw = cellWidth(g);
    if (w + cw > max - 1) break;
    out += g;
    w += cw;
  }
  return `${out}…`;
}

export const firstLine = (text) => String(text ?? '').split(/\r?\n/).map((s) => s.trim()).find(Boolean) ?? '';

function fmtDuration(t, ms) {
  if (!Number.isFinite(ms) || ms < 0) return '-';
  const s = Math.floor(ms / 1000);
  const m = Math.floor(s / 60);
  return t.duration(Math.floor(m / 60), m % 60, s);
}

// The time between two ISO times in words, or null when either is unknown.
function since(t, from, to) {
  const d = fmtDuration(t, Date.parse(to) - Date.parse(from));
  return d === '-' ? null : d;
}

// How long ago, in words: just now under a minute, days from a day on; null when unknown.
function agoText(t, from, to) {
  const ms = Date.parse(to) - Date.parse(from);
  if (!Number.isFinite(ms)) return null;
  if (ms < 60000) return t.justNow;
  return t.ago(ms >= 86400000 ? t.days(Math.floor(ms / 86400000)) : fmtDuration(t, ms));
}

// HH:MM of a time in milliseconds, in the zone utcOffsetMinutes east of UTC (turbo-run view's ui.utcOffsetMinutes,
// the owner's machine), or in the runtime's own zone without one; null for an unknown time. The offset is the one in
// force when the view was read: a time from before a daylight-saving switch shows an hour off, which a toast can bear.
export function clockText(ms, utcOffsetMinutes = null) {
  if (!Number.isFinite(ms)) return null;
  const shifted = Number.isFinite(utcOffsetMinutes);
  const d = new Date(shifted ? ms + utcOffsetMinutes * 60000 : ms);
  const [h, m] = shifted ? [d.getUTCHours(), d.getUTCMinutes()] : [d.getHours(), d.getMinutes()];
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

// A lane's reason without the `owner question <id>` /turbo-phase puts first when it stops for a question (an id is
// `<plan>-t<task>`): the verdict and the questions say that already, and the id is turbo's own. What follows it stays;
// '' when nothing does.
// A reason may join several parts with «; » (a lane that stopped for two questions): each part loses its owner-question id.
export const laneReason = (reason) => clean(reason).split(/\s*;\s*/).map((p) => p.replace(/^owner questions?\s+(?:[\w.-]+-t\d+|ask-\d+)\b\s*:?\s*/i, '').trim()).filter(Boolean).join('; ');

const stepWord = (t, step) => (step == null ? t.allDone : t.step[step] ?? cut(step, 40));
const stepNoun = (t, step) => (step == null ? null : t.stepAt[step] ?? stepWord(t, step));
const agentWord = (t, type) => (type ? t.agent[type] ?? cut(type, 40) : t.agent['general-purpose']);
const planWords = (t, x) => (x?.plan ? t.plan(x.plan, x.task) : null);
const plansWords = (t, lane) => (lane?.plans?.total > 0 ? t.plans(lane.plans.done, lane.plans.total) : null);

// Stage 4 (L4): a lane's slot (1, 2, …; 0 or none: the main checkout), its head (`Phase 34 · lane 2`, an annotate lane
// `Lane 2`), what it does in words (a prep lane `getting ready ahead: discussion`), a shared resource by name, why the
// next phase waits (supervisor.json next, at most three phases named) and the run's summary line (`3 lanes · 1
// question · next: phase 36 waits for phase 34`). A view from v0.3 has no job: a phase lane.
const slotOf = (lane) => (Number.isInteger(lane?.slot) && lane.slot >= 1 ? lane.slot : null);
const laneHeadText = (t, lane) => (lane.job === 'annotate' ? t.laneHead(slotOf(lane) ?? '–') : `${t.phase(cut(lane.phase, 20))}${slotOf(lane) ? ` · ${t.lane(slotOf(lane))}` : ''}`);
// A phase lane past its plan step whose planner (or plan checker) works again plans the closing of the gaps a check
// found (the turbo-phase skill's gap rounds: GSD's plan-phase --gaps), also while it is silent: its step alone would say
// "running plans".
const GAP_PLANNERS = new Set(['gsd-planner', 'gsd-plan-checker']);
const gapPlanning = (lane) => (lane?.job ?? 'phase') === 'phase' && STEPS.indexOf(lane?.step) > STEPS.indexOf('plan')
  && list(lane?.agents).some((a) => ACTIVE.has(a?.state) && GAP_PLANNERS.has(a.type));
// a build phase (Stage 6 B4) by its build step
const buildWord = (t, step) => t.buildStep[step] ?? cut(step, 40);
const isBuild = (lane) => Boolean(lane?.build) && typeof lane.build === 'object' && !Array.isArray(lane.build);
const stepText = (t, lane) => (lane.job === 'annotate' ? t.job.annotate : lane.job === 'prep' ? t.job.prep(stepWord(t, lane.step)) : isBuild(lane) ? buildWord(t, lane.build.step) : gapPlanning(lane) ? t.gapPlan : stepWord(t, lane.step));
// spec §8: a phase the owner attends (turbo-run attend N) runs in their own session. Its lane's record, transcript and
// helpers are the stopped lane session's: the mark wins over them (no stop, no silence, no lane age).
const attendedLane = (view, lane) => (lane?.job ?? 'phase') === 'phase' && lane?.phase != null && list(view?.attended).some((p) => String(p) === String(lane.phase));
// The questions the view draws: an attended phase's are the sitting's, asked in the owner's own session, and come back
// with attend N --done (turbo-run view leaves them out already; a view from an older turbo-run may still carry them).
const shownQuestions = (view) => list(view?.questions).filter((q) => !list(view?.attended).some((p) => String(p) === String(q?.phase ?? '')));
// A question the phase waits for: a stop of a phase that is not attended (an attended phase's own question is the
// owner's to answer in the sitting, or ahead).
const waitsFor = (view, q) => q?.stopped === true && !list(view?.attended).some((p) => String(p) === String(q.phase ?? ''));
const gateWord = (t, g) => (Object.hasOwn(t.gate, String(g)) ? t.gate[String(g)] : cut(g, 30));
const NAMES_FOR = new Set(['deps', 'areas', 'merge']);
function waitsWords(t, next) {
  if (!next || next.phase == null || !Object.hasOwn(t.waits, String(next.why))) return null;
  const all = list(next.waitsFor);
  const on = [...all.slice(0, 3).map((x) => cut(x, 20)), ...(all.length > 3 ? ['…'] : [])];
  if (NAMES_FOR.has(next.why) && !on.length) return null;
  if (next.why === 'gates' && (next.gate == null || next.gate === '')) return null;
  return t.waits[next.why](cut(next.phase, 20), on, next.gate == null ? '' : gateWord(t, next.gate));
}
function summaryLine(t, view) {
  const asked = shownQuestions(view).length;
  return [t.lanesCount(list(view?.lanes).length), asked ? t.questionsCount(asked) : null, waitsWords(t, view?.next)].filter(Boolean).join(' · ');
}
export const runSummary = (view) => clean(summaryLine(textOf(view), view));

const TEST_RUN = /\b(?:node\s+--test|npm\s+(?:run\s+)?test|npx\s+(?:jest|vitest|mocha)|jest|vitest|mocha|pytest|go\s+test|cargo\s+test|test-changed|plugin\s+test)\b/;
const COMMIT = /\bgit\b.*\bcommit\b/;
const EDITS = new Set(['Edit', 'MultiEdit', 'NotebookEdit']);

// What a running subagent does, in words, from its last tool call ({ tool, detail }, S0's actionOf).
// strict: null for a tool it has no words for (an attended sitting's own call: its words or the generic one).
function doingWords(t, action, { strict = false } = {}) {
  const d = t.doing;
  if (!action) return d.working;
  const tool = String(action.tool ?? '');
  const raw = String(action.detail ?? '');
  const x = cut(raw, 60);
  if (EDITS.has(tool)) return d.edit(x).trim();
  if (tool === 'Write') return d.write(x).trim();
  if (tool === 'Read') return d.read(x).trim();
  if (tool === 'Grep') return d.search;
  if (tool === 'Glob' || tool === 'LS') return d.files;
  if (tool === 'Bash' || tool === 'PowerShell') return TEST_RUN.test(raw) ? d.tests : COMMIT.test(raw) ? d.commit : d.command(cut(raw, 50)).trim();
  if (tool === 'Agent' || tool === 'Task') return d.helper;
  if (tool === 'Skill') return d.skill;
  if (tool === 'WebFetch' || tool === 'WebSearch') return d.web;
  if (tool === 'TodoWrite') return d.todo;
  if (tool === 'SendMessage') return d.message;
  if (/^mcp__.*(?:playwright|browser|chrome)/i.test(tool)) return d.browser;
  return strict ? null : `${cut(tool, 40)} ${x}`.trim();
}

// What the owner's sitting does by its own call in flight: it asks them (AskUserQuestion), a tool in words, else working.
const sittingDoing = (t, action) => (String(action?.tool ?? '') === 'AskUserQuestion' ? t.doing.asks : doingWords(t, action, { strict: true }) ?? t.doing.working);
// The sitting asks the owner now (its own AskUserQuestion in flight).
const sittingAsking = (lane) => String(lane?.sitting?.action?.tool ?? '') === 'AskUserQuestion';
// What attended lanes need from the owner, or null: their session asks them, or the phase's questions wait there.
function sittingNeed(t, lanes) {
  const asking = lanes.some(sittingAsking);
  const n = lanes.reduce((sum, l) => sum + (Number.isInteger(l?.sitting?.questions) && l.sitting.questions > 0 ? l.sitting.questions : 0), 0);
  return asking || n ? t.need.inSession(asking, n) : null;
}

// A red CI the running phase still fixes itself: { n, m } (attempt n of the m S2 allows: push.ci_fix_rounds,
// counted in phase-p<N>.json attempts.ci), or null when it cannot (no rounds, all used, or no count in the view).
function ciFixing(lane) {
  const m = lane?.ci?.rounds;
  const fixes = Number.isInteger(lane?.ci?.fixes) ? lane.ci.fixes : 0;
  if (lane?.push?.ci !== 'red' || lane.status !== 'running' || lane.held || !Number.isInteger(m) || m < 1) return null;
  // at the bound or past it the run in progress is the last one: never "nothing needed from you"
  return { n: Math.min(Math.max(1, fixes), m), m, last: fixes >= m };
}

// A red CI the running phase fixes itself while the supervisor runs: the one condition Now and the red-CI line use.
const selfFixing = (view, lane) => (view?.supervisor?.running ? ciFixing(lane) : null);

// A red CI the phase fixes itself, in words: the attempt, or at the bound the last one (the owner may be asked next).
const ciWords = (t, fix) => (fix.last ? t.verdict.ciLast : t.verdict.ciFixing(fix.n, fix.m));

// A silent lane in words, with what the supervisor did about it (lane.wake: it wakes the session now, woke, could not wake or
// restarted it before and wakes it again, or gave up and told the owner): never a bare guess that it hangs.
function quietWords(t, lane, at) {
  const d = since(t, lane.lastAt, at);
  if (lane.wake?.told) return t.verdict.quietTold(d);
  return lane.wake?.count > 0 ? t.verdict.quietAgain(d, lane.wake.how) : t.verdict.quiet(d);
}
// A silent lane the supervisor gave up waking: it told the owner, who is needed now.
const gaveUp = (view, lane) => Boolean(view?.supervisor?.running) && lane?.status === 'running' && Boolean(lane.quiet) && lane.wake?.told === true;

// The one verdict of the run, the answer to "do I have to step in", first match: the supervisor stopped or failing,
// a phase in the owner's own session, the supervisor not running, a failed or stopped phase, CI red that needs the
// owner, questions waiting, CI red the phase fixes itself, a silent phase or helper, a phase done, a phase paused for
// its context, then the supervisor's own state. Silence counts only while the supervisor runs: a run the owner stopped
// is not stuck. { kind, tone (TONES), text }.
function verdictOf(t, view) {
  // an attended phase's lane is the owner's session now: the verdict judges the other lanes
  const lanes = list(view?.lanes).filter((l) => !attendedLane(view, l));
  const sup = view?.supervisor;
  const live = Boolean(sup?.running);
  const asked = shownQuestions(view).length;
  const has = (s) => lanes.some((l) => l.status === s);
  const v = (kind, tone, text = t.verdict[kind]) => ({ kind, tone, text });
  // supervisor.json exists but holds no state (a crash cut its write short): nothing runs the lanes until the owner starts
  if (sup?.damaged) return v('damaged', 'bad');
  if (sup?.halted) return v('halted', 'bad');
  if (live && sup.failingSince) return v('failing', 'bad', t.verdict.failing(clockText(Date.parse(sup.failingSince), view?.ui?.utcOffsetMinutes)));
  // nothing runs but the owner's own session (checkout mode: attend stopped the supervisor): neutral, nothing is wrong
  const attended = list(view?.attended)[0];
  if (attended != null && !lanes.length) return v('attended', 'plain', t.verdict.attended(cut(attended, 20)));
  if (sup && !live && !sup.finished) return v('supStopped', 'warn');
  if (has('failed')) return v('failed', 'bad');
  if (lanes.some((l) => l.halted)) return v('laneHalted', 'bad');
  if (has('needs-owner')) {
    // another lane still runs: the run goes on, and the waiting phases are named (amber, not red)
    const waiting = lanes.filter((l) => l.status === 'needs-owner').map((l) => l.phase).filter((p) => p != null);
    if (live && waiting.length && lanes.some((l) => l.status === 'running')) return v('ownerOthersRun', 'warn', t.verdict.ownerOthersRun(asked, waiting));
    return v('needsOwner', 'bad', t.verdict.needsOwner(asked));
  }
  if (lanes.some((l) => l.held === 'fullMode')) return v('fullMode', 'bad');
  const red = lanes.find((l) => l.push?.ci === 'red');
  const fixing = red ? ciFixing(red) : null;
  if (red && !fixing) return v('ciRed', 'bad', t.verdict.ciRed(asked));
  if (asked) return v('answer', 'warn', t.verdict.answer(asked));
  if (fixing) return v('ciFixing', 'warn', ciWords(t, fixing));
  if (live) {
    // #55: a command at a permission prompt (lane.prompt), before the silence it causes
    const asks = lanes.filter((l) => l.prompt);
    if (asks.length) return asks.some((l) => l.prompt.stands) ? v('permissionStands', 'bad') : v('permission', 'warn');
    const quiet = lanes.find((l) => l.quiet && l.status === 'running');
    if (quiet) return v('quiet', 'warn', quietWords(t, quiet, view.at));
    // (a lane that waits for the usage limit is not silent, nor are the helpers the limit cut off)
    const silent = lanes.filter((l) => l.status === 'running' && !l.limitAt).flatMap((l) => list(l.agents)).filter((a) => a.state === 'quiet').sort((a, b) => String(a.lastAt).localeCompare(String(b.lastAt)));
    if (silent.length) return v('quietHelper', 'warn', t.verdict.quietHelper(agentWord(t, silent[0].type), since(t, silent[0].lastAt, view.at), silent.length - 1));
  }
  if (lanes.length && lanes.every((l) => l.status === 'done')) return attended != null ? v('attended', 'plain', t.verdict.attended(cut(attended, 20))) : v('done', 'ok');
  if (has('paused-context')) return v('paused', 'warn');
  if (!sup) return lanes.length ? v('fine', 'ok') : v('never', 'dim');
  if (!live) return v('finished', 'ok');
  return v('fine', 'ok');
}

export const verdict = (view) => verdictOf(textOf(view), view);

// The supervisor's line. One attend stopped (checkout mode: nothing runs but the owner's sitting) is paused, not down.
function supWord(t, view) {
  const sup = view?.supervisor;
  if (!sup) return t.sup.never;
  if (sup.damaged) return t.sup.damaged;
  if (sup.running) return t.sup.running;
  if (sup.halted) return t.sup.halted;
  if (sup.finished) return t.sup.finished;
  const attended = list(view?.attended)[0];
  const open = list(view?.lanes).filter((l) => l.job !== 'annotate' && l.status !== 'done');
  return attended != null && open.every((l) => attendedLane(view, l)) ? t.sup.attended(cut(attended, 20)) : t.sup.stopped;
}

// The pane is a tree of plain nodes the hooks module turns into the surface's elements: { type: 'Box' | 'Text',
// props, children } (props are Box layout and Text style props, colours as theme keys), a Button { props, press }
// (press: { question, option, label } or { question, other: true }) or an Input { props, input: { question } }. Every
// string in it went through clean.
const text = (props, ...children) => ({ type: 'Text', props, children: children.flat().filter((x) => x !== null && x !== undefined && x !== '').map((x) => (typeof x === 'string' ? clean(x) : x)) });
const box = (props, ...children) => ({ type: 'Box', props, children: children.flat().filter(Boolean) });
const toned = (tone, extra = {}) => ({ ...TONES[tone], ...extra });

// What a lane that is not running says about itself (`Фаза 32 остановилась — ждёт вашего ответа`), or null while it
// runs: { kind (the verdict's), tone, text }.
// Stage 4: ready (a phase), prepped and annotated (a job): its turn ended and it is merged into main (calm)
const LANE_KINDS = { 'needs-owner': ['needsOwner', 'bad'], failed: ['failed', 'bad'], done: ['done', 'ok'], 'paused-context': ['paused', 'warn'], ready: ['merging', 'ok'], prepped: ['merging', 'ok'], annotated: ['merging', 'ok'] };
function laneState(t, view, lane, asked) {
  // spec §8: the attend mark wins over whatever the stopped lane session left
  if (attendedLane(view, lane)) return { kind: 'attended', tone: 'plain', text: t.inSession };
  // Stage 4: a lane the supervisor stopped alone (L1's lane.halted); the other lanes go on
  if (lane.halted) return { kind: 'laneHalted', tone: 'bad', text: t.stoppedLane };
  if (lane.held === 'fullMode') return { kind: 'fullMode', tone: 'bad', text: t.verdict.fullMode };
  // v0.9.2: merged into the main branch, its close still owed (lib/view.mjs closeOwed): never «being merged»
  const [kind, tone] = lane.status === 'ready' && lane.closeOwed === true ? ['closeOwed', 'warn'] : LANE_KINDS[lane.status] ?? [];
  return kind ? { kind, tone, text: kind === 'needsOwner' ? t.verdict.needsOwner(asked) : t.verdict[kind] } : null;
}

// Why a lane stopped. v0.13.2: a build's reason is written for whoever repairs it, in English and with GSD's words
// («verification gaps_found after UAT: UAT rows still open: 3»): what it failed in, in the owner's words, stands before it.
// A stop somebody chose (a card's Stop here or Not now) is no failure, and a build that was refused has no step of its own.
function whyOf(t, lane) {
  const why = laneReason(lane.reason);
  if (!isBuild(lane) || lane.status !== 'failed' || /^build refused\b/.test(why)) return why;
  const step = lane.build.step;
  const say = /\bbuild stopped at step\b/.test(why) ? (t.buildNoun[step] ? `${t.buildStopped} «${t.buildNoun[step]}»` : null) : t.buildFailed[step] ?? null;
  return [say, why].filter(Boolean).join(' — ');
}

// How a lane line reads: 'state' (it stopped, finished or pauses: that first), 'held' (it would run, but the supervisor
// does not: never «идёт»), else 'running'.
function laneForm(view, lane) {
  if (attendedLane(view, lane) || LANE_KINDS[lane.status] || lane.held === 'fullMode' || lane.halted) return 'state';
  const sup = view?.supervisor;
  return sup && !sup.running ? 'held' : 'running';
}

// How long the lane ran: while it runs, until now; otherwise until its last activity, so the time stops growing.
function laneTime(t, lane, form) {
  const ran = form === 'running' ? lane.elapsedMs : Date.parse(lane.lastAt) - Date.parse(lane.launchedAt);
  // v0.8.1: a build lane has no session of its own, so no last activity: once it does not run it shows no time (the
  // time since its launch would grow for ever: «21 ч 30 мин» under a build that had ended a day before)
  if (isBuild(lane) && form !== 'running' && !Number.isFinite(ran)) return null;
  const d = fmtDuration(t, Number.isFinite(ran) ? ran : lane.elapsedMs);
  return d === '-' ? null : d;
}

// The lane line. Running: `Фаза 32 — выполняются планы · 5 из 9 планов готово · 1 ч 12 мин · <verdict>`. Stopped,
// finished or paused: that first, in its colour, then where it was: `Фаза 32 остановилась — ждёт вашего ответа · шаг:
// выполнение планов · 5 из 9 планов готово · 1 ч 12 мин`, and the run's verdict only when it says something else.
// Held by a supervisor that does not run: `Фаза 32 остановлена на шаге: выполнение планов · … · <verdict>`.
function laneLine(t, view, lane, v, asked, look = false) {
  const form = laneForm(view, lane);
  // an attended lane's time is the stopped session's, not the owner's sitting
  const dur = attendedLane(view, lane) ? null : laneTime(t, lane, form);
  const head = laneHeadText(t, lane);
  // #01122 look: an open build lane names its rounds with its step, and no plans count (its parts row has it)
  const plans = look ? null : plansWords(t, lane);
  const rounds = look ? buildRounds(t, lane.build).map((r) => ` · ${r}`).join('') : '';
  const state = form === 'state' ? laneState(t, view, lane, asked) : null;
  const tail = v && v.kind !== state?.kind ? [' · ', text(toned(v.tone, { bold: true }), v.text)] : null;
  const dimmed = (parts) => (parts.filter(Boolean).length ? text(TONES.dim, ` · ${parts.filter(Boolean).join(' · ')}`) : null);
  if (form === 'running') return text({ wrap: 'wrap' }, text({ bold: true }, head), ` — ${stepText(t, lane)}${rounds}`, dimmed([plans, dur]), tail);
  // v0.8.1: a build phase's step is its build's (the build rows word it in full), never /turbo-phase's first step
  const stepOf = () => (isBuild(lane) ? buildWord(t, lane.build.step) : stepNoun(t, lane.step));
  if (form === 'held') return text({ wrap: 'wrap' }, text({ bold: true }, `${head} ${t.stoppedAt(stepOf())}`), rounds || null, dimmed([plans, dur]), tail);
  // an attended lane's step is the stopped lane's: what the sitting does is said under the line (sittingRows)
  const noun = attendedLane(view, lane) || (isBuild(lane) && lane.build.over) ? null : stepOf();
  const where = [noun && t.atStep(noun), ...(look ? buildRounds(t, lane.build) : []), plans, dur && (lane.status === 'done' ? t.took(dur) : dur)];
  return text({ wrap: 'wrap' }, text(toned(state.tone, { bold: true }), `${head} ${state.text}`), dimmed(where), tail);
}

// Stage 4 (D7): past two lanes a lane keeps its rows only while it is alert: stopped, failed, paused or held for full
// mode, its CI red, a question of its phase open, or (while the supervisor runs) it or a helper of it silent.
function laneAlert(view, lane) {
  const attended = attendedLane(view, lane);
  if (!attended && (lane.held === 'fullMode' || lane.halted || STOPPED.has(lane.status) || lane.status === 'paused-context')) return true;
  if (lane.push?.ci === 'red') return true;
  const own = lane.job === 'annotate' ? 'annotate' : lane.phase;
  if (own != null && shownQuestions(view).some((q) => String(q?.phase ?? '') === String(own))) return true;
  return !attended && Boolean(view?.supervisor?.running) && lane.status === 'running' && (Boolean(lane.quiet) || Boolean(lane.prompt) || list(lane.agents).some((a) => a.state === 'quiet'));
}

// The slot of the phase lane a question's phase runs in, or null (the main checkout, a view from v0.3).
// A question asked during its phase's prep (review M1) names the prep lane.
const laneSlot = (view, phase) => {
  const of = (job) => list(view?.lanes).find((l) => (l.job ?? 'phase') === job && String(l.phase) === String(phase) && slotOf(l));
  return slotOf(of('phase') ?? of('prep'));
};

// A helper: what it does now, its plan and time dim; `columns` (the pane's width) cuts what it does, never the time.
// While the supervisor does not run, nothing is called stuck: a silent helper says how long it is silent, dim.
function agentRow(t, a, at, live, columns) {
  const who = agentWord(t, a.type);
  const plan = planWords(t, a);
  if (a.state === 'quiet' && live) return text(toned('warn', { wrap: 'truncate-end' }), t.quietAgent(who, since(t, a.lastAt, at)), plan ? text(TONES.dim, ` · ${plan}`) : null);
  if (a.state === 'quiet') return text(toned('dim', { wrap: 'truncate-end' }), [who, plan, t.idle(since(t, a.lastAt, at))].filter(Boolean).join(' · '));
  // a long command in flight (lib/liveness.mjs): calm, its time since it started
  if (a.busy) return text(live ? { wrap: 'truncate-end' } : toned('dim', { wrap: 'truncate-end' }), who, plan ? text(TONES.dim, ` · ${plan}`) : null, ` · ${t.busy(since(t, a.busy.since, at))}`);
  const d = fmtDuration(t, a.elapsedMs);
  const dur = d === '-' ? '' : ` · ${d}`;
  const head = `${who}${plan ? ` · ${plan}` : ''} · `;
  const room = Number.isFinite(columns) ? columns - 2 - textWidth(head) - textWidth(dur) - 1 : Infinity;
  const doing = room < Infinity ? cut(doingWords(t, a.action), Math.max(10, room)) : doingWords(t, a.action);
  return text(live ? { wrap: 'truncate-end' } : toned('dim', { wrap: 'truncate-end' }), who, plan ? text(TONES.dim, ` · ${plan}`) : null, ` · ${doing}`, dur ? text(TONES.dim, dur) : null);
}

// The newest sign of the lane: its transcript's last write or a helper's, as ISO; null when unknown.
function lastSign(lane) {
  const times = [lane.lastAt, ...list(lane.agents).map((a) => a.lastAt)].filter((x) => Number.isFinite(Date.parse(x)));
  return times.length ? times.reduce((a, b) => (Date.parse(a) >= Date.parse(b) ? a : b)) : null;
}

// The verdict line, then, indented: the sign of life (amber once the phase reads as silent; a long command in flight
// instead, dim), the reason it stopped,
// the helpers at work, and the finished ones as one dim count. Several lanes (Stage 4 D7): the verdict and the run's
// summary line first, then a block per lane without the verdict: the run's one phase lane (mainLane) as it is drawn
// alone; of two or more, each with its steps on one line (stepsLine); past two lanes a calm lane is its line and its
// steps.
// Stage 6 B4 (spec §6.7): the rows under a build phase's lane line: its slices counted, then each slice at work, waiting
// for the owner, failed or blocked, with its last action and time (lane.build, lib/view.mjs buildOf). [] without one.
const SLICE_ROWS = new Set(['dispatched', 'running', 'owner', 'failed', 'blocked']);
export function buildRows(build, lang, { lead = false } = {}) {
  if (!build || typeof build !== 'object' || Array.isArray(build)) return [];
  const t = textFor(lang, lead);
  const slices = list(build.slices);
  // #34 (v0.11.9): a slice built and waiting for its merge (buildOf) is counted apart: «N building» are sessions at work
  const built = slices.filter((s) => s?.built === true).length;
  const building = slices.filter((s) => (s?.state === 'dispatched' || s?.state === 'running') && s.built !== true).length;
  const yours = slices.filter((s) => s?.state === 'owner').length;
  const count = (v) => (Number.isInteger(v) && v > 0 ? v : 0);
  // v0.6.1: one build line: the step, the slices merged / building / waiting, the gap round, the current fix round
  // v0.8.1: a build that is over (build.over, lib/view.mjs buildOver) says so; nothing of it reads as going on
  const over = typeof build.over === 'string' && t.buildOver[build.over] ? build.over : null;
  const rows = [[
    over ? t.buildOver[over](buildWord(t, build.step)) : t.buildHead(buildWord(t, build.step)),
    build.total > 0 ? t.slicesHead(build.merged, build.total) : null,
    building ? t.slicesBuilding(building) : null,
    built ? t.slicesBuilt(built) : null,
    count(build.waiting) ? t.slicesWaiting(build.waiting) : null,
    list(build.untested).length ? t.slicesUntested(build.untested.join(', ')) : null,
    yours ? t.slicesYours(yours) : null,
    build.base ? t.slicesBase(build.base) : build.red ? t.slicesRedNow[build.redNow] ?? t.slicesRed : null,
    !build.red && count(build.redOff) ? t.slicesRedOff(build.redOff, build.redOffLoose) : null,
    typeof build.limitAt === 'string' && build.limitAt ? t.slicesLimit(build.limitAt, build.limitBlind, build.limitSince, build.limitOutage) : null,
    count(build.round) ? t.gapRound(build.round) : null,
    count(build.fixRound) ? t.fixRound(build.fixRound) : null,
  ].filter(Boolean).join(' · ')];
  // the step's own session (review, verify, …): what it does now and how long the session runs (#01122: said as the
  // session's; beside the action of this second it read as that action's time), and the review's fixer said as such
  const s0 = build.session;
  if (!over && s0 && typeof s0 === 'object') {
    const runs = Number.isFinite(s0.elapsedMs) ? fmtDuration(t, s0.elapsedMs) : null;
    rows.push([`${t.nowHead}: ${s0.fixing === 'review' ? `${t.now.agent['gsd-code-fixer']} · ` : ''}${doingWords(t, s0.action ?? null)}`, runs ? t.sessionRuns(runs) : null, t.sessionAfter[s0.after]].filter(Boolean).join(' · '));
  }
  if (!over) rows.push(...besideRows(t, build).map((r) => `${t.nowHead}: ${r}`));
  return [...rows, ...sliceRows(t, build, over)];
}

// Each slice at work, waiting for the owner, failed or blocked, with its last action and time; a build that is over
// shows none at work.
function sliceRows(t, build, over) {
  const rows = [];
  for (const s of list(build.slices)) {
    if (!SLICE_ROWS.has(s?.state) || (over && (s.state === 'dispatched' || s.state === 'running'))) continue;
    const time = Number.isFinite(s.elapsedMs) ? fmtDuration(t, s.elapsedMs) : null;
    // (#34) built: «<id> · built, waits for its merge», why when the phase tests are red, the time since it was built
    if (s.built === true) rows.push(`  ${[cut(s.id, 20), t.sliceBuilt, build.red ? t.sliceBuiltRed : null, time].filter(Boolean).join(' · ')}`);
    else rows.push(`  ${[cut(s.id, 20), t.sliceState[s.state] ?? s.state, s.action ? doingWords(t, s.action) : null, time, t.sessionAfter[s.after] ? t.sliceAfter(t.sessionAfter[s.after]) : null].filter(Boolean).join(' · ')}`);
  }
  return rows;
}

// #01122 look: the rows under the line of an open build lane whose build runs, in place of buildRows. The line
// names the step and its rounds (buildRounds) and no plans count (the build path's plans are its parts), so the step
// and the count are said once. Rows { label, body, tone }: the parts as a bar (filled: merged) with the count, then
// today's words for what they do (building, waiting, yours, red), dim once the build is past its build step with
// nothing red or waiting; the step's session (Now, as buildRows words it); the usage-limit wait on a row of its own,
// amber; each slice at work as buildRows lists it. Labels share one column. columns (the pane's width, when known):
// the count alone where the bar does not fit. null for no build, or one that is over (buildRows says so).
const BAR_CELLS = 10;
// filled cells: never full before every part is merged, one for the first. █░: one cell in Windows Terminal and in the
// classic console's own fonts (Consolas, Lucida Console have them; ▰▱ they lack)
function partsBar(merged, total) {
  const k = merged >= total ? BAR_CELLS : Math.min(BAR_CELLS - 1, Math.max(merged > 0 ? 1 : 0, Math.floor((merged / total) * BAR_CELLS)));
  return `${'█'.repeat(k)}${'░'.repeat(BAR_CELLS - k)}`;
}
const buildRounds = (t, build) => [Number.isInteger(build?.round) && build.round > 0 ? t.gapRound(build.round) : null, Number.isInteger(build?.fixRound) && build.fixRound > 0 ? t.fixRound(build.fixRound) : null].filter(Boolean);
const buildLook = (lane) => isBuild(lane) && !lane.build.over;
export function buildBlock(build, lang, { columns = null, lead = false } = {}) {
  if (!build || typeof build !== 'object' || Array.isArray(build) || build.over) return null;
  const t = textFor(lang, lead);
  const slices = list(build.slices);
  const count = (v) => (Number.isInteger(v) && v > 0 ? v : 0);
  const built = slices.filter((s) => s?.built === true).length;
  const building = slices.filter((s) => (s?.state === 'dispatched' || s?.state === 'running') && s.built !== true).length;
  const yours = slices.filter((s) => s?.state === 'owner').length;
  const width = Math.max(...[t.partsHead, t.nowHead].map(textWidth)) + 3;
  const label = (s) => `${s}${' '.repeat(width - textWidth(s))}`;
  const rows = [];
  if (build.total > 0) {
    const doing = [
      building ? t.slicesBuilding(building) : null,
      built ? t.slicesBuilt(built) : null,
      count(build.waiting) ? t.slicesWaiting(build.waiting) : null,
      list(build.untested).length ? t.slicesUntested(build.untested.join(', ')) : null,
      yours ? t.slicesYours(yours) : null,
      build.base ? t.slicesBase(build.base) : build.red ? t.slicesRedNow[build.redNow] ?? t.slicesRed : null,
      !build.red && count(build.redOff) ? t.slicesRedOff(build.redOff, build.redOffLoose) : null,
    ].filter(Boolean);
    const merged = count(build.merged);
    const tally = t.partsCount(merged, build.total);
    // the rows' indent (2), the label column, the bar, its gap (2), the count
    const fits = !Number.isFinite(columns) || columns >= 2 + width + BAR_CELLS + 2 + textWidth(tally);
    const past = BUILD_STEPS.indexOf(build.step) > BUILD_STEPS.indexOf('build');
    rows.push({ label: label(t.partsHead), body: [fits ? `${partsBar(merged, build.total)}  ${tally}` : tally, ...doing].join(' · '), tone: past && !doing.length ? 'dim' : null });
  }
  const s0 = build.session;
  if (s0 && typeof s0 === 'object') {
    const runs = Number.isFinite(s0.elapsedMs) ? fmtDuration(t, s0.elapsedMs) : null;
    rows.push({ label: label(t.nowHead), body: [s0.fixing === 'review' ? t.now.agent['gsd-code-fixer'] : null, doingWords(t, s0.action ?? null), runs ? t.sessionRuns(runs) : null, t.sessionAfter[s0.after]].filter(Boolean).join(' · '), tone: null });
  }
  besideRows(t, build).forEach((body, i) => rows.push({ label: label(!s0 && i === 0 ? t.nowHead : ''), body, tone: null }));
  if (typeof build.limitAt === 'string' && build.limitAt) rows.push({ label: '', body: t.slicesLimit(build.limitAt, build.limitBlind, build.limitSince, build.limitOutage), tone: 'warn' });
  for (const r of sliceRows(t, build, null)) rows.push({ label: '', body: r, tone: null });
  return rows;
}

function runSection(t, view, v, columns) {
  const lanes = list(view.lanes);
  const multi = lanes.length > 1;
  const live = Boolean(view.supervisor?.running);
  const asked = shownQuestions(view).length;
  const main = mainLane(view);
  const rows = lanes.length && !multi ? [] : [text({ wrap: 'wrap' }, text({ bold: true }, t.run), ' — ', text(toned(v.tone, { bold: true }), v.text))];
  if (multi) rows.push(text({ wrap: 'wrap' }, summaryLine(t, view)));
  lanes.forEach((lane, i) => {
    const first = !multi && i === 0;
    // drawn as a lane alone is: the only lane, or the run's one phase lane; past two lanes any other one opens on an alert
    const full = first || lane === main;
    const open = full || lanes.length <= 2 || laneAlert(view, lane);
    // #01122 look: an open build lane whose build runs (attended, over, the older path: as before)
    const look = open && buildLook(lane) && !attendedLane(view, lane);
    rows.push(laneLine(t, view, lane, first ? v : null, asked, look));
    if (!full) rows.push(stepsLine(t, view, lane));
    // #8: a lane session that waits for the account's usage limit to reset, with its time (calm lanes too)
    if (typeof lane.limitAt === 'string' && lane.limitAt) rows.push(box({ paddingLeft: 2 }, [text(toned('warn', { wrap: 'wrap' }), t.slicesLimit(lane.limitAt, lane.limitBlind, lane.limitSince, lane.limitOutage))]));
    // #55: and a command that waits for a permission
    if (lane.prompt) rows.push(box({ paddingLeft: 2 }, [text(toned(lane.prompt.stands ? 'bad' : 'warn', { wrap: 'wrap' }), t.permission(lane.prompt.what, since(t, lane.prompt.since, view.at)))]));
    if (!open) return;
    // an attended lane: the owner's session is the phase (spec §8). What it does now, its sign of life and its helpers
    // at work come from that session (sittingRows), calm; the stopped lane's reason and silence are never shown; a red
    // CI stays
    if (attendedLane(view, lane)) {
      const s = sittingRows(t, view, lane);
      const under = [
        s.now ? text({ wrap: 'wrap' }, text({ bold: true }, `${t.nowHead}: `), s.now) : null,
        s.life ? text(toned('dim', { wrap: 'truncate-end' }), s.life) : null,
        lane.push?.ci === 'red' ? text(toned('bad', { wrap: 'wrap' }), t.verdict.ciRed(asked)) : null,
        ...s.helpers.map((a) => agentRow(t, a, view.at, true, columns)),
        s.asks ? text(toned('dim', { wrap: 'wrap' }), s.asks) : null,
      ].filter(Boolean);
      if (under.length) rows.push(box({ flexDirection: 'column', paddingLeft: 2 }, under));
      return;
    }
    const agents = list(lane.agents);
    const working = agents.filter((a) => ACTIVE.has(a.state));
    const finished = agents.length - working.length;
    const why = whyOf(t, lane);
    const sign = lastSign(lane);
    // a red CI the verdict does not speak of (an answer waits, the phase stopped) is said under it all the same
    // a red CI the phase fixes itself is said by Now (nowRow); one that needs the owner, here unless the verdict says it.
    // A build lane has no Now (nowOf): the fix it makes itself is said here too, amber
    const fixing = selfFixing(view, lane);
    const red = lane.push?.ci === 'red' && (!fixing || isBuild(lane)) && !(full && (v.kind === 'ciRed' || v.kind === 'ciFixing'));
    // of two or more phase lanes: the parts bar while the parts are at work, never once it is dim (past its build step)
    const parts = look ? buildBlock(lane.build, view.ui?.lang, { columns, lead: view.ui?.lead === true }).filter((r) => full || r.tone !== 'dim') : [];
    const under = [
      nowRow(t, view, lane),
      // a long command in flight takes the place of the last activity, calm: the lane is busy, not silent
      lane.busy ? text(toned('dim', { wrap: 'truncate-end' }), t.busy(since(t, lane.busy.since, view.at))) : sign ? text(toned(live && lane.quiet ? 'warn' : 'dim', { wrap: 'truncate-end' }), t.life(since(t, sign, view.at) ?? '-')) : null,
      red ? text(toned(fixing ? 'warn' : 'bad', { wrap: 'wrap' }), fixing ? ciWords(t, fixing) : t.verdict.ciRed(asked)) : null,
      why ? text(toned(STOPPED.has(lane.status) ? 'bad' : 'dim', { wrap: 'wrap' }), `${t.reason}: ${cut(why, 200)}`) : null,
      ...working.map((a) => agentRow(t, a, view.at, live, columns)),
      finished ? text(TONES.dim, t.helpersDone(finished, working.length > 0)) : null,
      ...(look ? parts.map((r) => text(toned(r.tone, { wrap: 'wrap' }), r.label ? text({ bold: true }, r.label) : null, r.body)) : buildRows(lane.build, view.ui?.lang, { lead: view.ui?.lead === true }).map((r) => text({ wrap: 'wrap' }, r))),
    ].filter(Boolean);
    if (under.length) rows.push(box({ flexDirection: 'column', paddingLeft: 2 }, under));
  });
  // the plans of the next phase, made while this one is checked
  if (view.ahead?.phase != null) rows.push(text(toned(view.ahead.asked === true ? 'warn' : 'dim', { wrap: 'wrap' }), t.planAhead(cut(view.ahead.phase, 20), view.ahead.asked === true)));
  return box({ flexDirection: 'column' }, rows);
}

// v0.13.2: one address per card, its phase and its id. A phase's own questions are numbered within the phase, so two
// lanes that each ask their first one show two cards ask-1: by the id alone «Your own answer…» opened a field in both, and
// the words went to the phase drawn first. The controls carry the revision too: Claude Code finds a pressed button
// again by its key after a redraw, and one pressed under the old text must not reach the new.
export const cardKey = (q) => clean(`${q?.phase ?? ''}:${q?.id}`);
const revOf = (q) => (Number.isInteger(q?.rev) && q.rev > 0 ? q.rev : 1);
const shownKey = (q) => `${cardKey(q)}:${revOf(q)}`;

// One question as a card: whether the phase waits for it (red) or it can be answered ahead (dim), the question in bold
// with where it comes from, its context dim, the options listed in full when a button would cut one or an option has a
// description, a row of option buttons (number and text, ★ and the primary look for the recommended one) and, on a row
// of its own, Other… or its field while it is open.
function questionCard(t, view, q, field) {
  const id = String(q.id);
  // the revision drawn (S1: every question starts at rev 1); turbo-run answer gets it as --rev
  const question = { id, phase: String(q.phase ?? ''), rev: revOf(q) };
  const key = shownKey(question);
  const plain = planWords(t, { plan: q.plan == null ? null : cut(q.plan, 20), task: q.task == null ? null : cut(q.task, 10) }) ?? (question.phase === 'annotate' ? t.markup : question.phase ? t.phaseOnly(cut(question.phase, 20)) : null);
  // Stage 4 (spec §8): the lane the question's phase runs in (`plan 34-02, task 3 · lane 2`)
  const slot = laneSlot(view, question.phase);
  const where = [plain, slot ? t.lane(slot) : null].filter(Boolean).join(' · ') || null;
  const holds = waitsFor(view, q);
  const running = Boolean(view.supervisor?.running) && list(view.lanes).some((l) => String(l.phase) === question.phase && l.status === 'running');
  const options = list(q.options).map((o, i) => ({ n: i + 1, label: cut(typeof o === 'string' ? o : o?.label ?? '', LABEL_MAX), description: cut(o?.description ?? '', CARD_TEXT_MAX), recommended: o?.recommended === true }));
  const listed = options.some((o) => o.description || textWidth(o.label) > BUTTON_MAX);
  const buttons = options.map((o) => ({ type: 'Button', props: { key: `q:${key}:${o.n}`, label: `${o.n}. ${cut(o.label, BUTTON_MAX)}${o.recommended ? ' ★' : ''}`, ...(o.recommended ? { variant: 'primary' } : {}) }, press: { question, option: o.n, label: o.label } }));
  const other = q.allowOther === false ? null : field.inputFor === key
    ? { type: 'Input', props: { key: `q:${key}:text`, label: t.answer, placeholder: t.answerHint, value: field.draft, submitLabel: t.send, autoFocus: true }, input: { question } }
    : { type: 'Button', props: { key: `q:${key}:other`, label: t.other }, press: { question, other: true } };
  return box({ flexDirection: 'column', borderStyle: 'round', borderColor: (holds ? TONES.bad : TONES.warn).color, paddingX: 1 },
    holds ? text(toned('bad', { bold: true }), t.holds) : text(TONES.dim, t.ahead(running)),
    text({ bold: true, wrap: 'wrap' }, cut(q.question || q.header || '', QUESTION_MAX), where ? text(TONES.dim, ` (${where})`) : null),
    q.context ? text(toned('dim', { wrap: 'wrap' }), cut(q.context, CARD_TEXT_MAX)) : null,
    listed ? box({ flexDirection: 'column', paddingLeft: 2 }, options.map((o) => text({ wrap: 'wrap' }, `${o.n}. ${o.label}`, o.recommended ? text(TONES.ok, ` ★ ${t.recommended}`) : null, o.description ? text(TONES.dim, ` — ${o.description}`) : null))) : null,
    buttons.length ? box({ flexDirection: 'row', columnGap: 2, flexWrap: 'wrap', paddingLeft: 2 }, buttons) : null,
    other ? box({ flexDirection: 'row', paddingLeft: 2 }, other) : null);
}

// What the running phase does now (docs/plans/2026-10-13-v0.3.3-pane.md D2), first match: a red CI it fixes itself,
// its helpers at work by what they do (NOW_ORDER: the most telling type first; executors counted; any other type as a
// count), a pending CI with no helper at work, else the step in an active form. null for a lane that is not running or
// a supervisor that does not run: the lane line says that already. { tone, text }.
const NOW_ORDER = ['gsd-code-fixer', 'gsd-debugger', 'gsd-code-reviewer', 'gsd-security-auditor', 'gsd-nyquist-auditor', 'gsd-integration-checker', 'gsd-verifier', 'turbo-uat', 'gsd-executor', 'gsd-planner', 'gsd-plan-checker', 'gsd-phase-researcher'];
function nowOf(t, view, lane) {
  if (!lane || laneForm(view, lane) !== 'running') return null;
  // a build phase: its lane line names the step, the build rows its slices
  if (isBuild(lane)) return null;
  const fix = selfFixing(view, lane);
  if (fix) return { tone: 'warn', text: fix.last ? t.now.ciLast : t.now.ciFix(fix.n, fix.m) };
  const plain = (s) => ({ tone: 'plain', text: s });
  const working = list(lane.agents).filter((a) => a.state === 'running');
  // an annotate lane says what it does in its line; with no helper at work there is nothing to add
  if (lane.job === 'annotate' && !working.length) return null;
  if (working.length) return plain(helpersNow(t, lane, working));
  if (lane.push?.ci === 'pending') return plain(t.now.ciWait);
  return plain(lane.step == null ? t.allDone : t.now.step[lane.step] ?? cut(lane.step, 40));
}

// What helpers at work do, in words: the most telling type first (NOW_ORDER), executors counted, any other as a count.
function helpersNow(t, lane, working) {
  const type = NOW_ORDER.find((x) => working.some((a) => a.type === x));
  if (type === 'gsd-executor') return t.now.executors(working.filter((a) => a.type === type).length);
  if (type === 'gsd-planner' && gapPlanning(lane)) return t.now.gapPlan;
  return type ? t.now.agent[type] : t.now.helpers(working.length);
}

// spec §8: an attended phase as its sitting shows it (turbo-run view's lane.sitting: lastAt and agents are the owner's
// session's): { now (its helpers at work in words, else its last action while it works, else null), life (its last
// activity, never a silence: the owner may think or be away), helpers (at work) }. Nothing from a view without sitting
// (an older turbo-run, or a session not known): the stopped lane's would mislead.
function sittingRows(t, view, lane) {
  if (!lane?.sitting || typeof lane.sitting !== 'object') return { now: null, life: null, helpers: [], asks: null };
  const helpers = list(lane.agents).filter((a) => a.state === 'running');
  const now = helpers.length ? helpersNow(t, lane, helpers) : lane.sitting.action ? sittingDoing(t, lane.sitting.action) : null;
  const sign = lastSign(lane);
  const n = Number.isInteger(lane.sitting.questions) ? lane.sitting.questions : 0;
  return { now, life: sign ? t.life(since(t, sign, view.at) ?? '-') : null, helpers, asks: n > 0 ? t.sittingAsks(n, cut(lane.phase, 20)) : null };
}

export const currentAction = (view, lane) => nowOf(textOf(view), view, lane);

// `Now: …`, the first line under a running lane's line.
function nowRow(t, view, lane) {
  const n = nowOf(t, view, lane);
  return n ? text({ wrap: 'wrap' }, text({ bold: true }, `${t.nowHead}: `), text(TONES[n.tone], n.text)) : null;
}

// The /turbo-phase steps in order: lib/phase-progress.mjs STEPS, carried here since the mod imports nothing
// (test/view-model.test.mjs holds the two equal). gates-off and restore are turbo switching GSD's own gates around the
// plans, integrate is a slot lane's merge into main (Stage 4 §7.1; it passes at once outside a slot): listed only while
// the lane is at one.
export const STEPS = Object.freeze(['freshness', 'discuss', 'prologue', 'plan', 'gates-off', 'execute', 'restore', 'fanout', 'fix', 'final-gate', 'uat', 'close', 'integrate']);
const GATE_STEPS = new Set(['gates-off', 'restore', 'integrate']);

// A build phase's steps in order (Stage 6): lib/build.mjs BUILD_STEPS, carried here since the mod imports nothing
// (test/view-build.test.mjs holds the two equal).
export const BUILD_STEPS = Object.freeze(['begin', 'discuss', 'research', 'slice', 'build', 'review', 'verify', 'security', 'uat', 'tests', 'close']);

// The lane's steps, each { step, state: 'done' | 'now' | 'ahead' }, from its step alone (completeStep keeps them in
// order); a step turbo does not know is the only one; none for a phase done or no lane.
export function phaseSteps(lane) {
  if (!lane || lane.status === 'done' || lane.job === 'annotate') return [];
  // #01122: a build phase lists its own steps (v0.8.1 listed none: /turbo-phase's list showed its first step as «now»
  // for ever), by their place against the build step: a gap round goes back to build while later steps' records of
  // the round before may still say done. A step the build skipped (build.skipped) is left out, the current one never.
  if (isBuild(lane)) return withBeside(placed(BUILD_STEPS, lane.build.step, new Set(list(lane.build.skipped))), lane.build);
  return placed(STEPS, lane.step, GATE_STEPS);
}
// steps in order, each done, now or ahead against the current one (null: all done); those in left are left out, the
// current one never
function placed(steps, current, left) {
  const at = current == null ? steps.length : steps.indexOf(current);
  if (at < 0) return [{ step: current, state: 'now' }];
  return steps.map((step, i) => ({ step, state: i < at ? 'done' : i === at ? 'now' : 'ahead' })).filter((s) => s.state === 'now' || !left.has(s.step));
}
// The goal check and the security audit may run beside the review's second look (build.beside, lib/view.mjs buildOf): a
// step ahead whose session is at work is 'beside', one whose report waits for its step 'ready' — never done: the step
// itself has judged nothing yet, and another fix throws both away. None for a build that is over.
function withBeside(steps, build) {
  if (build.over) return steps;
  const at = new Map(list(build.beside).map((b) => [b?.step, b?.running === true ? 'beside' : 'ready']));
  return steps.map((s) => (s.state === 'ahead' && at.has(s.step) ? { ...s, state: at.get(s.step) } : s));
}
// what each of them does now, as the step's own session says it
const besideRows = (t, build) => list(build.beside).filter((b) => b?.running === true).map((b) => [t.buildNoun[b.step] ?? cut(b.step, 40), doingWords(t, b.action ?? null), Number.isFinite(b.elapsedMs) ? t.sessionRuns(fmtDuration(t, b.elapsedMs)) : null].filter(Boolean).join(' · '));
// the review's own card stops the review alone; a lane that is held or gone stops them too
const besideAtWork = (lane, s, halt) => s.state === 'beside' && (!halt || lane.build.owner === true);
// A step of the lane's list in words: a build phase's as a noun of its own (buildNoun), else /turbo-phase's.
const stepsWord = (t, lane, step) => (isBuild(lane) ? t.buildNoun[step] ?? cut(step, 40) : stepWord(t, step));

// v0.13.2: whether the run goes on at all: 'down' (the supervisor halted, crashed or lost its state), 'failing' (its checks
// fail one after the other), else null: also where the owner stopped it, where it finished, and while attend holds it. The
// pane said «state damaged» in red and, under it, «Nothing needed from you now» in green.
function stands(view) {
  const sup = view?.supervisor;
  if (!sup || sup.stoppedByOwner) return null;
  if (sup.damaged || sup.halted) return 'down';
  if (sup.running) return sup.failingSince ? 'failing' : null;
  return sup.finished || list(view.attended).length ? null : 'down';
}

// What comes next (D4): the steps ahead joined with arrows, to the next phase or the end of the run; then when the
// owner is needed, from what turbo knows: the question the phase waits for, or a stop for a decision without one, a
// failure, full mode, the questions that can be answered ahead, the last CI attempt; else nothing needed. null for a
// phase done or no lane.
// { chain, needs: [{ tone, text }] }.
function nextOf(t, view, lane) {
  if (!lane || lane.status === 'done' || lane.job === 'annotate') return null;
  // an attended lane's steps are the stopped lane's: no chain; what it needs is its sitting's
  const attended = attendedLane(view, lane);
  const ahead = attended ? [] : phaseSteps(lane).filter((s) => s.state === 'ahead').map((s) => stepsWord(t, lane, s.step));
  const last = lastPhase(view, lane);
  const questions = shownQuestions(view);
  const held = questions.filter((q) => waitsFor(view, q)).length;
  const needs = [];
  const need = (tone, s) => needs.push({ tone, text: s });
  // an attended lane's record is the stopped session's: the owner is with the phase in their own session
  const own = !attendedLane(view, lane);
  if (held) need('bad', t.need.held);
  else if (own && lane.status === 'needs-owner') need('bad', t.need.decide);
  if (own && lane.status === 'failed') need('bad', t.need.failed);
  if (own && lane.held === 'fullMode') need('bad', t.need.fullMode);
  if (own && lane.halted) need('bad', t.need.halted);
  if (own && lane.prompt?.stands) need('bad', t.need.permission(cut(lane.sessionId ?? '', 64)));
  if (own && gaveUp(view, lane)) need('bad', t.need.stalled(cut(lane.sessionId ?? '', 64)));
  // a stop of the phase says already why nothing goes on
  if (own && !needs.length && stands(view)) need('bad', t.need[stands(view)]);
  if (questions.length > held) need('warn', t.need.ahead(questions.length - held));
  if (selfFixing(view, lane)?.last) need('warn', t.need.ciLast);
  const sitting = attended ? sittingNeed(t, [lane]) : null;
  if (sitting) need('plain', sitting);
  // the view knows no owner-only acceptance items ahead of time: no guess about them here (review r1)
  if (!needs.length) need('ok', t.need.none);
  // #01122 look: a build phase's chain ends with the next phase by its number when the scheduler named it
  const after = isBuild(lane) && view?.next?.phase != null && String(view.next.phase) !== String(lane.phase) ? t.phaseOnly(cut(view.next.phase, 20)) : t.nextPhase;
  return { chain: attended ? null : [...ahead, last ? t.runEnd : after].join(' → '), needs };
}

export const whatNext = (view, lane) => nextOf(textOf(view), view, lane);

// The run ends after this phase: it is the range's last, or the only one of the run still open (supervisor.json
// remaining: the unfinished phases in the run's scope and the lanes' phases, as the supervisor last read them; absent in
// an older view, and empty, with no lane, says nothing).
function lastPhase(view, lane) {
  const id = String(lane.phase);
  if (view?.range?.to != null && String(view.range.to) === id) return true;
  return Array.isArray(view?.remaining) && view.remaining.length > 0 && view.remaining.every((p) => String(p) === id);
}

// Several lanes (Stage 4 D7): when the owner is needed, across every lane. No chain of steps of its own: the run's one
// phase lane brings its (nextSection); of two or more each shows its steps under its line, and the summary line names
// the next phase.
function nextOfRun(t, view) {
  const lanes = list(view?.lanes).filter((l) => !attendedLane(view, l));
  const questions = shownQuestions(view);
  const held = questions.filter((q) => waitsFor(view, q)).length;
  const needs = [];
  const need = (tone, s) => needs.push({ tone, text: s });
  if (held) need('bad', t.need.held);
  else if (lanes.some((l) => l.status === 'needs-owner')) need('bad', t.need.decide);
  if (lanes.some((l) => l.status === 'failed')) need('bad', t.need.failed);
  if (lanes.some((l) => l.held === 'fullMode')) need('bad', t.need.fullMode);
  if (lanes.some((l) => l.halted)) need('bad', t.need.halted);
  const asks = lanes.find((l) => l.prompt?.stands);
  if (asks) need('bad', t.need.permission(cut(asks.sessionId ?? '', 64)));
  const stalled = lanes.find((l) => gaveUp(view, l));
  if (stalled) need('bad', t.need.stalled(cut(stalled.sessionId ?? '', 64)));
  if (!needs.length && stands(view)) need('bad', t.need[stands(view)]);
  if (questions.length > held) need('warn', t.need.ahead(questions.length - held));
  if (lanes.some((l) => selfFixing(view, l)?.last)) need('warn', t.need.ciLast);
  const sitting = sittingNeed(t, list(view?.lanes).filter((l) => attendedLane(view, l)));
  if (sitting) need('plain', sitting);
  if (!needs.length) need('ok', t.need.none);
  return { chain: null, needs };
}

function nextSection(t, view) {
  const [lane = null, ...others] = list(view.lanes);
  // the run's one phase lane beside a prep or the markup: its chain, as alone; the needs are the run's
  const n = others.length ? { ...nextOfRun(t, view), chain: nextOf(t, view, mainLane(view))?.chain ?? null } : lane?.job === 'prep' ? nextOfRun(t, view) : nextOf(t, view, lane);
  if (!n) return null;
  return box({ flexDirection: 'column', marginTop: 1 }, text({ bold: true }, t.nextHead),
    box({ flexDirection: 'column', paddingLeft: 2 }, n.chain ? text({ wrap: 'wrap' }, n.chain) : null, n.needs.map((x) => text(toned(x.tone, { wrap: 'wrap' }), x.text))));
}

// How the lane's step reads in its steps: null while it goes on (it runs, it is attended, or the supervisor merges it:
// F4, unless its merge waits for an answer of the owner's), else where it stopped: 'bad' (a stop, a failure, full mode, a lane halted alone), 'warn' (paused, held).
const MERGING = new Set(['ready', 'prepped', 'annotated']);
function stepHalt(view, lane) {
  if (attendedLane(view, lane)) return null;
  // #01122: a build's lane reads as running while its step waits for the owner's card (the build asks with
  // keepRunning: red, as a stop for an answer) and while its runner is gone with no lane record (dead: amber, as held)
  if (laneForm(view, lane) === 'running') return isBuild(lane) ? (lane.build.owner === true ? 'bad' : lane.build.over === 'dead' ? 'warn' : null) : null;
  const asks = shownQuestions(view).some((q) => String(q?.phase ?? '') === String(lane.phase));
  if (MERGING.has(lane.status) && lane.closeOwed !== true && !lane.halted && lane.held !== 'fullMode' && view?.supervisor?.running && !asks) return null;
  return STOPPED.has(lane.status) || lane.held === 'fullMode' || lane.halted ? 'bad' : 'warn';
}

// The run's one phase lane: the only lane of a phase, any other lane a prep or the markup; null with none, or with two
// or more.
function mainLane(view) {
  const own = list(view?.lanes).filter((l) => (l.job ?? 'phase') === 'phase');
  return own.length === 1 ? own[0] : null;
}

// The steps a lane shows: none for a prep or the markup, nor for an attended lane (its step is the stopped lane's; its
// sitting says what it does).
const shownSteps = (view, lane) => ((lane?.job ?? 'phase') !== 'phase' || attendedLane(view, lane) ? [] : phaseSteps(lane));

// A step: done ✓ dim, now ▶ bold (where a stopped phase stopped: ■, red; paused or held: amber), ahead · dim. brief: the
// mark alone says now or stopped.
function stepMark(t, lane, s, halt, brief = false) {
  const word = stepsWord(t, lane, s.step);
  if (s.state === 'done') return text({}, text(TONES.ok, '✓'), text(TONES.dim, ` ${word}`));
  if (besideAtWork(lane, s, halt)) return text({}, `▶ ${brief ? word : t.stepBeside(word)}`);
  if (s.state === 'ready' && !brief) return text(TONES.dim, `· ${t.stepReady(word)}`);
  if (s.state !== 'now') return text(TONES.dim, `· ${word}`);
  return halt ? text(toned(halt, { bold: true }), `■ ${brief ? word : t.stepStopped(word)}`) : text({ bold: true }, `▶ ${brief ? word : t.stepNow(word)}`);
}

// The phase's steps (D5), one a row: of the only lane, or of the run's one phase lane, then with the phase in the heading.
function stepsSection(t, view) {
  const lane = mainLane(view);
  const steps = shownSteps(view, lane);
  if (!steps.length) return null;
  const halt = stepHalt(view, lane);
  const head = list(view.lanes).length > 1 ? t.stepsOf(cut(lane.phase, 20)) : t.stepsHead;
  return box({ flexDirection: 'column', marginTop: 1 }, text({ bold: true }, head), box({ flexDirection: 'column', paddingLeft: 2 }, steps.map((s) => stepMark(t, lane, s, halt))));
}

// Two or more phase lanes: the same steps on one line under the lane's; a narrow pane wraps it between two steps. null
// where the list has none.
function stepsLine(t, view, lane) {
  const steps = shownSteps(view, lane);
  const halt = stepHalt(view, lane);
  return steps.length ? box({ flexDirection: 'row', columnGap: 2, flexWrap: 'wrap', paddingLeft: 2 }, steps.map((s) => stepMark(t, lane, s, halt, true))) : null;
}

// The latest commits by kind (D3): a subject is the project's own text and jargon, so the pane counts them by their
// conventional-commit type, the largest count first, and says how long ago the last one was. { kinds, last } or null.
const KINDS = ['feat', 'fix', 'refactor', 'test', 'docs', 'other'];
const kindOf = (subject) => {
  const k = /^([A-Za-z]+)(?:\([^)]*\))?!?:/.exec(clean(subject).trim())?.[1].toLowerCase();
  return KINDS.includes(k) ? k : 'other';
};
function commitsOf(t, view) {
  const commits = list(view?.commits);
  if (!commits.length) return null;
  const counts = new Map();
  for (const c of commits) {
    const k = kindOf(c?.subject);
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  const kinds = [...counts].sort((a, b) => b[1] - a[1] || KINDS.indexOf(a[0]) - KINDS.indexOf(b[0])).map(([k, n]) => t.kind[k](n)).join(', ');
  const ago = agoText(t, commits[0]?.at, view.at);
  return { kinds, last: ago ? t.lastAgo(ago) : null };
}

export const commitSummary = (view) => commitsOf(textOf(view), view);

function changesSection(t, view) {
  const c = commitsOf(t, view);
  return c ? box({ marginTop: 1 }, text({ wrap: 'truncate-end' }, text({ bold: true }, t.changes), ` ${c.kinds}`, c.last ? text(TONES.dim, ` · ${c.last}`) : null)) : null;
}

// v0.4.0: away mode (turbo-run away --set) and the answers turbo took itself while the owner was away, each with the
// command that takes it back (lib/view.mjs formatView prints the same lines).
function awaySection(t, view) {
  const auto = list(view.autoAnswered);
  if (!view.away && !auto.length) return null;
  return box({ flexDirection: 'column', marginTop: 1 },
    view.away ? text(TONES.warn, t.awayOn) : null,
    auto.length ? text(toned('warn', { bold: true }), t.autoHead(auto.length)) : null,
    auto.length ? box({ flexDirection: 'column', paddingLeft: 2 }, auto.flatMap((a) => [
      text({ wrap: 'wrap' }, `${cut(a?.question ?? '', QUESTION_MAX)} → ${cut(a?.option ?? '', LABEL_MAX)}`),
      text(TONES.dim, `  ${t.undo}: ${cut(t.undoHow ?? a?.undo ?? '', 200)}`),
    ])) : null);
}

// The pane: the verdict and the run (what each phase does now under it), the questions waiting for the owner (the ones
// the phase waits for first), what comes next and when the owner is needed, the phase's steps, the latest commits by
// kind, the supervisor and a newer turbo, in sections a blank line apart. error is why the last refresh failed; the last
// good view stays below it. field is the Other… field (NO_FIELD, openField). columns is the pane's width, when known.
export function render(view, { error = null, field = NO_FIELD, columns = null } = {}) {
  const t = textOf(view);
  const parts = [];
  if (error) parts.push(text(toned('bad', { wrap: 'truncate-end' }), `⚠️ ${t.failed}: ${errorWords(view, cut(error, 200))}`));
  if (!view) return box({ flexDirection: 'column' }, parts.length ? parts : [text(TONES.dim, t.loading)]);
  parts.push(runSection(t, view, verdictOf(t, view), columns));
  const questions = [...shownQuestions(view)].sort((a, b) => waitsFor(view, b) - waitsFor(view, a));
  if (questions.length) parts.push(box({ flexDirection: 'column', marginTop: 1 }, text(toned('warn', { bold: true }), t.askHead(questions.length)), questions.map((q) => questionCard(t, view, q, field))));
  parts.push(awaySection(t, view));
  parts.push(nextSection(t, view), stepsSection(t, view), changesSection(t, view));
  if (view.supervisor) {
    const range = view.range ? t.phases(cut(view.range.from ?? '…', 20), cut(view.range.to ?? '…', 20)) : null;
    parts.push(box({ marginTop: 1 }, text(toned('dim', { wrap: 'truncate-end' }), [supWord(t, view), range].filter(Boolean).join(' · '))));
  }
  // last, so it pushes nothing out of sight; wrapped, so a narrow pane never cuts its command off. turbo-run view words
  // it in the view's language (lib/update.mjs updateNotice)
  if (view.update) parts.push(box({ marginTop: 1 }, text(toned('dim', { wrap: 'wrap' }), view.update)));
  return box({ flexDirection: 'column' }, parts.filter(Boolean));
}

// A Text node's text: its strings and those of the Text nodes inside it, in order.
export const spanText = (node) => (typeof node === 'string' ? node : list(node?.children).map(spanText).join(''));

// The pane as plain lines (the visual check's checklist, the tests): a Text is one line, a row of controls one line
// of [labels], a Box's top margin blank lines and its padding an indent, a border │.
export function paneLines(node) {
  if (typeof node === 'string') return [node];
  const p = node.props ?? {};
  if (node.type === 'Text') return [spanText(node)];
  if (node.type === 'Button') return [`[${p.label}]`];
  if (node.type === 'Input') return [`[${p.label}: ${p.value ?? ''}]`];
  const kids = list(node.children);
  const pad = `${p.borderStyle ? '│' : ''}${' '.repeat(p.paddingLeft ?? p.paddingX ?? p.padding ?? 0)}`;
  const body = p.flexDirection === 'row' ? [kids.flatMap(paneLines).join(' '.repeat(p.columnGap ?? 1))] : kids.flatMap(paneLines);
  return [...Array(p.marginTop ?? 0).fill(''), ...body.map((l) => (l ? pad + l : l))];
}

// The push marks of a lane: a push that did not go out, and the CI state of the last push (S2 keeps the two apart, so
// a refused request beside a red CI run shows both); ci false leaves the CI state out. #01123: a push the network cut
// short, which turbo tries again by itself (push.retry), is no ✗ until the owner was told.
function pushMarks(t, push, ci = true) {
  const failed = push && push.outcome !== 'pushed' && !(push.retry && typeof push.retry === 'object' && push.retry.told !== true);
  return push ? [failed ? t.pushFailed : null, ci ? CI_MARK[push.ci] ?? null : null].filter(Boolean) : [];
}

// The one line above the prompt: turbo, each phase (running: its step and plans done, `5/9`; otherwise what happened),
// the verdict, the questions waiting and the CI mark (`turbo · фаза 32: выполняются планы 5/9 · ❓ 1 вопрос ждёт вас ·
// CI ✓`), or null when the project has no turbo run and no open question. bandStyle is its colour, the verdict's.
export function bandLine(view, { error = null, paneWaiting = false } = {}) {
  if (error) return `turbo · ⚠️ ${errorWords(view, cut(error, 100))}`;
  const questions = shownQuestions(view);
  if (!view || (!view.supervisor && !questions.length)) return null;
  const t = textOf(view);
  const v = verdictOf(t, view);
  const lanes = list(view.lanes);
  const states = lanes.map((l) => (laneForm(view, l) === 'state' ? laneState(t, view, l, questions.length) : null));
  const lanePart = (l, i) => {
    const p = l.job === 'annotate' ? null : cut(l.phase, 20);
    const who = p === null ? t.lane(slotOf(l) ?? '–') : t.phaseOnly(p);
    if (states[i]) return `${who} ${states[i].text}`;
    if (laneForm(view, l) === 'held') return `${who} ${t.stoppedShort}`;
    if (p === null) return `${who}: ${t.job.annotate}`;
    return `${t.bandPhase(p, stepText(t, l))}${l.plans?.total > 0 ? ` ${l.plans.done}/${l.plans.total}` : ''}`;
  };
  // Stage 4 (D8): past two lanes the band counts them, so it stays one line
  const many = lanes.length > 2;
  const parts = ['turbo', ...(many ? [t.lanesCount(lanes.length)] : lanes.map(lanePart))];
  if (v.kind !== 'answer' && (many || !states.some((s) => s?.kind === v.kind))) parts.push(v.text);
  if (questions.length) parts.push(t.waiting(questions.length));
  // a red CI verdict says it in words already
  parts.push(...(lanes.map((l) => pushMarks(t, l.push, v.kind !== 'ciRed' && v.kind !== 'ciFixing')).find((m) => m.length) ?? []));
  // the pane waits undrawn (opened by the mod in a terminal under the host's floor): how to open it
  if (paneWaiting) parts.push(t.paneHint);
  return clean(parts.join(' · '));
}

export const bandStyle = (view, { error = null } = {}) => ({ ...TONES[error ? 'bad' : verdictOf(textOf(view), view).tone] });

// What the toasts remember of each lane between reads: { [phase]: { status, red } }, red the sha of the red CI run
// already toasted. A lane that left the view stays, with status 'gone'.
const redOf = (lane) => (lane.push?.ci === 'red' ? lane.push.sha ?? '' : null);
// Stage 4 (D9): only phase lanes raise toasts (a view from v0.3 has no job: a phase lane); prep and annotate lanes never
// say a phase is done. slot: the lane's slot (null in the main checkout), for when it leaves.
const phaseLanes = (view) => list(view?.lanes).filter((l) => (l.job ?? 'phase') === 'phase' && l.phase != null);
const lanesSeen = (view) => Object.fromEntries(phaseLanes(view).map((l) => [String(l.phase), { status: l.status, red: redOf(l), slot: slotOf(l) }]));
// A phase lane in a slot ends its turn with lane-status ready and stays while it is merged into main; it leaves done
// only after that (L1's DONE_STATUSES.phase). One released while it ran (failed, abandoned) leaves without it.
const DONE_BEFORE_LEAVING = new Set(['ready', 'done']);

// Toasts for what changed between two views, against seen (the lanes as last seen, kept by the caller across reads;
// prev's lanes when not given): a new question, a phase done, red CI (whether the phase fixes it itself), a lane that
// stopped (needs-owner, failed) or a halted supervisor. A lane the same supervisor cleared without halting is a phase
// done (the supervisor clears a lane only when its phase is done, then takes the next one or finishes); a lane that
// arrives already done or stopped says so. The first view of a session (prev null) shows none. Returns
// { toasts, seen } (seen after next).
export function diffViews(prev, next, seen = lanesSeen(prev)) {
  if (!next) return { toasts: [], seen };
  if (!prev) return { toasts: [], seen: { ...seen, ...lanesSeen(next) } };
  const t = textOf(next);
  const out = [];
  const asked = new Set(shownQuestions(prev).map(cardKey));
  const fresh = shownQuestions(next).filter((q) => !asked.has(cardKey(q)));
  const asks = (q) => cut(q.question || q.header || '', 80);
  if (fresh.length === 1) out.push(fresh[0].phase === 'annotate' ? t.newMarkupQuestion(asks(fresh[0])) : t.newQuestion(cut(fresh[0].phase ?? '', 20), asks(fresh[0])));
  else if (fresh.length > 1) out.push(t.newQuestions(fresh.length));
  const after = { ...seen };
  const lanes = phaseLanes(next);
  const sup = next.supervisor;
  const cleared = Boolean(sup && !sup.halted && (sup.finished || (sup.pid != null && sup.pid === prev.supervisor?.pid)));
  for (const [phase, last] of Object.entries(seen)) {
    if (last.status === 'gone' || lanes.some((l) => String(l.phase) === phase)) continue;
    if (cleared && last.status !== 'done' && (!last.slot || DONE_BEFORE_LEAVING.has(last.status))) out.push(t.phaseDone(phase));
    after[phase] = { ...last, status: 'gone' };
  }
  for (const n of lanes) {
    const phase = String(n.phase);
    const last = seen[phase] ?? { status: null, red: null };
    if (n.status === 'done' && last.status !== 'done') out.push(t.phaseDone(phase));
    // an attended phase's lane record is its stopped session's: the owner is with the phase in their own session
    if (STOPPED.has(n.status) && n.status !== last.status && !attendedLane(next, n)) out.push((n.status === 'failed' ? t.laneFailed : t.laneNeedsOwner)(phase, cut(whyOf(t, n), 80)));
    const red = redOf(n);
    if (red !== null && red !== last.red) out.push(t.ciRed(phase, sup?.running ? ciFixing(n) : null, shownQuestions(next).length));
    after[phase] = { status: n.status, red, slot: slotOf(n) };
  }
  if (!prev.supervisor?.halted && sup?.halted) out.push(t.halted);
  return { toasts: out.map((s) => cut(s, 300)), seen: after };
}

export const toastsFor = (prev, next, seen) => diffViews(prev, next, seen).toasts;

// The mod's own errors in the view's language; one it does not know stays as it came, after the words around it.
const ERRORS_RU = [
  [/^node not found in PATH$/, () => 'node не найден в PATH'],
  [/^turbo-run not found at (.+)$/, (m) => `turbo-run не найден: ${m[1]}`],
  [/^no \.planning\/turbo\/ in this directory or above it$/, () => 'ни здесь, ни выше нет .planning/turbo/'],
  [/^cannot find turbo-run: /, () => 'turbo-run не найден: не задан ни CLAUDE_CONFIG_DIR, ни домашний каталог'],
  [/^turbo-run view --json printed no JSON$/, () => 'turbo-run view --json вывел не JSON'],
];
export function errorWords(view, why) {
  const s = String(why ?? '');
  if (view?.ui?.lang !== 'ru') return s;
  for (const [re, say] of ERRORS_RU) {
    const m = re.exec(s);
    if (m) return say(m);
  }
  return s;
}

// The toast for an answer that never reached turbo-run (no turbo-run, no node, no project).
export const notSentToast = (view, why) => textOf(view).notSent(errorWords(view, why));

// S1's refusals (lib/answers.mjs, lib/cli-phase.mjs) in words; one this mod does not know stays as turbo-run said it.
function refusalWords(t, why) {
  const long = /longer than (\d+) characters/.exec(why);
  if (/secret/.test(why)) return t.refusal.secret;
  if (long) return t.refusal.tooLong(long[1]);
  if (/answer is empty/.test(why)) return t.refusal.empty;
  if (/^no question /.test(why)) return t.refusal.gone;
  if (/has no option/.test(why)) return t.refusal.noOption;
  if (/takes one of its options only/.test(why)) return t.refusal.optionsOnly;
  if (/is a live sitting\b/.test(why)) return t.refusal.sitting(/\battend (\S+) in a new\b/.exec(why)?.[1] ?? '');
  if (/lane never answers/.test(why)) return t.refusal.lane;
  return why;
}

// turbo-run answer's line for exit 3: the first answer, its channel and time. The answer may be own words with line
// breaks (describeAnswer cuts it, newlines kept), so the whole output is read as one line and the channel and time are
// taken from its end.
// (lib/answers.mjs CHANNELS, held equal by test/view-model.test.mjs)
const ALREADY = /^already answered: (.*), (session|pane|telegram|agent|standing-rule|auto), (\S+)$/;
const NOT_COMMITTED = / · not committed: (.*)$/;

// The toast after `turbo-run answer` exits, from S1's exit code (0 recorded, 3 already answered, 4 changed since it
// was shown, 1 refused, 2 usage) and what the pane sent (sent: the option's label or the own words), in the view's
// language with the local time (nowMs, the press; exit 3 reads the first answer's time from turbo-run's line). Never
// the question's internal id or the channel's code name. An answer recorded but not committed says so.
export function answerToast(view, { code, stdout = '', stderr = '', sent = '', nowMs = NaN }) {
  const t = textOf(view);
  const offset = view?.ui?.utcOffsetMinutes;
  const joined = (s) => clean(s).trim().replace(/\s*\n\s*/g, ' ');
  const line = joined(stdout) || joined(stderr);
  const parked = /^parked phase (\S+?)(?: \(already\))?:/.exec(line);
  if (code === 0 && parked) return cut(t.parkedToast(parked[1]), 300);
  if (code === 0) return cut(t.answered(cut(sent, 60), clockText(nowMs, offset), cut(NOT_COMMITTED.exec(line)?.[1] ?? '', 80)), 300);
  if (code === 3) {
    const m = ALREADY.exec(line);
    return clean(m ? t.already(cut(m[1], 60), t.channel[m[2]], clockText(Date.parse(m[3]), offset)) : t.already('', null, null));
  }
  if (code === 4) return t.changed;
  if (code === 1 && line) return cut(t.refused(refusalWords(t, line.replace(/^refused: /, ''))), 300);
  return code === 2 ? t.usage : t.exited(code);
}

// The view object from `turbo-run view --json` output; throws a one-line Error for anything else.
export function parseView(stdout) {
  let v;
  try {
    v = JSON.parse(String(stdout));
  } catch {
    throw new Error('turbo-run view --json printed no JSON');
  }
  if (!v || typeof v !== 'object' || !Array.isArray(v.lanes) || !Array.isArray(v.questions) || !Array.isArray(v.commits)) throw new Error('turbo-run view --json printed an object this mod cannot read');
  if (v.v !== 1) throw new Error(`turbo-run view --json is v${v.v}; this mod reads v1: run node install.mjs again`);
  return v;
}

// Milliseconds between two reads: view.refresh_seconds (ui.refreshSeconds in the view, 1–60, else 3) while a
// surface is attached, else at least BACKGROUND_MS.
export function refreshMs(view, foreground) {
  const n = Number(view?.ui?.refreshSeconds);
  const ms = (Number.isInteger(n) && n >= 1 && n <= 60 ? n : DEFAULT_REFRESH_SECONDS) * 1000;
  return foreground ? ms : Math.max(BACKGROUND_MS, ms);
}

// The mod opens the pane by itself only while there is something live to watch: the supervisor runs, a question is
// open, or a lane is open (a crash or a reboot leaves its lanes recorded with no supervisor: the pane says so), or the
// supervisor's state is damaged (a crash cut its write short: the pane says what to do) in a run the owner did not stop. A run
// the owner stopped (turbo-run stop) opens it only for a question. Claude Code places such a pane from 144 columns (110
// once the person opened it), and /turbo-view or the owner's next prompt (register.mjs askAgain) opens it at any width.
const laneOpen = (lane) => lane?.status !== 'done';
export const shouldAutoOpen = (view) => Boolean(view?.supervisor?.running || (view?.supervisor?.damaged && !view.supervisor.stoppedByOwner) || shownQuestions(view).length || (!view?.supervisor?.stoppedByOwner && list(view?.lanes).some(laneOpen)));

// The argv of S1's single answer arbiter (spec §5.3) for a press in the pane: option is the 1-based option number,
// text a free answer, passed as one argument (no shell); --rev is always the revision the pane drew, so an answer to
// a question that changed since records nothing (exit 4). node is the absolute node the mod found (nodeCandidates);
// root is the project, named with --project before anything else; a free text comes last, after every real flag, so
// a text that reads like a flag (--project, --by, --rev) is never taken for one.
export function answerArgv({ node, turboRun, root, question, option = null, text = null }) {
  const head = [node, turboRun, 'answer', '--project', root, String(question.phase), String(question.id)];
  const tail = ['--by', 'pane', '--rev', String(question.rev)];
  return text !== null ? [...head, ...tail, '--text', String(text)] : [...head, '--option', String(option), ...tail];
}

// The argv of the view read: the project is named, never taken from the working directory. --watchdog: the read on
// the clock also tells the owner once when the supervisor died without a word (lib/watchdog.mjs).
export const viewArgv = ({ node, turboRun, root }) => [node, turboRun, 'view', '--project', root, '--json', '--watchdog'];
// v0.10.0: the brief a session start hands to the model (turbo-run brief --session-start prints it, or nothing in
// turbo's own sessions, where turbo does not run, when it is turned off and on any failure)
export const briefArgv = ({ node, turboRun, root }) => [node, turboRun, 'brief', '--session-start', '--project', root];
// The classic SessionStart result with the page added after what other hooks gave; nothing printed: as it was. A form feed
// parts it into strings of their own (lib/brief.mjs PAGE_BREAK): Claude Code keeps 10,000 characters of each.
export function withBrief(result, out) {
  const pages = (typeof out === 'string' ? out : '').split('\f').map((p) => p.trim()).filter(Boolean);
  if (!pages.length) return result;
  const r = result && typeof result === 'object' ? result : {};
  return { ...r, additionalContext: [...(Array.isArray(r.additionalContext) ? r.additionalContext : []), ...pages] };
}

// The directory turbo-run runs in: its install directory (<dir>/bin/turbo-run.mjs → <dir>), never the project, where
// a node version manager (Volta, asdf, mise) would follow the project's pin. A network share keeps its //server/share
// prefix and an extended-length path (\\?\C:\…, \\?\UNC\server\share\…) is read as the plain one, as ancestorDirs
// does. null for a bare file name or a server without a share.
export function turboDir(bin) {
  const p = String(bin).replace(/\\/g, '/').replace(/^\/\/\?\/UNC\//i, '//').replace(/^\/\/\?\//, '');
  const unc = /^\/\/[^/]/.test(p);
  const parts = (unc ? p.slice(2) : p).split(/\/+/);
  if (parts.length <= 2) return null;
  const dir = parts.slice(0, -2);
  if (unc) return dir.length >= 2 ? `//${dir.join('/')}` : null;
  return dir.join('/') || '/';
}

// A Windows path: a drive (C:\, c:/) or a network share (\\server\share).
export const isWindowsPath = (p) => /^[A-Za-z]:[\\/]|^[\\/]{2}[^\\/]/.test(String(p ?? ''));

// Where node may be, in PATH order: node.exe (Windows) or node in each absolute PATH directory. A bare `node` is
// looked up in the child's working directory (the project) first on Windows, and an empty or relative PATH entry
// names the working directory too, so neither is ever used: a node placed in a project never runs.
export function nodeCandidates({ pathVar, windows }) {
  const out = [];
  for (const entry of String(pathVar ?? '').split(windows ? ';' : ':')) {
    const dir = entry.trim().replace(/^"(.*)"$/, '$1');
    if (!(windows ? isWindowsPath(dir) : dir.startsWith('/'))) continue;
    const file = joinPath(dir, windows ? 'node.exe' : 'node');
    if (!out.includes(file)) out.push(file);
  }
  return out;
}

// The "Other…" field: { inputFor (the card whose field is open, as drawn: shownKey, so a question that changed closes
// it), draft (what is typed), draftFor (its card: cardKey, so the draft outlives the change) }.
export const NO_FIELD = Object.freeze({ inputFor: null, draft: '', draftFor: null });

// Opens the field of a card's question ({ id, phase, rev }, as its controls carry it), with the text typed for it before (kept after a changed question), else empty.
export const openField = (field, q) => ({ inputFor: shownKey(q), draft: field.draftFor === cardKey(q) ? field.draft : '', draftFor: cardKey(q) });

// After `turbo-run answer` exits (S1's codes): 0 answered and 3 already answered close the field and drop its
// draft; 4 (the question changed since it was drawn) closes it and keeps the draft; 1 refused and 2 usage leave
// both, so the owner can rephrase.
export function afterAnswer(field, q, code) {
  const settled = code === 0 || code === 3;
  const drop = settled && field.draftFor === cardKey(q);
  return {
    inputFor: field.inputFor === shownKey(q) && (settled || code === 4) ? null : field.inputFor,
    draft: drop ? '' : field.draft,
    draftFor: drop ? null : field.draftFor,
  };
}

// A draft lives as long as its question is open in the view.
export function keepDraft(field, view) {
  if (field.draftFor === null || shownQuestions(view).some((q) => cardKey(q) === field.draftFor)) return field;
  return { inputFor: field.inputFor?.startsWith(`${field.draftFor}:`) ? null : field.inputFor, draft: '', draftFor: null };
}

// Joins with "/", which Windows accepts too; a trailing separator of dir is dropped (C:\ → C:/x, / → /x).
export const joinPath = (dir, ...parts) => [String(dir).replace(/[\\/]+$/, ''), ...parts].join('/');

// dir and every directory above it, nearest first, with "/" separators (C:/a/b → C:/a/b, C:/a, C:/). A network
// directory stops at its share (//server/share/a → //server/share/a, //server/share): its root is never the current
// drive's. Extended-length prefixes (\\?\C:\…, \\?\UNC\server\share\…) are read as the plain path.
export function ancestorDirs(dir) {
  const p = String(dir).replace(/\\/g, '/').replace(/^\/\/\?\/UNC\//i, '//').replace(/^\/\/\?\//, '').replace(/\/+$/, '');
  if (p.startsWith('//')) {
    const share = /^\/\/[^/]+\/[^/]+/.exec(p)?.[0];
    if (!share) return [];
    const rest = p.slice(share.length).split('/').filter(Boolean);
    return rest.map((_, i) => [share, ...rest.slice(0, rest.length - i)].join('/')).concat(share);
  }
  const parts = p.split('/');
  const out = [];
  for (let i = parts.length; i > 0; i--) {
    const d = parts.slice(0, i).join('/');
    const full = d === '' ? '/' : /^[A-Za-z]:$/.test(d) ? `${d}/` : d;
    if (!out.includes(full)) out.push(full);
  }
  return out;
}

// turbo-run.mjs as install.mjs places it: ${CLAUDE_CONFIG_DIR:-<home>/.claude}/turbo/bin/turbo-run.mjs. bin
// (TURBO_VIEW_BIN) overrides it for development and the visual check; null when no directory is known.
export function turboRunPath({ bin = null, configDir = null, home = null }) {
  if (bin) return bin;
  const base = configDir || (home ? joinPath(home, '.claude') : null);
  return base ? joinPath(base, 'turbo', 'bin', 'turbo-run.mjs') : null;
}
