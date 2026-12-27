import { overlay, withoutCommands } from './lead.mjs';
import { clean } from './view.mjs';

const ACCOUNT_WAITS = {
  en: {
    auth: { title: 'Claude Code is signed out', body: 'The login of your account expired: run /login in Claude Code.' },
    payment: { title: 'your Claude account', body: 'Claude Code cannot work for your account: its payment or credit has to be settled.' },
    limit: { title: "the account's usage limit", body: 'Claude Code named no time at which the limit resets. When it is one you can raise (a spend limit, extra usage), raise it in your account.' },
    network: { title: 'the network', body: 'This computer cannot reach the API: check its internet connection, its DNS and its proxy.', again: 'turbo goes on by itself once it can' },
  },
  ru: {
    auth: { title: 'Claude Code вышел из аккаунта', body: 'Истёк вход в аккаунт: выполните /login в Claude Code.' },
    payment: { title: 'ваш аккаунт Claude', body: 'Claude Code не может работать с вашим аккаунтом: нужно уладить вопрос с оплатой или пополнить счёт.' },
    limit: { title: 'лимит подписки', body: 'Claude Code не назвал время, когда лимит сбросится. Если это лимит, который можно поднять самому (лимит трат, дополнительное использование), поднимите его в аккаунте.' },
    network: { title: 'сеть', body: 'Этот компьютер не может связаться с API: проверьте интернет, DNS и прокси.', again: 'turbo продолжит сам, как только связь появится' },
  },
};
const accountWait = (lang, v) => ACCOUNT_WAITS[lang][v('kind')] ?? ACCOUNT_WAITS[lang].limit;
const waitsOn = (lang, v) => {
  const w = accountWait(lang, v);
  return `${w.body} ${w.again ?? (lang === 'ru' ? 'turbo сам пробует снова каждый час' : 'turbo tries again every hour by itself')}`;
};

// (laneNetwork) on what the phase stopped, and what goes on.
const lostOn = (lang, v) => (lang === 'ru'
  ? `Последняя ошибка: ${sentence(v('error'))} ${v('slot') ? 'Остальные полосы продолжают работу.' : 'Супервизор остановился.'} Сделанное сохранено, и turbo больше не будит эту сессию.`
  : `Its last error: ${sentence(v('error'))} ${v('slot') ? 'The other lanes go on.' : 'The supervisor stopped.'} The work done so far is kept, and turbo wakes the session no more.`);

// The kind of a command that asks for a permission (lanePermission), '' when nothing is known of it.
const KIND = {
  en: (kind) => (kind ? ` (${kind === 'delete' ? 'a delete' : kind})` : ''),
  ru: (kind) => (kind ? ` (${kind === 'delete' ? 'удаление файлов' : kind})` : ''),
};

