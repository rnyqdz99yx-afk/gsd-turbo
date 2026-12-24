// The flags every turbo-run command knows, in one place: a name that ends in = takes the next argument as its value.
// --project <root> belongs to every command and is not listed. A command with subcommands whose flags differ has a row
// each ('' where none is named: report --summary …); a subcommand not listed is the command's own usage error.
//
// Hunt of 2026-12-24: each parser dropped what it did not know, so `lanes remove --dry-run` removed every free slot,
// `lean off --dry-run` committed and `report send <id> --dry-run` filed the public issue, all with exit 0. v0.11.10 had
// closed that for start and stop only (a probe of the usage ran the commands). bin/turbo-run.mjs now refuses an unknown
// flag before the command does anything. A flag added to a parser is added here: test/cli-flags.test.mjs holds the rows
// against the parsers, the usage lines and every call turbo's own skills, roles, pane and supervisor make.
export const FLAGS = Object.freeze({
  doctor: ['--json', '--full-test'],
  init: ['--lang=', '--autonomy='],
  start: ['--from=', '--to=', '--only=', '--all', '--autostart', '--plan-only'],
  daemon: ['--mode=', '--from=', '--to=', '--only=', '--all', '--autostart', '--plan-only'],
  status: ['--json', '--watch'],
  view: ['--json', '--watchdog'],
  stop: ['--by='],
  'limit-reset': [],
  wait: ['--once', '--quiet-min='],
  notify: [],
  resume: ['--start'],
  attend: ['--done'],
  away: ['--set', '--json'],
  back: ['--json'],
  brief: ['--json', '--all-notes', '--session-start', '--cached-only'],
  context: ['--json'],
  'lane-status': ['--reason=', '--base=', '--job=', '--questions='],
  annotate: ['--json', '--relax='],
  lock: ['--wait-seconds='],
  unlock: ['--wait-seconds='],
  lanes: ['--no-trust-write'],
  'test-changed': ['--only=', '--merge='],
  autostart: [],
  adopt: ['--json', '--lang=', '--answers=', '--plan-sha='],
  'exec-whatif': ['--json', '--no-transcripts', '--max-executors=', '--tail-minutes=', '--merge-minutes=', '--minutes=', '--edges=', '--max-lead=', '--max-gap='],
  lean: { status: ['--json'], apply: ['--dry-run'], off: [] },
  report: { '': ['--summary=', '--title='], list: [], show: [], describe: ['--summary='], send: [], drop: [] },
  'install-host': [],
  // the phase commands (lib/cli-phase.mjs)
  'phase-step': ['--done=', '--note=', '--attempt=', '--check=', '--plan-checked', '--reset', '--prep', '--json'],
  staleness: ['--json', '--record', '--record-all', '--verification'],
  gates: [],
  jobs: ['--json'],
  // --absent is gone; the command says what replaced it
  uat: ['--json', '--command=', '--log=', '--results=', '--rulings', '--reason=', '--answer=', '--commit=', '--file=', '--grep=', '--grep-absent=', '--regex', '--absent'],
  'state-sync': ['--no-commit'],
  inbox: ['--json'],
  'push-request': ['--at=', '--wait'],
  'push-allow': [],
  questions: ['--json', '--open', '--class=', '--preanswers=', '--stop=', '--agent=', '--unmet', '--kind=', '--question=', '--context=', '--deliver', '--delivered=', '--path='],
  answer: ['--option=', '--text=', '--by=', '--rev=', '--undo'],
  'prep-answer': ['--file=', '--text=', '--by='],
  ask: ['--question=', '--context=', '--option=', '--recommended=', '--action=', '--sign=', '--about-review', '--auto-ok', '--keep-running', '--json'],
  'owner-gaps': ['--review=', '--gap='],
  'agent-tail': ['--json'],
  integrate: ['--hold', '--keep-resolution'],
  'plan-drafts': ['--plan', '--drafting=', '--drafted=', '--reconcile=', '--reconciled=', '--verdict=', '--promote=', '--replan=', '--reason=', '--json'],
  park: ['--undo'],
  note: ['--gap', '--file='],
  // these refuse what they do not know by themselves, with their own words (SELF_REFUSING)
  update: ['--check', '--dry-run'],
  config: ['--json', '--dry-run', '--yes', '--deploy', '--no-deploy', '--no-folder', '--with=', '--without='],
  journal: ['--dry-run', '--replace-now'],
  cost: ['--json', '--log', '--compare='],
  build: ['--resume', '--json'],
  'slice-ahead': ['--started='],
  worktrees: ['--dry-run'],
});
// v0.13.3: the commands that run something of the project or start a session in it: the bin runs none of them, start and the
// daemon it spawns before all, until somebody on this computer agreed to turbo's work there (bin/turbo-run.mjs yesNeeded,
// which also names the subcommands that count). phase-step is among them because a phase run by hand records its steps with it. A
// command added to FLAGS is put here, or into the list of the others in
// test/agreed.test.mjs.
export const NEEDS_YES = new Set(['start', 'daemon', 'resume', 'attend', 'lanes', 'annotate', 'lean', 'build', 'install-host', 'slice-ahead', 'phase-step']);
export const SELF_REFUSING = new Set(['update', 'config', 'journal', 'cost', 'build', 'slice-ahead', 'worktrees']);

const rowsOf = (cmd) => {
  const own = Object.hasOwn(FLAGS, cmd ?? '') ? FLAGS[cmd] : [];
  return Array.isArray(own) ? { '': own } : own;
};
// The flags of a command that take a value, --project among them. One name never takes a value in one subcommand and
// none in another of the same command.
export function valueFlags(cmd) {
  return new Set(['--project', ...Object.values(rowsOf(cmd)).flat().filter((f) => f.endsWith('=')).map((f) => f.slice(0, -1))]);
}

// The command's positional arguments: no flag, no value of one.
export function positional(cmd, args) {
  const values = valueFlags(cmd);
  const out = [];
  for (let i = 0; i < args.length; i++) {
    if (values.has(args[i])) i++;
    else if (!args[i].startsWith('--')) out.push(args[i]);
  }
  return out;
}

// The project a command names with --project, '' without one: read in order, the value of another flag of the command
// skipped, so an answer text or a reason that says --project names none, and nothing after -- is a flag.
export function projectNamed(cmd, args) {
  const values = valueFlags(cmd);
  for (let i = 0; i < args.length && args[i] !== '--'; i++) {
    if (args[i] === '--project') return args[i + 1] ?? '';
    if (values.has(args[i])) i++;
  }
  return '';
}

// The first argument that is no flag of the command (-- itself too: no command reads one), or null.
export function unknownFlag(cmd, args) {
  if (!Object.hasOwn(FLAGS, cmd ?? '') || SELF_REFUSING.has(cmd)) return null;
  const rows = rowsOf(cmd);
  const [sub] = positional(cmd, args);
  const known = new Set(['--project', ...(Object.hasOwn(rows, sub ?? '') ? rows[sub ?? ''] : rows[''] ?? Object.values(rows).flat()).map((f) => f.replace(/=$/, ''))]);
  const values = valueFlags(cmd);
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith('--') && !known.has(args[i])) return args[i];
    if (values.has(args[i])) i++;
  }
  return null;
}

// A usage line made from the row, for a command that has none of its own (status, brief, away).
export const flagUsage = (cmd) => `${cmd}${[...new Set(Object.values(rowsOf(cmd)).flat())].map((f) => ` [${f.endsWith('=') ? `${f.slice(0, -1)} <value>` : f}]`).join('')}`;
