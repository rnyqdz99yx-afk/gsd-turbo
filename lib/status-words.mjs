import { LIMIT_MAX_WAITS } from './headless.mjs';
import { stopWords } from './messages.mjs';

// A lane's wait for the usage limit (lane.limit); v0.13.2: unread, a reset turbo could not read: until is only the next try.
// #68: kind network: the API could not be reached, from: since when.
// outage: which one with no progress between them, from the second on, goesOn: the end of its gap (lib/headless.mjs networkWait).
const limitText = ({ resets, id, until, unread, kind, from, outage, goesOn }) => (kind === 'network' && outage
  ? `waits for the network: the connection to the API broke off, outage ${outage} of ${LIMIT_MAX_WAITS} with no progress between them: the supervisor goes on with session ${id} at ${Date.parse(goesOn) > Date.now() ? goesOn : until}`
  : kind === 'network'
  ? `waits for the network: the API cannot be reached${from ? ` since ${from}` : ''}: the supervisor goes on with session ${id} once it can, and tries it again after ${until} at the latest`
  : kind
  ? `${kind === 'auth' ? 'waits for the login: Claude Code is signed out (/login)' : 'waits for the account: its payment or credit has to be settled'}: the supervisor tries session ${id} again after ${until}, then every hour`
  : unread ? `waits for the account's usage limit to reset (${resets ? `resets ${resets}, which turbo cannot read` : 'it named no reset time'}): the supervisor tries session ${id} again after ${until}, then every hour`
  : `waits for the account's usage limit to reset (resets ${resets || 'at a time it did not name'}): the supervisor resumes session ${id} after ${until}`);
// Why a lane stopped, in the words of its notice (status --json keeps the id). #68: one that lost the network for good names
// its last API error.
const haltedOn = (why, error, lead = false) => `${stopWords('en', why, { lead })}${why === 'network' && error ? `: ${error}` : ''}`;
const already = ({ kind, outage }) => (kind === 'network' ? (outage ? 'at once' : 'back already') : kind ? 'done already' : 'renewed sooner');