// The owner's notifications (desktop and Telegram), in the config's language, in the turbo-view pane's plain words
// (mod/hooks/view-model.mjs): `Phase 32 done`, `Phase 32 stopped — needs your answer`, `Phase 32 stopped by a failure`.
// A session id shows only inside the command that needs it (claude attach <id>); commands, paths and the owner's or the
// plan's text stay as written. Each text is a string with {name} holes, or a function of the variables in words (v).
const M = {
  en: {
    // a reason (no question card says it): the title frames it, the body is the reason itself
    laneNeedsOwner: [(v) => (v('reason') ? `Phase ${v('phase')} waits for you` : `Phase ${v('phase')} stopped — needs your answer`), (v) => [v('reason') && `${v('reason')}.`, 'Details: /turbo-autonomous status'].filter(Boolean).join(' ')],
    // what turbo did before telling the owner: it woke the silent session, and no answer came
    laneStalled: ['Phase {phase} is silent — waking it did not help', 'Its session has written nothing for {minutes} min; turbo woke it, attempts: {wakes}, and no answer came. To look inside: claude attach {id}. To restart the phase: /turbo-autonomous resume {phase}'],
    questionsReady: ['Phase {phase}: needs your answer ({n})', (v) => `${sentence(v('list'))} To answer: /turbo-autonomous answer`],
    laneDowngraded: ['Phase {phase} waits: its final checks need full mode', "GSD marked phase {phase} complete before turbo ran its quality checks and acceptance, and doctor now reports safe mode, which cannot run them. Fix what {turboRun} doctor reports, then run: /turbo-autonomous resume {phase}. Or run turbo-phase's steps restore, fanout, fix, final-gate and uat yourself, then: {turboRun} lane-status {phase} done"],
    ownerChecklist: ['Phase {phase}: a checklist for you', '{n} check(s) on the live system to do when convenient; the phase goes on meanwhile. The list: {file}'],
    // #42: the phase base is red in named tests (lib/build.mjs tellBaseRed), told once: the phase's full run excuses none.
    // names: the first of them, more: how many more; slot: the build runs in a lane slot (lanes.env applies there only,
    // and a change of the slot's config is committed in it)
    baseRedAhead: [(v) => (v('n') === '1' ? `Phase ${v('phase')}: a test red before it started` : `Phase ${v('phase')}: ${v('n')} tests red before it started`), (v) => {
      const one = v('n') === '1';
      const more = Number(v('more')) > 0 ? ` and ${v('more')} more` : '';
      return [
        one ? `Its merges excuse it (${v('names')}), but its full test run at the end does not, so as the test stands that run cannot be green and the phase will stop there.` : `Its merges excuse them (${v('names')}${more}), but its full test run at the end excuses none of them, so as the tests stand that run cannot be green and the phase will stop there.`,
        'The phase goes on meanwhile.',
        `Give ${one ? 'the test what it needs' : 'the tests what they need'} on this machine (lanes.preflight starts ${one ? 'its' : 'their'} services${v('slot') ? `, lanes.env sets ${one ? 'its' : 'their'} values` : ''}) or set a test.full that can be green, in ${v('config')}.`,
        ...(v('slot') ? ['This phase runs in a lane slot: commit the change there, since the close step does not take in the main branch over an uncommitted change.'] : []),
        ...(v('log') ? [`The base run's log: ${v('log')}`] : []),
      ].join(' ');
    }],
    laneBlocked: ['Phase {phase} is waiting for input', 'Its background session waits for your input. Open it: claude attach {id}'],
    // #55 (lib/supervisor.mjs permissionStep): kind: of the command that asks (transcripts.mjs commandKind), never the
    // command: this message leaves the machine, and a command may carry a password; next: later (turbo wakes the session
    // once the rest of its work is over), again (it did, or could not), '' (the answer is the owner's)
    lanePermission: ['Phase {phase}: a command waits for a permission', (v) => [
      `Claude Code asks before it runs a command of the phase's background session${KIND.en(v('kind'))}, and nobody sees that question.`,
      v('next') === 'later' ? 'The rest of the phase goes on; once that is over, turbo wakes the session to do without the command.' : v('next') === 'again' ? 'turbo woke the session to do without the command, and that did not help.' : '',
      'The command is not sent here, it may hold a password: turbo-run status shows what is known of it.',
      `To answer it${v('next') === 'later' ? ' sooner' : ''}: claude attach ${v('id')}`,
    ].filter(Boolean).join('\n')],
    laneHalted: ['Phase {phase} stopped — no progress', 'Restarts without progress: {restarts}; the supervisor stopped. Log: {log}. To try again: /turbo-autonomous resume {phase}'],
    laneFailed: ['Phase {phase} stopped by a failure', 'Its session failed; the supervisor stopped. To look inside: claude attach {id}. To try again: /turbo-autonomous resume {phase}'],
    // v0.13.2: a stop of the account no clock ends (lib/supervisor.mjs tellAccount, lib/build.mjs waitOutLimit). kind: auth,
    // payment, or limit (a usage limit with no reset turbo can read, after an hour of tries)
    accountWaits: [(v) => `Phase ${v('phase')} waits: ${accountWait('en', v).title}`, (v) => `${waitsOn('en', v)}; at once: turbo-run limit-reset`],
    // #40 (v0.13.1): past its waits for the limit (lib/supervisor.mjs limitStep): no failure of the phase
    laneLimit: ["Phase {phase} stopped — the account's usage limit did not reset", 'Its session waited for the reset as many times as turbo allows; the supervisor stopped, the work done so far is kept. Once the limit has reset: /turbo-autonomous resume {phase}'],
    // #68: past its outages (lib/supervisor.mjs limitStep); slot: a lane that stopped alone, the other lanes go on
    laneNetwork: ['Phase {phase} stopped: Claude Code keeps losing its connection to the API', (v) => `${lostOn('en', v)} Check the internet connection, the DNS and the proxy of this computer, then start the phase again: /turbo-autonomous resume ${v('phase')}`],
    launchHalted: ['Phase {phase} could not start', 'Its background session failed to start several times in a row; the supervisor stopped. Error: {error}. Fix the cause, then run: /turbo-autonomous resume {phase}'],
    phaseMissing: ['Phase {phase} is no longer in the roadmap', 'Its session has ended; the supervisor stopped. Check ROADMAP.md, then go on with the next phase: /turbo-autonomous resume {phase}'],
    workspaceUntrusted: ['Phase {phase} cannot start: the folder is not trusted', 'Claude Code does not trust {dir} yet. Run claude there once and accept the trust prompt, then run: /turbo-autonomous resume {phase}'],
    noReadyPhase: ['No phase can start', 'The unfinished phases {phases} all wait on each other in a loop. Fix their dependencies in ROADMAP.md; the supervisor keeps checking. Status: /turbo-autonomous status'],
    // v0.11.14: the phases left are parked (lib/park.mjs): turbo never starts one; no dependency to fix
    phasesParked: ['No phase can start: {phases} parked', (v) => `${parkedWords(v, 'en')}, and turbo never starts a parked phase; nothing else of this run can start. To take ${several(v) ? 'them' : 'it'} back: ${v('undo')}. The supervisor keeps checking. Status: /turbo-autonomous status`],
    phaseDone: ['Phase {phase} done', 'Moving on to the next phase.'],
    milestoneDone: ['All phases done', 'The milestone is complete; the supervisor finished.'],
    // reconcile R10: the end of start --plan-only
    milestonePrepared: ['Milestone prepared', 'Every prep and lane markup job that was due is done; no phase ran. Start the run with /turbo-autonomous.'],
    rangeDone: ['Phases {range} done', 'Every phase of this run is done; the supervisor finished.'],
    rangeBlocked: ['Phases {range} are waiting', 'Phase {phase} depends on phase {dep}, which is outside this run and not finished; the supervisor stopped. Run phase {dep} first (/turbo-autonomous --only {dep}) or widen the run (--from, --to or --all).'],
    supervisorFailing: ['The supervisor cannot go on', 'Error: {error}. Check: /turbo-autonomous status'],
    // #26: lanes.preflight failed at the supervisor's autostart: why, in words (lib/lane-env.mjs whyWords)
    preflightFailed: ['No phase started: this machine is not ready', 'The services the tests need did not come up ({why}), so the supervisor did not start. This is a fault of the machine, not of the code. Start them, then: /turbo-autonomous. Output: .planning/turbo/logs/preflight.log'],
    // lib/watchdog.mjs: a supervisor that died without a word (reboot: '1' when the machine restarted since; start: the
    // command that starts the run as it was, /turbo-autonomous or /turbo-plan-milestone)
    supervisorDown: ['The supervisor stopped', (v) => `The supervisor of ${v('project')} has not run since ${v('since')}${v('reboot') ? ': the machine restarted' : ' and left no exit line: its process ended or hung'}. Until it runs again no phase starts, nothing is pushed and your answers wait. To start it again: ${v('start')} in ${v('project')}. Log: .planning/turbo/logs/supervisor.log`],
    supervisorDamaged: ['The supervisor state is damaged', (v) => `The supervisor's state file of ${v('project')} (.planning/turbo/run/supervisor.json) is damaged, most likely by a machine crash, and nothing runs the lanes now. To start it again: ${v('start')} in ${v('project')} (turbo-run start): it keeps the damaged file aside and rebuilds the lanes from the slots and the lane sessions. Log: .planning/turbo/logs/supervisor.log`],
    supervisorUnreadable: ['The supervisor state cannot be read', (v) => `The supervisor's state file of ${v('project')} (.planning/turbo/run/supervisor.json) cannot be read (${v('why')}), and nothing runs the lanes now. Check the file and the disk; when it reads again, start the run with /turbo-autonomous. Moving the file aside by hand makes turbo-run start begin anew. Log: .planning/turbo/logs/supervisor.log`],
    // v0.13.2, held: the phase is merged and waits for this push (lanes in slots); it asks for none by itself, so «at the
    // next request» promised a push that never came
    pushDiverged: ['Phase {phase}: push skipped — the remote has new commits', (v) => `${v('remote')}/${v('branch')} has commits that are not in this checkout, so nothing was pushed${v('held') ? `, and the merged phase waits. Merge them into ${v('branch')} by hand, then push (git push ${v('remote')} ${v('branch')}): turbo notices it and goes on. Or let turbo push: /turbo-autonomous resume ${v('phase')}.` : '. Merge them by hand while the phase is not committing; turbo pushes again at the next request.'}`],
    pushRefused: ['Phase {phase}: push refused', 'The commits to push contain {findings}. Nothing was pushed. Check those files. A false alarm (a line, or a file the project keeps on purpose under a name turbo never pushes on its own): see each with turbo-run push-allow {phase}, then allow exactly those with turbo-run push-allow {phase} {refusal}, and turbo pushes at its next check. Otherwise, once they are clean, push once by hand (git push {remote} {branch}) and turbo pushes again from there.'],
    pushAllowed: ['Phase {phase}: false alarms allowed', '{count} findings of the last refused push were allowed (lines, or versions of files with a forbidden name); the supervisor scans that push again.'],
    pushFailed: ['Phase {phase}: push failed', (v) => `Error: ${v('error')}. Nothing was pushed${v('held') ? `, and the merged phase waits. Mend the cause, then /turbo-autonomous resume ${v('phase')}: turbo pushes again. Or push by hand (git push ${v('remote')} ${v('branch')}): turbo notices it and goes on.` : '; turbo tries again at the next request.'} Log: .planning/turbo/logs/supervisor.log`],
    // #01123: a push the network keeps cutting short, told once past the bound (lib/push.mjs RETRY_TELL_MINUTES): in
    // words, never git's (its error is in the log)
    pushStuck: ['Phase {phase}: the push keeps failing', 'turbo could not push the work of phase {phase} to {remote} for {minutes} min ({tries} tries): the connection to it keeps failing. turbo keeps trying every 15 min. Check the network, or push by hand: git push {remote} {branch}; turbo notices the push and goes on. Log: .planning/turbo/logs/supervisor.log'],
    ciRed: ['CI red: phase {phase}', 'CI failed on commit {sha}: {runs}. The phase fixes it itself (at most {rounds} rounds).'],
    ciTimeout: ['Phase {phase}: CI did not finish', (v) => `CI on commit ${v('sha')} did not finish within ${v('minutes')} min${v('error')}. ${v('held') ? 'The merged phase waits for it: turbo looks again every few minutes and goes on once it ends' : 'The phase goes on'}; check the runs: gh run list${v('repo')} --commit ${v('commit')}`],
    ciUnavailable: ['Phase {phase}: CI not watched', '{reason}. turbo goes on pushing without CI results until this is fixed.'],
    startWaits: ['Phase {phase} waits to start', 'The main folder is on the branch {on}, and this run works on {want}. turbo starts nothing new until it is back on {want}; what runs goes on. To go on on {on} instead: turbo-run stop, then /turbo-autonomous.'],
    mergeWaiting: ['Phase {phase} waits to be merged', 'The main checkout is not ready: {why}. turbo merges phase {phase} once it is clean and on its branch; the other phases go on.'],
    // v0.13.3 (lib/main-owns.mjs): a phase's branch had changed the owner's answers, turbo's settings or its records
    mainsKept: ["Phase {phase}: your answers and settings stayed as they are", "The branch of phase {phase} had changed {files}. Your answers, the settings of turbo and GSD and turbo's own records are changed in the project's main folder only, so its merge kept the main branch's copy; the phase itself is merged whole. Look at what the branch had: {see}. If you do want some of it, make that change in the main folder yourself; an answer you did give and miss now, give it again."],
    // v0.11.4 (#12): the phase is in the main branch, the owner's resume found GSD's verification still not passed;
    // action: GSD's own next step (verification status next_action), as written
    mergeCloseWaits: ['Phase {phase} is merged; its close waits for you', (v) => `GSD does not mark phase ${v('phase')} complete yet: ${sentence(v('action'))} Fix it in the main branch, then run: /turbo-autonomous resume ${v('phase')}. The other phases go on.`],
    gateWait: ['Phase {phase} waits for {gate}', 'Phase {holder} holds the shared resource {gate}; phase {phase} waited {minutes} min for it. Its lane tries once more, then asks you. To free it by hand: turbo-run unlock {gate} {holder}'],
    laneStopped: [(v) => `Phase ${v('phase')} stopped: ${v('why')}`, (v) => [v('error') && `Error: ${v('error')}.`, 'The other lanes go on.', `To look inside: cd "${v('slot')}" && claude.`, `To try again: /turbo-autonomous resume ${v('phase')}`].filter(Boolean).join(' ')],
    slotUntrusted: ['Lane slot {k} is not trusted yet', '{line}. Phases wait for a trusted slot meanwhile.'],
    slotRefused: ['Lane slot {k} cannot be used', '{why}. Nothing in it was changed; turbo tries it again in {minutes} min and uses the other slots meanwhile.'],
    // v0.4.0: turbo answered a safe question itself after owner.auto_answer_minutes
    autoAnswered: ['Accepted automatically while you were away', (v) => `${v('question')} → ${v('option')}. Undo: ${v('undo')}`],
    // smoke F2 (lib/strays.mjs): what a lane left next to the project, past its write guard
    strayFiles: ['Files appeared next to the project', '{files}. They look like temporary files of a running phase, which belong in its own temporary folder. turbo leaves them as they are: delete them if they are not yours.'],
  },
  ru: {
    laneNeedsOwner: [(v) => (v('reason') ? `Фаза ${v('phase')} ждёт вас` : `Фаза ${v('phase')} остановилась — нужен ваш ответ`), (v) => [v('reason') && `${v('reason')}.`, 'Подробности: /turbo-autonomous status'].filter(Boolean).join(' ')],
    laneStalled: ['Фаза {phase} молчит — разбудить не вышло', 'Её сессия ничего не пишет уже {minutes} мин; turbo будил её, попыток: {wakes}, ответа нет. Посмотреть: claude attach {id}. Перезапустить фазу: /turbo-autonomous resume {phase}'],
    questionsReady: ['Фаза {phase}: нужен ваш ответ ({n})', (v) => `${sentence(v('list'))} Ответить: /turbo-autonomous answer`],
    laneDowngraded: ['Фаза {phase} ждёт: для финальных проверок нужен полный режим', 'GSD отметил фазу {phase} завершённой раньше, чем turbo провёл проверки качества и приёмку, а doctor теперь сообщает о безопасном режиме, в котором их не провести. Исправьте то, что показывает {turboRun} doctor, и запустите: /turbo-autonomous resume {phase}. Или выполните сами шаги turbo-phase restore, fanout, fix, final-gate и uat, затем: {turboRun} lane-status {phase} done'],
    ownerChecklist: ['Фаза {phase}: чек-лист для вас', 'Проверок на живой системе: {n} — сделайте, когда будет удобно; фаза тем временем идёт дальше. Список: {file}'],
    baseRedAhead: [(v) => (v('n') === '1' ? `Фаза ${v('phase')}: тест, красный ещё до её начала` : `Фаза ${v('phase')}: тестов, красных ещё до её начала: ${v('n')}`), (v) => {
      const one = v('n') === '1';
      const more = Number(v('more')) > 0 ? ` и ещё ${v('more')}` : '';
      return [
        one ? `Её слияния его прощают (${v('names')}), но полный прогон тестов в конце фазы его не прощает, поэтому, пока тест такой, этот прогон не станет зелёным и фаза на нём остановится.` : `Её слияния их прощают (${v('names')}${more}), но полный прогон тестов в конце фазы не прощает ни одного из них, поэтому, пока тесты такие, этот прогон не станет зелёным и фаза на нём остановится.`,
        'Пока фаза идёт дальше.',
        `${one ? 'Дайте тесту то, что ему нужно' : 'Дайте тестам то, что им нужно'} на этом компьютере (lanes.preflight запускает ${one ? 'его' : 'их'} службы${v('slot') ? `, lanes.env задаёт ${one ? 'его' : 'их'} значения` : ''}), или задайте test.full, который может быть зелёным, в ${v('config')}.`,
        ...(v('slot') ? ['Фаза идёт в слоте полосы: закоммитьте изменение там, иначе шаг слияния не возьмёт основную ветку поверх незакоммиченного изменения.'] : []),
        ...(v('log') ? [`Лог прогона базы: ${v('log')}`] : []),
      ].join(' ');
    }],
    laneBlocked: ['Фаза {phase} ждёт ввода', 'Её фоновая сессия ждёт вашего ввода. Открыть: claude attach {id}'],
    lanePermission: ['Фаза {phase}: команда ждёт разрешения', (v) => [
      `Claude Code спрашивает разрешения на команду${KIND.ru(v('kind'))} в фоновой сессии фазы, и этого вопроса никто не видит.`,
      v('next') === 'later' ? 'Остальная работа фазы идёт дальше; когда она закончится, turbo разбудит сессию, чтобы та обошлась без этой команды.' : v('next') === 'again' ? 'turbo будил сессию, чтобы она обошлась без этой команды, но это не помогло.' : '',
      'Сама команда сюда не отправляется, в ней может быть пароль: что о ней известно, показывает turbo-run status.',
      `Ответить${v('next') === 'later' ? ' раньше' : ''}: claude attach ${v('id')}`,
    ].filter(Boolean).join('\n')],
    laneHalted: ['Фаза {phase} остановилась — нет продвижения', 'Перезапусков без продвижения: {restarts}; супервизор остановился. Лог: {log}. Попробовать снова: /turbo-autonomous resume {phase}'],
    laneFailed: ['Фаза {phase} остановилась из-за сбоя', 'Её сессия завершилась сбоем; супервизор остановился. Посмотреть: claude attach {id}. Попробовать снова: /turbo-autonomous resume {phase}'],
    accountWaits: [(v) => `Фаза ${v('phase')} ждёт: ${accountWait('ru', v).title}`, (v) => `${waitsOn('ru', v)}; сразу: turbo-run limit-reset`],
    laneLimit: ['Фаза {phase} остановилась — лимит подписки не сбросился', 'Её сессия ждала сброса лимита столько раз, сколько turbo допускает; супервизор остановился, сделанное сохранено. Когда лимит сбросится: /turbo-autonomous resume {phase}'],
    laneNetwork: ['Фаза {phase} остановилась: Claude Code всё время теряет связь с API', (v) => `${lostOn('ru', v)} Проверьте интернет, DNS и прокси на этом компьютере, затем запустите фазу снова: /turbo-autonomous resume ${v('phase')}`],
    launchHalted: ['Фаза {phase} не запускается','Её фоновая сессия несколько раз подряд не запустилась; супервизор остановился. Ошибка: {error}. Устраните причину и запустите: /turbo-autonomous resume {phase}'],
    phaseMissing: ['Фазы {phase} больше нет в ROADMAP.md', 'Её сессия завершилась; супервизор остановился. Проверьте ROADMAP.md и продолжите со следующей фазы: /turbo-autonomous resume {phase}'],
    workspaceUntrusted: ['Фаза {phase} не запускается: папке нет доверия', 'Claude Code пока не доверяет папке {dir}. Запустите там claude один раз и подтвердите доверие, затем: /turbo-autonomous resume {phase}'],
    noReadyPhase: ['Ни одна фаза не может начаться', 'Незавершённые фазы {phases} ждут друг друга по кругу. Исправьте их зависимости в ROADMAP.md; супервизор продолжает проверять. Состояние: /turbo-autonomous status'],
    phasesParked: [(v) => `Ни одна фаза не может начаться: ${v('phases')} ${several(v) ? 'отложены' : 'отложена'}`, (v) => `${parkedWords(v, 'ru')}, а отложенную фазу turbo никогда не запускает; больше ничего из этого прогона начаться не может. Вернуть ${several(v) ? 'их' : 'её'}: ${v('undo')}. Супервизор продолжает проверять. Состояние: /turbo-autonomous status`],
    phaseDone: ['Фаза {phase} готова', 'Перехожу к следующей фазе.'],
    milestoneDone: ['Все фазы готовы', 'Этап завершён; супервизор закончил работу.'],
    milestonePrepared: ['Майлстоун подготовлен', 'Все нужные подготовки фаз и разметка полос сделаны; ни одна фаза не запускалась. Запустите работу: /turbo-autonomous.'],
    rangeDone: ['Фазы {range} готовы', 'Все фазы этого прогона готовы; супервизор закончил работу.'],
    rangeBlocked: ['Фазы {range} ждут', 'Фаза {phase} зависит от фазы {dep}, которая не входит в этот прогон и не завершена; супервизор остановился. Сначала выполните фазу {dep} (/turbo-autonomous --only {dep}) или расширьте прогон (--from, --to или --all).'],
    supervisorFailing: ['Супервизор не может продолжить', 'Ошибка: {error}. Проверьте: /turbo-autonomous status'],
    preflightFailed: ['Фазы не запущены: компьютер не готов', 'Нужные тестам службы не поднялись ({why}), поэтому супервизор не запущен. Это сбой на этом компьютере, а не ошибка в коде. Запустите их, затем: /turbo-autonomous. Вывод: .planning/turbo/logs/preflight.log'],
    supervisorDown: ['Супервизор остановился', (v) => `Супервизор проекта ${v('project')} не работает с ${v('since')}${v('reboot') ? ': компьютер перезагрузился' : ' и не оставил строки о выходе: его процесс завершился или завис'}. Пока он не запущен, фазы не начинаются, ничего не отправляется, а ваши ответы ждут. Запустить снова: ${v('start')} в проекте ${v('project')}. Лог: .planning/turbo/logs/supervisor.log`],
    supervisorDamaged: ['Состояние супервизора повреждено', (v) => `Файл состояния супервизора проекта ${v('project')} (.planning/turbo/run/supervisor.json) повреждён — вероятно, из-за сбоя машины, и сейчас полосами никто не управляет. Запустить снова: ${v('start')} в проекте ${v('project')} (turbo-run start): он сохранит повреждённый файл рядом и восстановит полосы по слотам и сессиям полос. Лог: .planning/turbo/logs/supervisor.log`],
    supervisorUnreadable: ['Состояние супервизора не читается', (v) => `Файл состояния супервизора проекта ${v('project')} (.planning/turbo/run/supervisor.json) не читается (${v('why')}), и сейчас полосами никто не управляет. Проверьте файл и диск; когда он снова читается, запустите прогон через /turbo-autonomous. Если убрать файл вручную, turbo-run start начнёт заново. Лог: .planning/turbo/logs/supervisor.log`],
    pushDiverged: ['Фаза {phase}: отправка пропущена — в удалённом репозитории новые коммиты', (v) => `В ${v('remote')}/${v('branch')} есть коммиты, которых нет в этой рабочей копии, поэтому ничего не отправлено${v('held') ? `, и влитая фаза ждёт. Слейте их в ${v('branch')} вручную и отправьте (git push ${v('remote')} ${v('branch')}): turbo это заметит и продолжит. Или пусть отправит turbo: /turbo-autonomous resume ${v('phase')}.` : '. Слейте их вручную, пока фаза не делает коммитов; turbo отправит снова при следующем запросе.'}`],
    pushRefused: ['Фаза {phase}: отправка отклонена', 'В коммитах на отправку найдено: {findings}. Ничего не отправлено. Проверьте эти файлы. Если находка ложная (строка или файл, который проект хранит намеренно под именем, которое turbo сам не отправляет): посмотрите их командой turbo-run push-allow {phase}, затем разрешите именно их командой turbo-run push-allow {phase} {refusal}, и turbo отправит при следующей проверке. Иначе, когда файлы чистые, отправьте один раз вручную (git push {remote} {branch}), дальше turbo отправляет сам.'],
    pushAllowed: ['Фаза {phase}: ложные находки разрешены', 'Разрешено находок последней отклонённой отправки (строк или версий файлов с запрещённым именем): {count}; супервизор проверит эту отправку заново.'],
    pushFailed: ['Фаза {phase}: отправка не удалась', (v) => `Ошибка: ${v('error')}. Ничего не отправлено${v('held') ? `, и влитая фаза ждёт. Устраните причину, затем /turbo-autonomous resume ${v('phase')}: turbo отправит снова. Или отправьте вручную (git push ${v('remote')} ${v('branch')}): turbo это заметит и продолжит.` : '; turbo попробует снова при следующем запросе.'} Лог: .planning/turbo/logs/supervisor.log`],
    pushStuck: ['Фаза {phase}: отправка не проходит', 'turbo не может отправить работу фазы {phase} в {remote} уже {minutes} мин (попыток: {tries}): соединение с ним не устанавливается или обрывается. turbo продолжает пробовать каждые 15 мин. Проверьте сеть или отправьте вручную: git push {remote} {branch}; turbo заметит отправку и продолжит. Лог: .planning/turbo/logs/supervisor.log'],
    ciRed: ['CI красный: фаза {phase}', 'CI упал на коммите {sha}: {runs}. Фаза исправит это сама (не больше {rounds} попыток).'],
    ciTimeout: ['Фаза {phase}: CI не завершился', (v) => `CI на коммите ${v('sha')} не завершился за ${v('minutes')} мин${v('error')}. ${v('held') ? 'Влитая фаза ждёт его: turbo смотрит снова каждые несколько минут и продолжит, когда он закончится' : 'Фаза идёт дальше'}; проверьте прогоны: gh run list${v('repo')} --commit ${v('commit')}`],
    ciUnavailable: ['Фаза {phase}: CI не отслеживается', '{reason}. turbo продолжает отправлять без результатов CI, пока это не исправлено.'],
    startWaits: ['Фаза {phase} ждёт запуска', 'Основная папка сейчас на ветке {on}, а этот прогон работает на {want}. turbo не начинает ничего нового, пока она не вернётся на {want}; то, что идёт, продолжается. Чтобы идти дальше на {on}: turbo-run stop, затем /turbo-autonomous.'],
    mergeWaiting: ['Фаза {phase} ждёт слияния', 'Основная рабочая копия не готова: {why}. turbo вольёт фазу {phase}, когда копия будет чистой и на своей ветке; остальные фазы идут дальше.'],
    mainsKept: ['Фаза {phase}: ваши ответы и настройки остались прежними', 'Ветка фазы {phase} изменила {files}. Ваши ответы, настройки turbo и GSD и записи turbo меняются только в основной папке проекта, поэтому при слиянии осталась копия основной ветки; сама фаза влита целиком. Что было в ветке: {see}. Если что-то из этого вам нужно, внесите изменение в основной папке сами; если вы давали ответ и теперь его нет, дайте его ещё раз.'],
    mergeCloseWaits: ['Фаза {phase} влита; её закрытие ждёт вас', (v) => `GSD пока не отмечает фазу ${v('phase')} завершённой: ${sentence(v('action'))} Исправьте это в основной ветке и запустите: /turbo-autonomous resume ${v('phase')}. Остальные фазы идут дальше.`],
    gateWait: ['Фаза {phase} ждёт {gate}', 'Общий ресурс {gate} занят фазой {holder}; фаза {phase} ждала его {minutes} мин. Её полоса попробует ещё раз, затем спросит вас. Освободить вручную: turbo-run unlock {gate} {holder}'],
    laneStopped: [(v) => `Фаза ${v('phase')} остановлена: ${v('why')}`, (v) => [v('error') && `Ошибка: ${v('error')}.`, 'Остальные полосы продолжают работу.', `Посмотреть: cd "${v('slot')}" && claude.`, `Попробовать снова: /turbo-autonomous resume ${v('phase')}`].filter(Boolean).join(' ')],
    slotUntrusted: ['Слоту полосы {k} пока нет доверия', '{line}. Пока его нет, фазы ждут доверенный слот.'],
    slotRefused: ['Слот полосы {k} нельзя использовать', '{why}. В нём ничего не изменено; turbo попробует снова через {minutes} мин, а пока использует другие слоты.'],
    autoAnswered: ['Принято автоматически, пока вас не было', (v) => `${v('question')} → ${v('option')}. Отменить: ${v('undo')}`],
    strayFiles: ['Рядом с проектом появились файлы', '{files}. Похоже, это временные файлы работающей фазы, их место в её собственной временной папке. turbo их не трогает: удалите их, если они не ваши.'],
  },
};

