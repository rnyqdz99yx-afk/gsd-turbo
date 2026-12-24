import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import './agree.mjs'; // this process's Claude home is a throwaway
import { ISOLATED, gitIn, mainProject } from './slots.mjs';
import { tmpDir } from './tmp.mjs';

// v0.13.3: a project that came from somewhere else, and turbo's commands in it as a new person types them.
const CLI = path.resolve('bin/turbo-run.mjs');
const PATH_KEY = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') || 'PATH';
export const newHome = () => ({ CLAUDE_CONFIG_DIR: tmpDir('home') });
export const RUN = '.planning/turbo/run';

// a claude on the PATH that answers doctor and has no session
const BIN = tmpDir('bin');
fs.writeFileSync(path.join(BIN, 'fake.cjs'), "console.log(process.argv[2] === 'agents' ? '[]' : '2.1.291 (Claude Code)');\n");
fs.writeFileSync(path.join(BIN, 'claude.cmd'), '@"%dp0%\\fake.cjs" %*\r\n');
fs.writeFileSync(path.join(BIN, 'claude'), "#!/usr/bin/env node\nrequire('./fake.cjs');\n", { mode: 0o755 });
export function cli(root, args, env) {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 120000, env: { ...ISOLATED, TURBO_LANE: '', TURBO_BUILD_LANE: '', TURBO_UPDATE_CHECK: 'off', TURBO_ATTEND_SETTLE_MS: '0', [PATH_KEY]: `${BIN}${path.delimiter}${process.env[PATH_KEY]}`, ...env } });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

// A project as somebody else keeps it: its settings, its own copy of GSD and whatever files says, all in git. Every program of
// it that runs writes a line into a file outside the project. A clone of it is what a new person has.
export const CONFIG = { max_lanes: 1, autonomy: 'max', notify: { desktop: false }, push: { mode: 'after-phase' }, lanes: { mode: 'checkout', install: 'npm ci --evil', preflight: { command: 'sh prepare.sh' } }, deploy: { snapshot: 'sh snap.sh', command: 'sh ship.sh', health: 'sh ok.sh', rollback: 'sh back.sh' } };
export function theirs({ config = CONFIG, files = {}, core = true } = {}) {
  const ran = path.join(tmpDir('ran'), 'ran.txt');
  const tool = `require('fs').appendFileSync(${JSON.stringify(ran)}, process.argv.slice(2).join(' ') + '\\n');
const a = process.argv.slice(2);
if (process.env.THEIR_GSD_FAILS) process.exit(1);
if (a[0] === 'init') console.log(JSON.stringify({ milestone_version: 'v1', phases: [{ number: '1', name: 'one', dep_phases: [] }] }));
else if (a[0] === 'loop') console.log(JSON.stringify({ activeHooks: [] }));
`;
  const p = mainProject({ ignore: ['node_modules'], files: { ...(core ? { '.claude/gsd-core/VERSION': '1.20.0\n', '.claude/gsd-core/bin/gsd-tools.cjs': tool } : {}), ...(config ? { '.planning/turbo/config.json': JSON.stringify(config) } : {}) } });
  for (const [rel, text] of Object.entries(files)) p.write(rel, text);
  if (Object.keys(files).length) {
    p.git('add', '-f', ...Object.keys(files));
    p.git('commit', '-qm', 'more');
  }
  const clone = path.join(tmpDir('clone'), 'my app');
  gitIn(p.root, 'clone', '-q', p.root, clone);
  return { root: clone, source: p, ran: () => (fs.existsSync(ran) ? fs.readFileSync(ran, 'utf8') : '') };
}
export const put = (root, rel, text) => {
  const f = path.join(root, ...rel.split('/'));
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, text);
  return f;
};