// The lines of turbo-run status (and of the commands that print it) that say what to do next: with the command to type,
// or, where Claude leads the project (lib/lead.mjs), who does it. In that way the person reads status too, and knows no
// command; the leading session finds them in the turbo-controller skill, section The full way. In English but for the
// lines the owner's language has always had.
const COMMANDS = {
  damaged: (d) => `supervisor: state damaged (supervisor.json: ${d.why}${d.at ? `, last changed ${d.at}` : ''}), most likely by a machine crash; nothing runs the lanes. turbo-run start keeps the file aside and rebuilds the lanes from the slots and the lane sessions`,
  whenStarted: 'taken when the supervisor starts (turbo-run start)',
  onceRuns: 'once a supervisor runs: turbo-run start',
  held: (held) => `held: phase ${held} attended in the owner's session; no lane runs until turbo-run attend <phase> --done`,
  watch: (id) => `watch: claude attach ${id}`,
  limit: (lim) => `${limitText(lim)}; ${already(lim)}: turbo-run limit-reset`,
  // #55 (lib/supervisor.mjs permissionStep)
  permission: (what, id, since) => `waits since ${since} on a permission prompt nobody can see${what ? `: ${what}` : ''}; to answer it: claude attach ${id}`,
  attendedLane: (n, slot) => `attended in the owner's session: cd "${slot}" && claude (hand it back: turbo-run attend ${n} --done)`,
  halted: (n, why, error) => `stopped (${haltedOn(why, error)}): ${why === 'network' ? 'check the connection, then ' : ''}try again with turbo-run resume ${n}`,
  attended: (a) => `attended: phase ${a.phase}${a.at ? ` since ${a.at}` : ''} in the owner's session (hand it back: turbo-run attend ${a.phase} --done)`,
  parked: (n, at) => `parked: phase ${n}${at ? ` since ${at}` : ''}: turbo never starts it while it is parked, and the phases after it do not wait for it (take it back: turbo-run park ${n} --undo)`,
  gatesOff: (n) => `gates off: phase ${n} (run: turbo-run gates restore ${n})`,
  docsOff: (n) => `docs commits off: phase ${n} (run: turbo-run gates docs-restore ${n})`,
  // v0.11.5: a phase lane whose merge went into main and waits because GSD would not complete the phase (lib/merge.mjs
  // closeRefused); a resume asked or armed for it redoes the end of the merge (#12), it relaunches nothing
  closeHeld: {
    en: (n, why) => `merged into the main branch, but GSD refused to complete phase ${n}: ${why}. Fix that in the main branch, then run turbo-run resume ${n}; the other phases go on`,
    ru: (n, why) => `влита в основную ветку, но GSD отказался завершить фазу ${n}: ${why}. Исправьте это в основной ветке, затем запустите turbo-run resume ${n}; остальные фазы идут дальше`,
  },
  closeResumed: {
    en: (running) => `resume asked: ${running ? 'the running supervisor' : 'the supervisor, once started (turbo-run start),'} checks GSD's verification again and completes the merge when it passes; the lane is not relaunched`,
    ru: (running) => `возобновление запрошено: ${running ? 'работающий супервизор' : 'супервизор после запуска (turbo-run start)'} снова проверит верификацию GSD и завершит слияние, когда она пройдёт; полоса не перезапускается`,
  },
  question: { en: (q) => `owner question: phase ${q.phase} — ${q.text} (answer: /turbo-autonomous answer)`, ru: (q) => `вопрос к вам: фаза ${q.phase} — ${q.text} (ответить: /turbo-autonomous answer)` },
  // v0.13.3 (lib/lead.mjs asks): a project that came from somewhere else; each line on its own: a clone has no leader yet
  open: {
    en: { work: 'nobody has agreed on this computer yet that turbo works in this project: until somebody does, nothing of it runs; Claude asks for that yes in a chat of this project', lead: 'its settings say that Claude leads this project, and nobody has agreed to that on this computer yet: until somebody does, no run starts; Claude asks for that yes in a chat of this project' },
    ru: { work: 'на этом компьютере ещё никто не согласился, чтобы turbo работал в этом проекте: до этого ничего из него не запускается; спросит Claude в чате этого проекта', lead: 'по настройкам этот проект ведёт Claude, но на этом компьютере на это ещё никто не согласился: до этого работа не начнётся; спросит Claude в чате этого проекта' },
  },
  away: { en: (since) => `away: since ${since}; when you are back: turbo-run back`, ru: (since) => `режим «ушёл»: с ${since}; когда вернётесь: turbo-run back` },
  auto: { en: (a) => `auto-answered: phase ${a.phase} — ${a.question} → ${a.option} (undo: ${a.undo})`, ru: (a) => `принято автоматически: фаза ${a.phase} — ${a.question} → ${a.option} (отменить: ${a.undo})` },
  stopped: { en: () => null, ru: () => null },
  back: { en: (id) => `back to this chat: claude -r (pick it by its title) or claude --resume ${id}`, ru: (id) => `вернуться в этот чат: claude -r (выбрать по названию) или claude --resume ${id}` },
};
const LEAD = {
  ...COMMANDS,
  damaged: (d) => `supervisor: state damaged (supervisor.json: ${d.why}${d.at ? `, last changed ${d.at}` : ''}), most likely by a machine crash; nothing runs the lanes until Claude starts the run again: the start keeps the file aside and rebuilds the lanes from the slots and the lane sessions`,
  whenStarted: 'taken when the supervisor starts',
  onceRuns: 'once a supervisor runs',
  held: (held) => `held: phase ${held} is in a live sitting with the user; no lane runs until Claude hands it back`,
  watch: () => null,
  limit: (lim) => `${limitText(lim)}; ${already(lim)}: the user tells Claude in the project's chat`,
  permission: (what, id, since) => `waits since ${since} on a permission prompt nobody can see${what ? `: ${what}` : ''}; turbo wakes the session once, else Claude deals with it`,
  attendedLane: (n, slot) => `a live sitting with the user, conducted by Claude in ${slot}`,
  halted: (n, why, error) => `stopped (${haltedOn(why, error, true)}): Claude starts it again once the cause is gone`,
  attended: (a) => `attended: phase ${a.phase}${a.at ? ` since ${a.at}` : ''}: its live sitting is Claude's to go on with, in the project's chat`,
  parked: (n, at) => `parked: phase ${n}${at ? ` since ${at}` : ''}: turbo never starts it while it is parked, and the phases after it do not wait for it; it goes on when the user says so in the project's chat`,
  gatesOff: (n) => `gates off: phase ${n} (GSD's own checks; Claude puts them back)`,
  docsOff: (n) => `docs commits off: phase ${n} (Claude puts them back)`,
  closeHeld: {
    en: (n, why) => `merged into the main branch, but GSD refused to complete phase ${n}: ${why}. Claude sees to it in the main branch; the other phases go on`,
    ru: (n, why) => `влита в основную ветку, но GSD отказался завершить фазу ${n}: ${why}. Этим займётся Claude в основной ветке; остальные фазы идут дальше`,
  },
  closeResumed: {
    en: (running) => `resume asked: ${running ? 'the running supervisor' : 'the supervisor, once started,'} checks GSD's verification again and completes the merge when it passes; the lane is not relaunched`,
    ru: (running) => `возобновление запрошено: ${running ? 'работающий супервизор' : 'супервизор после запуска'} снова проверит верификацию GSD и завершит слияние, когда она пройдёт; полоса не перезапускается`,
  },
  question: { en: (q) => `owner question: phase ${q.phase} — ${q.text} (answer on the card or in the project's chat)`, ru: (q) => `вопрос к вам: фаза ${q.phase} — ${q.text} (ответить: на карточке или в чате проекта)` },
  away: { en: (since) => `away: since ${since}; when you are back, write in the project's chat`, ru: (since) => `режим «ушёл»: с ${since}; когда вернётесь, напишите в чат проекта` },
  auto: { en: (a) => `auto-answered: phase ${a.phase} — ${a.question} → ${a.option} (to take it back, say so in the project's chat)`, ru: (a) => `принято автоматически: фаза ${a.phase} — ${a.question} → ${a.option} (чтобы отменить, скажите об этом в чате проекта)` },
  // the session that leads starts no run the user stopped, so status says whose stop it was
  stopped: { en: (s) => (s.by === 'agent' ? `stopped by Claude${s.at ? ` at ${s.at}` : ''} for its own work: it starts the run again itself` : `stopped at the user's word${s.at ? ` at ${s.at}` : ''}: it starts again when the user says so`), ru: (s) => (s.by === 'agent' ? `остановлено Claude${s.at ? ` в ${s.at}` : ''} для своей работы: он сам запустит снова` : `остановлено по слову пользователя${s.at ? ` в ${s.at}` : ''}: снова начнётся, когда он скажет`) },
  // the start page and the journal bring a new chat to the same place
  back: { en: () => null, ru: () => null },
};
export const statusWords = (lead) => (lead ? LEAD : COMMANDS);