// v0.13.0 (lib/lead.mjs): the same notifications where Claude leads the project: what happened, and who deals with it;
// never a command, and no error text that names one. A null title is the one above.
const HERE = {
  en: "Claude deals with it in the project's chat; if it has said nothing about it yet, write «go on» there.",
  ru: 'Этим займётся Claude в чате проекта; если он ещё не написал об этом, напишите туда «продолжай».',
};
const LEAD = {
  en: {
    laneNeedsOwner: [null, (v) => [v('reason') && `${v('reason')}.`, "The rest is in the project's chat with Claude."].filter(Boolean).join(' ')],
    laneStalled: [null, `Its session has written nothing for {minutes} min; turbo woke it, attempts: {wakes}, and no answer came. ${HERE.en}`],
    questionsReady: [null, (v) => `${sentence(v('list'))} Answer on the card or in the project's chat with Claude.`],
    laneDowngraded: [null, `GSD marked phase {phase} complete before turbo ran its quality checks and acceptance, and turbo now works in its safe mode here, which cannot run them. ${HERE.en}`],
    ownerChecklist: ['Phase {phase}: live checks are left', "{n} check(s) on the live system; the phase goes on meanwhile. Claude does those it can and asks you about the others in the project's chat."],
    baseRedAhead: [null, (v) => `The phase's full test run at its end excuses no such test (${v('names')}${Number(v('more')) > 0 ? ` and ${v('more')} more` : ''}), so as it stands the phase will stop there. It goes on meanwhile. ${HERE.en}`],
    laneBlocked: [null, `Its background session waits for input. ${HERE.en}`],
    lanePermission: [null, (v) => [
      `Claude Code asks before it runs a command of the phase's background session${KIND.en(v('kind'))}, and nobody sees that question.`,
      v('next') === 'later' ? 'The rest of the phase goes on; once that is over, turbo wakes the session to do without the command.' : HERE.en,
    ].join('\n')],
    laneHalted: [null, `Restarts without progress: {restarts}; the supervisor stopped. ${HERE.en}`],
    laneFailed: [null, `Its session failed; the supervisor stopped. ${HERE.en}`],
    accountWaits: [null, (v) => `${waitsOn('en', v)}; at once: say so in the project's chat with Claude.`],
    laneLimit: [null, `Its session waited for the reset as many times as turbo allows; the supervisor stopped, the work done so far is kept. ${HERE.en}`],
    laneNetwork: [null, (v) => `${lostOn('en', v)} Check the internet connection, the DNS and the proxy of this computer. Once it is in order, say so in the project's chat: Claude starts the phase again.`],
    launchHalted: [null, `Its background session failed to start several times in a row; the supervisor stopped. ${HERE.en}`],
    phaseMissing: [null, `Its session has ended; the supervisor stopped. ${HERE.en}`],
    workspaceUntrusted: [null, `Claude Code does not trust {dir} yet: when it asks about that folder, confirm that you trust it. ${HERE.en}`],
    noReadyPhase: [null, `The unfinished phases {phases} all wait on each other in a loop. ${HERE.en}`],
    phasesParked: [null, (v) => `${parkedWords(v, 'en')}, and turbo never starts a parked phase; nothing else of this run can start. To go on with ${several(v) ? 'them' : 'it'}, say so in the project's chat with Claude.`],
    milestonePrepared: [null, "Every prep and lane markup job that was due is done; no phase ran. Claude starts the work when you say so in the project's chat."],
    rangeBlocked: [null, `Phase {phase} depends on phase {dep}, which is outside this run and not finished; the supervisor stopped. ${HERE.en}`],
    supervisorFailing: [null, `Its checks keep failing. ${HERE.en}`],
    preflightFailed: [null, `The services the tests need did not come up ({why}), so the supervisor did not start. This is a fault of the machine, not of the code. ${HERE.en}`],
    supervisorDown: [null, (v) => `The supervisor of ${v('project')} has not run since ${v('since')}${v('reboot') ? ': the machine restarted' : ' and left no exit line: its process ended or hung'}. Until it runs again no phase starts, nothing is pushed and your answers wait. ${HERE.en}`],
    supervisorDamaged: [null, `The supervisor's state file of {project} is damaged, most likely by a machine crash, and nothing runs the lanes now. ${HERE.en}`],
    supervisorUnreadable: [null, `The supervisor's state file of {project} cannot be read ({why}), and nothing runs the lanes now. ${HERE.en}`],
    pushDiverged: [null, `{remote}/{branch} has commits that are not in this folder, so nothing was pushed. ${HERE.en}`],
    pushRefused: [null, "The commits to push contain {findings}. Nothing was pushed. Look at those files together with Claude in the project's chat: what looks like a secret goes out only on your word."],
    pushFailed: [null, (v) => `Error: ${v('error')}. Nothing was pushed${v('held') ? ', and the merged phase waits' : '; turbo tries again at the next request'}. ${HERE.en}`],
    pushStuck: [null, `turbo could not push the work of phase {phase} to {remote} for {minutes} min ({tries} tries): the connection to it keeps failing. turbo keeps trying every 15 min; check the network. ${HERE.en}`],
    ciTimeout: [null, (v) => `CI on commit ${v('sha')} did not finish within ${v('minutes')} min${v('error')}. ${v('held') ? 'The merged phase waits for it and goes on once it ends' : 'The phase goes on'}; Claude looks at the runs.`],
    mainsKept: [null, `The branch of phase {phase} had changed {files}. Your answers, the settings of turbo and GSD and turbo's own records are changed in the project's main folder only, so its merge kept them as they were; the phase itself is merged whole. ${HERE.en}`],
    mergeCloseWaits: ['Phase {phase} is merged; its close waits', `The phase is in the main branch, but GSD does not mark it complete yet. ${HERE.en} The other phases go on.`],
    gateWait: [null, `Phase {holder} holds the shared resource {gate}; phase {phase} waited {minutes} min for it. Its lane tries once more. ${HERE.en}`],
    laneStopped: [null, `The other lanes go on. ${HERE.en}`],
    slotUntrusted: [null, `Claude Code does not trust this working folder of turbo yet; phases wait for one it trusts. ${HERE.en}`],
    slotRefused: [null, `Nothing in it was changed; turbo tries it again in {minutes} min and uses the other slots meanwhile. ${HERE.en}`],
    startWaits: [null, `The project's folder is on the branch {on}, and this run works on {want}. turbo starts nothing new until it is back; what runs goes on. ${HERE.en}`],
    autoAnswered: [null, (v) => `${v('question')} → ${v('option')}. To take it back, say so in the project's chat with Claude.`],
  },
  ru: {
    laneNeedsOwner: [null, (v) => [v('reason') && `${v('reason')}.`, 'Остальное — в чате проекта с Claude.'].filter(Boolean).join(' ')],
    laneStalled: [null, `Её сессия ничего не пишет уже {minutes} мин; turbo будил её, попыток: {wakes}, ответа нет. ${HERE.ru}`],
    questionsReady: [null, (v) => `${sentence(v('list'))} Ответьте на карточке или в чате проекта с Claude.`],
    laneDowngraded: [null, `GSD отметил фазу {phase} завершённой раньше, чем turbo провёл проверки качества и приёмку, а turbo сейчас работает здесь в безопасном режиме, в котором их не провести. ${HERE.ru}`],
    ownerChecklist: ['Фаза {phase}: остались живые проверки', 'Проверок на живой системе: {n}; фаза тем временем идёт дальше. Какие сможет, Claude сделает сам, об остальных спросит вас в чате проекта.'],
    baseRedAhead: [null, (v) => `Полный прогон тестов в конце фазы таких тестов не прощает (${v('names')}${Number(v('more')) > 0 ? ` и ещё ${v('more')}` : ''}), поэтому пока фаза на нём остановится. Сейчас она идёт дальше. ${HERE.ru}`],
    laneBlocked: [null, `Её фоновая сессия ждёт ввода. ${HERE.ru}`],
    lanePermission: [null, (v) => [
      `Claude Code спрашивает разрешения на команду${KIND.ru(v('kind'))} в фоновой сессии фазы, и этого вопроса никто не видит.`,
      v('next') === 'later' ? 'Остальная работа фазы идёт дальше; когда она закончится, turbo разбудит сессию, чтобы та обошлась без этой команды.' : HERE.ru,
    ].join('\n')],
    laneHalted: [null, `Перезапусков без продвижения: {restarts}; супервизор остановился. ${HERE.ru}`],
    laneFailed: [null, `Её сессия завершилась сбоем; супервизор остановился. ${HERE.ru}`],
    accountWaits: [null, (v) => `${waitsOn('ru', v)}; сразу: скажите об этом в чате проекта с Claude.`],
    laneLimit: [null, `Её сессия ждала сброса лимита столько раз, сколько turbo допускает; супервизор остановился, сделанное сохранено. ${HERE.ru}`],
    laneNetwork: [null, (v) => `${lostOn('ru', v)} Проверьте интернет, DNS и прокси на этом компьютере. Когда всё будет в порядке, напишите об этом в чат проекта: Claude запустит фазу снова.`],
    launchHalted: [null, `Её фоновая сессия несколько раз подряд не запустилась; супервизор остановился. ${HERE.ru}`],
    phaseMissing: [null, `Её сессия завершилась; супервизор остановился. ${HERE.ru}`],
    workspaceUntrusted: [null, `Claude Code пока не доверяет папке {dir}: когда он спросит об этой папке, подтвердите доверие. ${HERE.ru}`],
    noReadyPhase: [null, `Незавершённые фазы {phases} ждут друг друга по кругу. ${HERE.ru}`],
    phasesParked: [null, (v) => `${parkedWords(v, 'ru')}, а отложенную фазу turbo никогда не запускает; больше ничего из этого прогона начаться не может. Чтобы продолжить ${several(v) ? 'их' : 'её'}, скажите об этом в чате проекта с Claude.`],
    milestonePrepared: [null, 'Все нужные подготовки фаз и разметка полос сделаны; ни одна фаза не запускалась. Claude начнёт работу, когда вы скажете об этом в чате проекта.'],
    rangeBlocked: [null, `Фаза {phase} зависит от фазы {dep}, которая не входит в этот прогон и не завершена; супервизор остановился. ${HERE.ru}`],
    supervisorFailing: [null, `Его проверки раз за разом не проходят. ${HERE.ru}`],
    preflightFailed: [null, `Нужные тестам службы не поднялись ({why}), поэтому супервизор не запущен. Это сбой на этом компьютере, а не ошибка в коде. ${HERE.ru}`],
    supervisorDown: [null, (v) => `Супервизор проекта ${v('project')} не работает с ${v('since')}${v('reboot') ? ': компьютер перезагрузился' : ' и не оставил строки о выходе: его процесс завершился или завис'}. Пока он не запущен, фазы не начинаются, ничего не отправляется, а ваши ответы ждут. ${HERE.ru}`],
    supervisorDamaged: [null, `Файл состояния супервизора проекта {project} повреждён — вероятно, из-за сбоя машины, и сейчас полосами никто не управляет. ${HERE.ru}`],
    supervisorUnreadable: [null, `Файл состояния супервизора проекта {project} не читается ({why}), и сейчас полосами никто не управляет. ${HERE.ru}`],
    pushDiverged: [null, `В {remote}/{branch} есть коммиты, которых нет в этой папке, поэтому ничего не отправлено. ${HERE.ru}`],
    pushRefused: [null, 'В коммитах на отправку найдено: {findings}. Ничего не отправлено. Посмотрите эти файлы вместе с Claude в чате проекта: то, что похоже на секрет, уйдёт только по вашему слову.'],
    pushFailed: [null, (v) => `Ошибка: ${v('error')}. Ничего не отправлено${v('held') ? ', и влитая фаза ждёт' : '; turbo попробует снова при следующем запросе'}. ${HERE.ru}`],
    pushStuck: [null, `turbo не может отправить работу фазы {phase} в {remote} уже {minutes} мин (попыток: {tries}): соединение с ним не устанавливается или обрывается. turbo продолжает пробовать каждые 15 мин; проверьте сеть. ${HERE.ru}`],
    ciTimeout: [null, (v) => `CI на коммите ${v('sha')} не завершился за ${v('minutes')} мин${v('error')}. ${v('held') ? 'Влитая фаза ждёт его и пойдёт дальше, когда он закончится' : 'Фаза идёт дальше'}; прогоны посмотрит Claude.`],
    mainsKept: [null, `Ветка фазы {phase} изменила {files}. Ваши ответы, настройки turbo и GSD и записи turbo меняются только в основной папке проекта, поэтому при слиянии они остались прежними; сама фаза влита целиком. ${HERE.ru}`],
    mergeCloseWaits: ['Фаза {phase} влита; её закрытие ждёт', `Фаза уже в основной ветке, но GSD пока не отмечает её завершённой. ${HERE.ru} Остальные фазы идут дальше.`],
    gateWait: [null, `Общий ресурс {gate} занят фазой {holder}; фаза {phase} ждала его {minutes} мин. Её полоса попробует ещё раз. ${HERE.ru}`],
    laneStopped: [null, `Остальные полосы продолжают работу. ${HERE.ru}`],
    slotUntrusted: [null, `Claude Code пока не доверяет этой рабочей папке turbo; фазы ждут той, которой он доверяет. ${HERE.ru}`],
    slotRefused: [null, `В нём ничего не изменено; turbo попробует снова через {minutes} мин, а пока использует другие слоты. ${HERE.ru}`],
    startWaits: [null, `Папка проекта сейчас на ветке {on}, а этот прогон работает на {want}. turbo не начинает ничего нового, пока она не вернётся; то, что идёт, продолжается. ${HERE.ru}`],
    autoAnswered: [null, (v) => `${v('question')} → ${v('option')}. Чтобы отменить, скажите об этом в чате проекта с Claude.`],
  },
};
// Every notification's key: test/lead-texts.test.mjs walks them.
export const MESSAGE_KEYS = Object.freeze(Object.keys(M.en));

