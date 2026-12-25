import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { attendMark } from './attend.mjs';
import { runnerAlive, runningBuilds } from './build-lane.mjs';
import { readJson } from './fsx.mjs';
import { laneCwd, laneLabel, supervisorLanes } from './lanes-state.mjs';
import { claudeHome, isSlot, runDir, stateRoot } from './paths.mjs';
import { aheadRecords, aheadRunner, aheadWorking } from './slice-ahead.mjs';
import { readSlotRecord } from './slots.mjs';
import { laneSessionIds } from './transcripts.mjs';
import { ancestorPids } from './worktrees.mjs';

// What only the owner does (an answer, taking one back, what the push scan stopped, parking a phase, a note to one, sending
// a report; since v0.13.4 also what changes how turbo works here: config, adopt, lean, away, lanes) is refused to turbo's own
// sessions. Until v0.13.3 each command had its own look at who calls, most of them at one variable of the environment, which a
// session can clear for the command it starts; and the short sessions of the build path were recognised by nothing else. One
// look now, by four signs:
// - the marks in the environment, a lane's and a build's (TURBO_LANE, TURBO_BUILD_LANE);
// - the folder: only turbo's sessions work in a slot, but for the sitting the owner holds there (attend);
// - the session, as Claude Code names it, against those turbo recorded: the lanes' and the build's;
// - the processes above this one: a session of a build runs under the build's own process, and no variable changes that.
//   Asked last, and only while a build of the project runs, for it costs a look at the process table. It is a help, no
//   proof: on Windows the chain breaks by itself where Git Bash runs a command under env and has more to do on that line
//   (`env -u X node …; true`), for it replaces its own process on the way and the parent Windows recorded is gone. A broken
//   chain refuses nothing: the owner's own Git Bash looks the same.
// It is a fence, not a wall: a session runs with the user's own rights, and one that clears every mark and loses that
// chain, by chance or on purpose, or that writes turbo's files itself, is not seen here. What such a file changes in a lane's branch never reaches the main branch
// (lib/main-owns.mjs).

// F1: the session a command runs in, as Claude Code names it: CLAUDE_CODE_SESSION_ID (the Bash tool's, as turbo-run
// context reads it) and the job id of CLAUDE_JOB_DIR (a background job's). Either may be absent (a plain terminal).
export const SESSION_ID = /^[A-Za-z0-9_-]{1,64}$/;
export function callerSessionIds(env) {
  const jobDir = String(env.CLAUDE_JOB_DIR ?? '');
  return [String(env.CLAUDE_CODE_SESSION_ID ?? ''), jobDir ? path.basename(jobDir) : ''].filter((id) => SESSION_ID.test(id));
}

// The sessions a build recorded, of its steps and of its parts of the work, and the one that writes the next phase's plans
// ahead: [{ phase, ids: Set }]
const BUILD_STATE = /^build-p(.+)\.json$/;
function buildSessions(root) {
  let names = [];
  try {
    names = fs.readdirSync(runDir(root));
  } catch {
    return [];
  }
  const values = (o) => (o !== null && typeof o === 'object' ? Object.values(o) : []);
  const builds = names.map((n) => BUILD_STATE.exec(n)?.[1]).filter(Boolean).map((phase) => {
    const s = readJson(path.join(runDir(root), `build-p${phase}.json`), null);
    return { phase, sessions: [...values(s?.steps).map((x) => x?.session), ...values(s?.slices).flatMap((x) => values(x?.sessions))] };
  });
  return [...builds, ...aheadRecords(root).map((r) => ({ phase: r.phase, sessions: [r.session] }))]
    .map(({ phase, sessions }) => ({ phase, ids: new Set(sessions.map((x) => x?.id).filter((id) => typeof id === 'string' && SESSION_ID.test(id))) }));
}

// The lane whose session one of ids is: a lane of supervisor.json by its job id, a session its job state or its transcript
// names, or a session named after the job (a job's first transcript); or a phase whose build recorded it. Else null.
export function laneOfSession(root, env, ids) {
  if (!ids.length) return null;
  const home = claudeHome(env);
  for (const lane of supervisorLanes(readJson(path.join(runDir(root), 'supervisor.json'), null), root)) {
    const job = String(lane.sessionId ?? '');
    if (!SESSION_ID.test(job)) continue;
    const known = laneSessionIds({ home, root: laneCwd(root, lane), jobId: job });
    if (ids.some((id) => known.has(id) || (job.length >= 8 && id.startsWith(job)))) return lane;
  }
  const build = buildSessions(root).find((b) => ids.some((id) => b.ids.has(id)));
  return build ? { job: 'phase', phase: build.phase } : null;
}

// The phase whose build, or whose plans being written ahead, this very process runs under, or null. A process table that
// cannot be read, or not in time, proves nothing.
const TABLE_MS = 10000;
const above = () => ancestorPids(process.pid, { exec: (cmd, args, opts) => execFileSync(cmd, args, { ...opts, timeout: TABLE_MS, killSignal: 'SIGKILL' }) });
function buildAbove(root, ancestors) {
  const ahead = aheadRecords(root).filter(aheadWorking).map((r) => ({ phase: r.phase, run: readJson(aheadRunner(root, r.phase), null) })).filter(({ run }) => runnerAlive(run)).map(({ phase, run }) => ({ phase, pid: run.pid }));
  const running = [...runningBuilds(root), ...ahead];
  if (!running.length) return null;
  const up = new Set(ancestors());
  return running.find((b) => up.has(b.pid))?.phase ?? null;
}

// Whether a session of turbo's own calls: null (the owner's session, a terminal, the pane), or how it was told:
// { mark: true } | { slot: the main folder } | { lane } (the lane whose session it is, or runs under).
// root: the project, null outside one (the marks alone tell then). ancestors: for tests
export function laneCaller(root, env = process.env, { ancestors = above } = {}) {
  if (env.TURBO_LANE || env.TURBO_BUILD_LANE) return { mark: true };
  if (!root) return null;
  if (isSlot(root)) {
    const phase = readSlotRecord(root)?.job?.phase;
    if (!phase || !attendMark(root, phase)) return { slot: stateRoot(root, env) };
  }
  const lane = laneOfSession(root, env, callerSessionIds(env));
  if (lane) return { lane };
  const phase = buildAbove(root, ancestors);
  return phase === null ? null : { lane: { job: 'phase', phase } };
}

// Why turbo's own session may not do it, for a command's output, or null where the owner calls. never: what a lane never
// does, a whole clause; owners: the same as what is the owner's
export function refusedToLanes(root, env, { never, owners = never }, deps = {}) {
  const who = laneCaller(root, env, deps);
  if (!who) return null;
  if (who.lane) return `this is the session of the lane of ${laneLabel(who.lane)}: ${owners}`;
  return who.slot ? `${never} (this folder is a lane's slot; the owner runs the command in the project's main folder, ${who.slot})` : never;
}