// The words for what other modules pass in English or as turbo's ids, per language: the supervisor's own needs-owner
// reasons, owner-tick's question headers, push's gh error.
const W = {
  en: {
    plan: (plan, task) => `plan ${plan}, task ${task}`,
    markup: 'Lane markup',
    humanCheck: 'it needs your manual check',
    undelivered: (why) => `your answers did not reach the phase's session (${why})`,
    ghError: '; last gh error: ',
    stopWhy: { failed: 'its session failed', noProgress: 'no progress after restarts', launch: 'its session could not start', missing: 'it is no longer in the roadmap', untrusted: 'its slot is not trusted (open claude there once and accept the trust dialog)', usageLimit: "the account's usage limit did not reset in the waits turbo allows", network: 'Claude Code keeps losing its connection to the API' },
  },
  ru: {
    plan: (plan, task) => `план ${plan}, задача ${task}`,
    markup: 'Разметка полос',
    humanCheck: 'нужна ваша ручная проверка',
    undelivered: (why) => `ваши ответы не дошли до сессии фазы (${why})`,
    ghError: '; последняя ошибка gh: ',
    stopWhy: { failed: 'её сессия завершилась сбоем', noProgress: 'нет продвижения после перезапусков', launch: 'её сессия не запускается', missing: 'её больше нет в ROADMAP.md', untrusted: 'слоту нет доверия (откройте там claude один раз и подтвердите доверие)', usageLimit: 'лимит подписки не сбросился за все ожидания, которые turbo допускает', network: 'Claude Code всё время теряет связь с API' },
  },
};

const LEAD_W = {
  en: overlay(W.en, { stopWhy: { untrusted: 'Claude Code does not trust its working folder yet' } }),
  ru: overlay(W.ru, { stopWhy: { untrusted: 'Claude Code пока не доверяет её рабочей папке' } }),
};

// Why the supervisor stopped a lane alone (lane.halted.why, a word of its own) in the words of its notice; any other as it is.
export const stopWords = (lang, why, { lead = false } = {}) => (lead ? LEAD_W : W)[lang === 'ru' ? 'ru' : 'en'].stopWhy[why] ?? why;

// One parked phase or several, by the list the supervisor gives (`3, 4`).
const several = (v) => v('phases').includes(',');
const parkedWords = (v, lang) => (lang === 'ru' ? `${several(v) ? 'Фазы' : 'Фаза'} ${v('phases')} ${several(v) ? 'отложены' : 'отложена'}` : `${several(v) ? 'Phases' : 'Phase'} ${v('phases')} ${several(v) ? 'are' : 'is'} parked`);

// A text ends in a full stop unless it ends in one already (a question listed last ends in ?).
const sentence = (s) => (/[.?!…]$/.test(s) ? s : `${s}.`);

// A lane's needs-owner reason in words. /turbo-phase stops for a question with `owner question <plan>-t<n>`, turbo-run
// ask with `owner question ask-<k>` (v0.3.3; its plain question goes out as questionsReady): the title
// says a question waits, so that goes (the pane's laneReason) and what follows it stays. The supervisor's own reasons
// (lib/supervisor.mjs) in words, without the question and session ids; any other reason is the lane's, as written.
function reasonWords(w, reason) {
  const s = reason.replace(/^owner questions?\s+(?:[\w.-]+-t\d+|ask-\d+)\b\s*:?\s*/i, '').trim().replace(/\.+$/, '');
  if (s === 'human verification') return w.humanCheck;
  const lost = /^the answers to .+ did not reach session \S+ \((.*)\)$/.exec(s);
  return lost ? w.undelivered(lost[1]) : s;
}

// owner-tick's list `<plan> T<task>: <question>; …` with the plan and task in words
const listWords = (w, list) => list.replace(/(^|; )([\w.-]+) T(\d+): /g, (_, at, plan, task) => `${at}${w.plan(plan, task)}: `);

const PREPARE = {
  laneNeedsOwner: { reason: reasonWords },
  questionsReady: { list: listWords },
  laneStopped: { why: (w, why) => w.stopWhy?.[why] ?? why },
  ciTimeout: { error: (w, error) => (error.startsWith(W.en.ghError) ? `${w.ghError}${error.slice(W.en.ghError.length)}` : error) },
};

// The variables that are the owner's own card (a question, an option): a command in one is theirs to run or to choose, and
// a part cut out of it changes what they are asked.
const OF_THE_CARD = new Set(['list', 'question', 'option']);

// lead: Claude leads the project (lib/lead.mjs leads): turbo's own reasons and errors lose the parts that name a command,
// once they are in words (prepare tells turbo's reason by the very bracket that names one).
export function msg(lang, key, vars = {}, { lead = false } = {}) {
  const table = Object.hasOwn(M, lang) ? M[lang] : M.en;
  const pair = Object.hasOwn(table, key) ? table[key] : Object.hasOwn(M.en, key) ? M.en[key] : null;
  if (!pair) return { title: String(key), body: '' };
  const w = (lead ? LEAD_W : W)[Object.hasOwn(table, key) && Object.hasOwn(W, lang) ? lang : 'en'];
  const prepare = Object.hasOwn(PREPARE, key) ? PREPARE[key] : {};
  // every variable cleaned (terminal escapes, controls, bidi overrides): a reason or an error is the repository's text
  const v = (k) => {
    const raw = clean(String(vars?.[k] ?? ''));
    const s = Object.hasOwn(prepare, k) ? prepare[k](w, raw) : raw;
    return lead && !OF_THE_CARD.has(k) ? withoutCommands(s) : s;
  };
  const fill = (t) => (typeof t === 'function' ? t(v) : t.replace(/\{(\w+)\}/g, (_, k) => v(k)));
  const own = lead ? LEAD[Object.hasOwn(M, lang) ? lang : 'en'][key] : null;
  const [t, b] = own ? [own[0] ?? pair[0], own[1]] : pair;
  // reconcile R12: the annotate pseudo-phase (its job's questions and needs) is the lane markup, never «phase annotate»
  const title = String(vars?.phase ?? '') === 'annotate' ? fill(t).replace(/^(?:Phase|Фаза) annotate\b/, w.markup) : fill(t);
  return { title, body: fill(b) };
}
