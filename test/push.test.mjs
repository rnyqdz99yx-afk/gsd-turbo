import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { tmpDir, tmpGitRepo } from './helpers/tmp.mjs';
import { createGit, scanRange, scanFingerprint, allowFile, allowRefusal, readAllowed, requestPush, requestFile, recordFile, pushTick, describeRecord, raisePushCard, hardHits, standingRefusals } from '../lib/push.mjs';
import { lineRuleIsSoft } from '../lib/push-guard.mjs';
import { SECRET_RULES } from '../lib/secrets.mjs';
import { DEFAULTS, pushSettings } from '../lib/config.mjs';
import { readJson, writeJsonAtomic } from '../lib/fsx.mjs';
import { readInbox, inboxFile } from '../lib/inbox.mjs';
import { readQuestions, writeQuestions } from '../lib/questions.mjs';
import { openQuestions, pushOf } from '../lib/view.mjs';
import { AnswerRefused, answerQuestion, deliveries } from '../lib/answers.mjs';
import { autoChoice } from '../lib/auto-answer.mjs';
import { runPhaseCommand } from '../lib/cli-phase.mjs';
import { telegramTick } from '../lib/telegram.mjs';
import { render, spanText } from '../mod/hooks/view-model.mjs';

// built at run time: no token-shaped literal in this file
const GH = `ghp_${'a1B2'.repeat(9)}`;
// a URL with credentials, joined at run time like the token
const CRED_URL = `https://bob:${'s3cretpw'}@example.com/r.git/`;
const SETTINGS = pushSettings({ mode: 'after-wave', ci: 'none' });
// the owner's allow files live under turbo's own directory: a throwaway one for this file
process.env.CLAUDE_CONFIG_DIR = tmpDir('home');

// A repository with a temporary local bare remote: no network, nothing outside the temp directory.
function pushRepo() {
  const root = tmpGitRepo();
  const env = { ...process.env, GIT_CONFIG_GLOBAL: path.join(root, '.git', 'no-global-config'), GIT_CONFIG_NOSYSTEM: '1' };
  const sh = (...a) => execFileSync('git', a, { cwd: root, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const bare = path.join(tmpDir('bare'), 'remote.git');
  sh('init', '-q', '--bare', '-b', 'main', bare);
  fs.mkdirSync(path.join(root, '.planning', 'turbo', 'run'), { recursive: true });
  fs.writeFileSync(path.join(root, '.planning', 'turbo', '.gitignore'), 'run/\nlogs/\nlocks/\n');
  sh('add', '-A');
  sh('commit', '-q', '-m', 'turbo files');
  sh('remote', 'add', 'origin', bare);
  sh('push', '-q', 'origin', 'main');
  const commit = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
    sh('add', '-A');
    sh('commit', '-q', '-m', `change ${file}`);
    return sh('rev-parse', 'HEAD');
  };
  const remoteHead = () => sh('ls-remote', bare, 'refs/heads/main').split(/\s/)[0];
  return { root, bare, env, sh, commit, remoteHead, git: createGit(root, { env }) };
}

test('createGit: argument array, no shell, never a credential prompt, a time limit, masked one-line errors', () => {
  const calls = [];
  const git = createGit('/proj', { exec: (cmd, args, opts) => { calls.push({ cmd, args, opts }); return 'ok\n'; }, env: { KEEP: '1' } });
  assert.equal(git(['status'], { timeout: 1234 }), 'ok\n');
  const c = calls[0];
  assert.equal(c.cmd, 'git');
  assert.equal(c.args.at(-1), 'status');
  assert.ok(c.args.includes('core.quotepath=false'));
  // a signature check never prints into what turbo parses
  assert.ok(c.args.includes('log.showSignature=false'));
  assert.deepEqual([c.opts.cwd, c.opts.shell, c.opts.timeout, c.opts.env.KEEP, c.opts.env.GIT_TERMINAL_PROMPT, c.opts.env.GCM_INTERACTIVE], ['/proj', undefined, 1234, '1', '0', 'never']);
  assert.equal((createGit('/proj', { exec: (cmd, args, opts) => opts.timeout })(['status'])), 60000, 'a default time limit');
  // fetch and push run under lib/tree-timeout.mjs, which ends git's hooks, ssh and remote helpers at the time limit
  const net = [];
  createGit('/proj', { exec: (cmd, args, opts) => { net.push({ cmd, args, opts }); return ''; } })(['-c', 'k=v', 'push', 'origin', 'x'], { timeout: 5000 });
  const p = net.at(-1);
  assert.deepEqual([p.cmd, path.basename(p.args[0]), p.args[1], p.args[2], p.args.at(-3)], [process.execPath, 'tree-timeout.mjs', '5000', 'git', 'push']);
  assert.ok(p.opts.timeout > 5000, 'a later backstop for the wrapper itself');
  const tree = createGit('/proj', { exec: () => { throw Object.assign(new Error('x'), { status: 124, stderr: 'fatal: x\nturbo: timed out, process tree ended\n' }); } });
  assert.throws(() => tree(['fetch'], { timeout: 5000 }), (e) => e.message === 'timed out after 5 s' && e.status === null);
  const denied = createGit('/proj', { exec: () => { throw Object.assign(new Error('Command failed: git push x'), { status: 128, stderr: `remote: denied\nfatal: unable to access '${CRED_URL}': 403\n` }); } });
  assert.throws(() => denied(['push']), (e) => e.status === 128 && e.message === "remote: denied / fatal: unable to access 'https://[secret]@example.com/r.git/': 403");
  const hung = createGit('/proj', { exec: () => { throw Object.assign(new Error('x'), { code: 'ETIMEDOUT' }); } });
  assert.throws(() => hung(['fetch']), (e) => e.message === 'timed out after 60 s' && e.status === null);
});

test('createGit makes OpenSSH fail at once instead of asking for a passphrase; other ssh programs stay as configured', () => {
  // the GIT_SSH_COMMAND of a status, a fetch and a push call; configured is the project's core.sshCommand
  const run = (env, configured = '') => {
    let lookups = 0;
    const seen = [];
    const git = createGit('/proj', {
      env,
      exec: (cmd, args, opts) => {
        if (args.includes('core.sshCommand')) {
          lookups += 1;
          if (configured) return `${configured}\n`;
          throw Object.assign(new Error('x'), { status: 1 });
        }
        seen.push(opts.env.GIT_SSH_COMMAND);
        return '';
      },
    });
    for (const a of [['status'], ['fetch', 'origin'], ['push', 'origin', 'x']]) git(a);
    return { seen, lookups };
  };
  const batch = (c) => [c, `${c} -o BatchMode=yes`, `${c} -o BatchMode=yes`];
  assert.deepEqual(run({}).seen, [undefined, 'ssh -o BatchMode=yes', 'ssh -o BatchMode=yes']);
  assert.equal(run({}).lookups, 1, 'core.sshCommand is read once');
  assert.deepEqual(run({ GIT_SSH_COMMAND: 'ssh -i /k/id' }), { seen: batch('ssh -i /k/id'), lookups: 0 });
  assert.deepEqual(run({}, '"/opt/open ssh/ssh.exe" -i /k/id').seen.slice(1), batch('"/opt/open ssh/ssh.exe" -i /k/id').slice(1));
  // GIT_SSH (a program without arguments), another program or another ssh variant: left as configured
  assert.deepEqual(run({ GIT_SSH: 'plink' }).seen, [undefined, undefined, undefined]);
  assert.deepEqual(run({ GIT_SSH_COMMAND: 'plink -i k' }).seen, ['plink -i k', 'plink -i k', 'plink -i k']);
  assert.deepEqual(run({ GIT_SSH_COMMAND: 'ssh', GIT_SSH_VARIANT: 'plink' }).seen, ['ssh', 'ssh', 'ssh']);
  // a push with -c options in front is still a push
  const seen = [];
  createGit('/proj', { env: {}, exec: (cmd, args, opts) => { if (!args.includes('core.sshCommand')) seen.push(opts.env.GIT_SSH_COMMAND); return ''; } })(['-c', 'remote.origin.mirror=false', 'push', 'origin', 'x']);
  assert.deepEqual(seen, ['ssh -o BatchMode=yes']);
});

// #01123 (seen live 2026-12-17): git's whole stderr of the push that failed
const RPC_408 = 'error: RPC failed; HTTP 408 curl 22 The requested URL returned error: 408\nsend-pack: unexpected disconnect while reading sideband packet\nfatal: the remote end hung up unexpectedly\n';

test('#01123: createGit marks a fetch or a push the network cut short as transient, read in git\'s whole stderr; a failure that is the owner\'s never is', () => {
  const thrown = (args, err) => {
    try {
      createGit('/proj', { exec: (cmd, a) => { if (a.includes('core.sshCommand')) throw Object.assign(new Error('x'), { status: 1 }); throw err; } })(args);
    } catch (e) {
      return e;
    }
    return null;
  };
  const stderr = (s) => Object.assign(new Error('Command failed'), { status: 128, stderr: s });
  const push = ['-c', 'remote.origin.mirror=false', 'push', 'origin', 'x'];
  const e = thrown(push, stderr(RPC_408));
  assert.equal(e.transient, true);
  assert.equal(e.message, 'error: RPC failed; HTTP 408 curl 22 The requested URL returned error: 408 / send-pack: unexpected disconnect while reading sideband packet / fatal: the remote end hung up unexpectedly', 'git\'s words stay the reason');
  const network = [
    // the ssh line the reason's last three lines leave out
    'ssh: connect to host github.com port 22: Connection timed out\nfatal: Could not read from remote repository.\n\nPlease make sure you have the correct access rights\nand the repository exists.\n',
    "fatal: unable to access 'https://github.com/a/b.git/': Could not resolve host: github.com\n",
    "fatal: unable to access 'https://github.com/a/b.git/': Failed to connect to github.com port 443 after 21040 ms: Couldn't connect to server\n",
    "fatal: unable to access 'https://github.com/a/b.git/': Recv failure: Connection was reset\n",
    "fatal: unable to access 'https://github.com/a/b.git/': The requested URL returned error: 502\n",
    'error: RPC failed; curl 92 HTTP/2 stream 7 was not closed cleanly: CANCEL (err 8)\nfatal: early EOF\n',
    'kex_exchange_identification: read: Connection reset by peer\nfatal: Could not read from remote repository.\n',
  ];
  for (const s of network) for (const args of [push, ['fetch', '--quiet', 'origin', 'main']]) assert.equal(thrown(args, stderr(s)).transient, true, s);
  const owners = [
    // a pre-push hook's own words (the hook test below): no network failure
    "fatal: unable to access 'https://[secret]@example.com/r.git/'\nerror: failed to push some refs to '/tmp/r.git'\n",
    'remote: Permission to a/b.git denied to bot.\nfatal: unable to access \'https://github.com/a/b.git/\': The requested URL returned error: 403\n',
    // a refusal that also hangs up: the refusal decides
    'error: RPC failed; HTTP 403 curl 22 The requested URL returned error: 403\nfatal: the remote end hung up unexpectedly\n',
    'git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.\n',
    "fatal: couldn't find remote ref refs/heads/feature\n",
    ' ! [rejected]        main -> main (fetch first)\nerror: failed to push some refs to \'github.com:a/b.git\'\n',
    'remote: error: GH006: Protected branch update failed for refs/heads/main.\n ! [remote rejected] main -> main (protected branch hook declined)\n',
    "fatal: unable to access 'https://github.com/a/b.git/': SSL certificate problem: unable to get local issuer certificate\n",
  ];
  for (const s of owners) assert.ok(!thrown(push, stderr(s)).transient, s);
  // a fetch's time limit is the network's (lib/tree-timeout.mjs, or the wrapper's backstop); a push's may be a slow
  // pre-push hook, which fails the push as before; a local command's, never; nor are a local command's words
  const treeTimeout = () => Object.assign(new Error('x'), { status: 124, stderr: 'turbo: timed out, process tree ended\n' });
  assert.equal(thrown(['fetch', 'origin'], treeTimeout()).transient, true);
  assert.equal(thrown(['fetch', 'origin'], Object.assign(new Error('x'), { code: 'ETIMEDOUT' })).transient, true);
  assert.ok(!thrown(push, treeTimeout()).transient);
  assert.ok(!thrown(push, Object.assign(new Error('x'), { code: 'ETIMEDOUT' })).transient);
  assert.ok(!thrown(['log', '-p'], Object.assign(new Error('x'), { code: 'ETIMEDOUT' })).transient);
  assert.ok(!thrown(['log', '-p'], stderr(RPC_408)).transient);
});

test('scanRange names forbidden files and secret kinds from every commit of the range, never the value', () => {
  const r = pushRepo();
  r.commit('old/app.db', 'x');
  const base = r.sh('rev-parse', 'HEAD');
  r.sh('rm', '-q', 'old/app.db');
  r.sh('commit', '-q', '-m', 'drop the old database'); // a deletion is pushed, not refused
  r.commit('src/ok.mjs', 'export const x = 1;\n');
  r.commit('logs/run.log', 'started\n');
  r.sh('rm', '-q', 'logs/run.log');
  r.sh('commit', '-q', '-m', 'drop the log'); // gone at HEAD, still in the pushed history
  r.commit('src/conf.mjs', `export const t = '${GH}';\n`);
  const sha = r.commit('src/conf.mjs', 'export const t = process.env.T;\n'); // removed again, still in history
  const findings = scanRange(r.git, base, sha);
  assert.deepEqual(findings, [{ file: 'logs/run.log', kind: 'forbidden name *.log' }, { file: 'src/conf.mjs', kind: 'github token' }]);
  assert.ok(!JSON.stringify(findings).includes(GH));
  assert.deepEqual(scanRange(r.git, sha, sha), []);
});

test('#20: a .env template is pushed when its lines are clean; a secret-shaped line in it is refused like any other, by its line', () => {
  const r = pushRepo();
  const base = r.sh('rev-parse', 'HEAD');
  const clean = r.commit('.env.example', 'FEATURE_X=false\nAPI_TOKEN=\n');
  assert.deepEqual(scanRange(r.git, base, clean), []);
  const fps = new Map();
  // joined at run time, so this source holds no assignment the scan would refuse
  const dirty = r.commit('.env.example', `FEATURE_X=false\n${['API_TOKEN', GH].join('=')}\n`);
  assert.deepEqual(scanRange(r.git, clean, dirty, { fingerprints: fps }), [{ file: '.env.example', kind: 'credential assignment' }, { file: '.env.example', kind: 'github token' }]);
  // a secret-rule hit has a fingerprint, so a reviewed false alarm in a template can be allowed with push-allow
  assert.deepEqual([...fps.values()].map((w) => [w.file, w.line]), [['.env.example', 2], ['.env.example', 2]]);
  // a real .env next to it stays refused by its name
  const env = r.commit('.env', 'FEATURE_X=false\n');
  assert.deepEqual(scanRange(r.git, dirty, env), [{ file: '.env', kind: 'forbidden name .env*' }]);
});

test('scanRange names the real path behind a C-quoted diff header and behind a name with a space', () => {
  // git quotes a path with ", \ or control characters ("b/…" with octal byte escapes) and ends an unquoted
  // path that holds a space with a tab
  const patch = [
    'diff --git "a/d\\303\\251j\\303\\240 \\"q\\".mjs" "b/d\\303\\251j\\303\\240 \\"q\\".mjs"',
    'new file mode 100644',
    '--- /dev/null',
    '+++ "b/d\\303\\251j\\303\\240 \\"q\\".mjs"',
    '@@ -0,0 +1 @@',
    `+export const t = '${GH}';`,
    'diff --git a/sp ace.mjs b/sp ace.mjs',
    '--- /dev/null',
    '+++ b/sp ace.mjs\t',
    '@@ -0,0 +1 @@',
    `+export const t = '${GH}';`,
  ].join('\n');
  const git = (args) => (args.includes('--name-only') ? Buffer.alloc(0) : args.includes('-p') ? patch : '');
  assert.deepEqual(scanRange(git, 'b', 'h'), [{ file: 'déjà "q".mjs', kind: 'github token' }, { file: 'sp ace.mjs', kind: 'github token' }]);
});

test('scanRange reads files git calls binary as text, and refuses Git LFS pointers whose content it cannot see', () => {
  const r = pushRepo();
  const base = r.sh('rev-parse', 'HEAD');
  r.commit('.gitattributes', '*.txt -diff\n');
  r.commit('notes.txt', `token ${GH}\n`);
  r.commit('blob.bin', `\0${GH}\n`);
  const sha = r.commit('art/big.psd', `version https://git-lfs.github.com/spec/v1\noid sha256:${'0'.repeat(64)}\nsize 12\n`);
  assert.deepEqual(scanRange(r.git, base, sha), [
    { file: 'art/big.psd', kind: 'lfs-content-not-scanned' },
    { file: 'blob.bin', kind: 'github token' },
    { file: 'notes.txt', kind: 'github token' },
  ]);
});

// B1 of the read of 0.11.14: git's combined diff of a merge says only "Binary files differ" for a file it calls binary,
// --text or not, so a line a conflict resolution added there went out unread. A lane's integrate merge resolves both
// sides' change of a binary file with a token line; the slot merge (the main branch first) brings it to the main branch.
function binaryMerge(file, attributes) {
  const r = pushRepo();
  if (attributes) r.commit('.gitattributes', attributes);
  r.commit(file, '\0head\nline 1\nline 2\n');
  r.sh('push', '-q', 'origin', 'main');
  r.sh('checkout', '-q', '-b', 'lane');
  r.commit(file, '\0head\nline lane\nline 2\n');
  r.sh('checkout', '-q', 'main');
  r.commit(file, '\0head\nline main\nline 2\n');
  r.sh('push', '-q', 'origin', 'main');
  const tip = r.sh('rev-parse', 'HEAD');
  r.sh('checkout', '-q', 'lane');
  r.sh('merge', '-q', '--no-commit', '-s', 'ours', 'main');
  const line = `line ${GH}`;
  fs.writeFileSync(path.join(r.root, file), `\0head\n${line}\nline 2\n`);
  r.sh('add', '-A');
  r.sh('commit', '-q', '--no-edit');
  const integrate = r.sh('rev-parse', 'HEAD');
  r.sh('checkout', '-q', 'main');
  r.sh('merge', '-q', '--no-ff', '--no-edit', 'lane');
  return { r, tip, sha: r.sh('rev-parse', 'HEAD'), integrate, line };
}

for (const [what, file, attributes] of [['a NUL byte', 'data/f.bin', null], ['a -diff attribute', 'deps.lock', 'deps.lock -diff\n']]) {
  test(`#44, B1: a merge's own line in a file git calls binary (${what}) is read against each parent as text and refused, with its fingerprint`, () => {
    const { r, tip, sha, integrate, line } = binaryMerge(file, attributes);
    // git's combined diff of the merge names the file only
    assert.match(r.sh('log', '-1', '-p', '--text', '--diff-merges=combined', '--format=', integrate), /^Binary files differ$/m);
    const fps = new Map();
    assert.deepEqual(scanRange(r.git, tip, sha, { fingerprints: fps }), [{ file, kind: 'github token' }]);
    assert.deepEqual([...fps], [[scanFingerprint(file, 'github token', line), { commit: integrate, file, line: 2, kind: 'github token' }]]);
    // the same from a project in a subfolder with diff.relative on: the file is read by its path from the root
    r.sh('config', 'diff.relative', 'true');
    fs.mkdirSync(path.join(r.root, 'app'), { recursive: true });
    assert.deepEqual(scanRange(createGit(path.join(r.root, 'app'), { env: r.env }), tip, sha), [{ file, kind: 'github token' }]);
  });
}

test('#44, B1: a line of a binary file that a merge takes from a parent is the parent\'s, not the merge\'s; a merge git cannot show as text against a parent is refused, with no fingerprint', () => {
  const r = pushRepo();
  r.commit('data/f.bin', '\0head\nline 1\nline 2\n');
  r.sh('push', '-q', 'origin', 'main');
  const tip = r.sh('rev-parse', 'HEAD');
  r.sh('checkout', '-q', '-b', 'lane');
  const lane = r.commit('data/f.bin', `\0head\nline ${GH}\nline 2\n`);
  r.sh('checkout', '-q', 'main');
  r.commit('data/f.bin', '\0head\nline 1\nline main\n');
  // the merge keeps both sides' lines: against each parent it adds the other's, against both nothing
  r.sh('merge', '-q', '--no-commit', '-s', 'ours', 'lane');
  fs.writeFileSync(path.join(r.root, 'data', 'f.bin'), `\0head\nline ${GH}\nline main\n`);
  r.sh('add', '-A');
  r.sh('commit', '-q', '--no-edit');
  const fps = new Map();
  assert.deepEqual(scanRange(r.git, tip, r.sh('rev-parse', 'HEAD'), { fingerprints: fps }), [{ file: 'data/f.bin', kind: 'github token' }]);
  assert.deepEqual([...fps.values()], [{ commit: lane, file: 'data/f.bin', line: 2, kind: 'github token' }]);
  // a combined diff that names a binary file, and a per-parent diff that still cannot show it as text
  const patch = ['c'.repeat(40), '', 'diff --cc "b\\303\\244d.bin"', 'index 1111111,2222222..3333333', 'Binary files differ'].join('\n');
  const git = (args) => {
    if (args.includes('--name-only')) return Buffer.alloc(0);
    if (args[0] === 'log' && args.includes('-p')) return patch;
    if (args[0] === 'rev-parse') return `${'a'.repeat(40)}\n${'b'.repeat(40)}\n`;
    if (args[0] === 'diff' && args.includes('--text')) return 'diff --git a/x b/x\nindex 1..2\nBinary files a/x and b/x differ\n';
    return '';
  };
  const where = new Map();
  assert.deepEqual(scanRange(git, 'b', 'h', { fingerprints: where }), [{ file: 'bäd.bin', kind: 'binary-merge-not-scanned' }]);
  assert.deepEqual([...where], []);
});

test('scanRange scans every commit message of the range and names the commit, never the value', () => {
  const r = pushRepo();
  const base = r.sh('rev-parse', 'HEAD');
  r.sh('commit', '-q', '--allow-empty', '-m', 'wip', '-m', `deploy with ${GH}`);
  const bad = r.sh('rev-parse', 'HEAD');
  const sha = r.commit('src/ok.mjs', 'export const ok = 1;\n');
  const findings = scanRange(r.git, base, sha);
  assert.deepEqual(findings, [{ file: `(commit message ${bad.slice(0, 7)})`, kind: 'github token' }]);
  assert.ok(!JSON.stringify(findings).includes(GH));
});

// 0.11.16: one push was refused for three findings, sentences and a built value (a controller's journal, 2026-12-13). Every line is
// joined at run time, and every value is made up.
test('0.11.16: a sentence after a credential key in a commit message or a Markdown file, and a template built from code, are no findings; the same words in a yaml file are', () => {
  const r = pushRepo();
  const base = r.sh('rev-parse', 'HEAD');
  const sentence = ['This is no sec', 'ret: published in the handbook'].join('');
  const quotedCode = ['(`const pass', 'word = …fixture`)'].join('');
  r.commit('docs/summary.md', `# Summary\n\n- ${sentence}\n- the rule is shown as ${quotedCode}\n`);
  r.commit('test/routes.test.js', `call(m, p, body, { ${['tok', 'en: `${SERVICE_TOKEN}x`'].join('')} });\n`);
  r.sh('commit', '-q', '--allow-empty', '-m', 'docs: the handbook', '-m', sentence);
  const clean = r.sh('rev-parse', 'HEAD');
  assert.deepEqual(scanRange(r.git, base, clean), []);
  // a file that is not prose keeps the shared rule: there a bare word after a key is a value
  const yaml = r.commit('config/app.yml', `${sentence}\n`);
  assert.deepEqual(scanRange(r.git, clean, yaml), [{ file: 'config/app.yml', kind: 'credential assignment' }]);
});

test('0.11.16: a value planted in a commit message or a Markdown file is still refused: a digit, NAME=value, a quoted literal', () => {
  const r = pushRepo();
  const base = r.sh('rev-parse', 'HEAD');
  const planted = ['pass', 'word: ', 'hunter2'.repeat(2)].join('');
  const md = r.commit('docs/runbook.md', `# Runbook\n\n${planted}\n`);
  assert.deepEqual(scanRange(r.git, base, md), [{ file: 'docs/runbook.md', kind: 'credential assignment' }]);
  const env = r.commit('docs/env.md', `Run with ${['ADMIN_PASS', 'WORD=', 'plainletters'].join('')} set.\n`);
  assert.deepEqual(scanRange(r.git, md, env), [{ file: 'docs/env.md', kind: 'credential assignment' }]);
  const quoted = r.commit('docs/api.md', `{ ${['pass', 'word: ', "'plainletters'"].join('')} }\n`);
  assert.deepEqual(scanRange(r.git, env, quoted), [{ file: 'docs/api.md', kind: 'credential assignment' }]);
  r.sh('commit', '-q', '--allow-empty', '-m', 'deploy', '-m', planted);
  const msg = r.sh('rev-parse', 'HEAD');
  const findings = scanRange(r.git, quoted, msg);
  assert.deepEqual(findings, [{ file: `(commit message ${msg.slice(0, 7)})`, kind: 'credential assignment' }]);
  assert.ok(!JSON.stringify(findings).includes('hunter2'));
});

test('a signed commit is scanned like any other when log.showSignature is on: its files and its message', (t) => {
  const r = pushRepo();
  const key = path.join(tmpDir('sig'), 'key');
  try {
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'turbo-test', '-f', key], { stdio: 'ignore', windowsHide: true });
  } catch {
    t.skip('ssh-keygen is not available');
    return;
  }
  for (const [k, v] of [['gpg.format', 'ssh'], ['user.signingkey', key], ['commit.gpgsign', 'true'], ['log.showSignature', 'true']]) r.sh('config', k, v);
  const base = r.sh('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(r.root, '.env'), 'X=1\n');
  r.sh('add', '-A');
  r.sh('commit', '-q', '-m', 'config', '-m', `deploy with ${GH}`);
  const sha = r.sh('rev-parse', 'HEAD');
  assert.deepEqual(scanRange(r.git, base, sha), [
    { file: `(commit message ${sha.slice(0, 7)})`, kind: 'github token' },
    { file: '.env', kind: 'forbidden name .env*' },
  ]);
});

test('#21, #44: a merge is scanned against all its parents: a file only its other side lacks is no finding; whatever a commit of the range adds still is', () => {
  const r = pushRepo();
  const fork = r.sh('rev-parse', 'HEAD');
  // another phase's work, already on the remote (pushed by hand): a forbidden file and a secret-shaped line
  r.commit('data/app.db', 'x');
  r.commit('src/conf.mjs', `export const t = '${GH}';\n`);
  r.sh('push', '-q', 'origin', 'main');
  const base = r.sh('rev-parse', 'HEAD');
  // a prep branch forked before them, merged into main: its second-parent diff lists both, the range adds neither
  r.sh('checkout', '-q', '-b', 'prep', fork);
  r.commit('src/prep.mjs', 'export const p = 1;\n');
  r.sh('checkout', '-q', 'main');
  r.sh('merge', '-q', '--no-ff', '--no-edit', 'prep');
  const merged = r.sh('rev-parse', 'HEAD');
  assert.deepEqual(scanRange(r.git, base, merged), []);
  // a commit on the side branch and a merge that adds a file of its own are still scanned
  r.sh('checkout', '-q', 'prep');
  r.commit('src/side.mjs', `export const s = '${GH}';\n`);
  r.sh('checkout', '-q', 'main');
  r.sh('merge', '-q', '--no-ff', '--no-commit', 'prep');
  fs.writeFileSync(path.join(r.root, 'run.log'), 'x\n');
  r.sh('add', '-A');
  r.sh('commit', '-q', '--no-edit');
  const evil = r.sh('rev-parse', 'HEAD');
  const fps = new Map();
  assert.deepEqual(scanRange(r.git, merged, evil, { fingerprints: fps }), [{ file: 'run.log', kind: 'forbidden name *.log' }, { file: 'src/side.mjs', kind: 'github token' }]);
  // #44: the file the merge adds itself has its version's fingerprint, read from the merge's own line of git's
  // combined raw output (one colon, mode, blob and status letter more per parent)
  const blob = r.sh('rev-parse', `${evil}:run.log`);
  assert.deepEqual(fps.get(scanFingerprint('run.log', 'forbidden name *.log', blob)), { commit: evil, file: 'run.log', kind: 'forbidden name *.log' });
});

// #44: the remote tip is what a push adds to. What it holds already is no finding of the push, the files and lines that
// turbo's own integrate merge (the main branch merged into the lane) brought in from it included; what only the local
// main branch has still is. Synthetic values, joined at run time.
const PW_LINE = ['export const password', `'${'k9'.repeat(5)}'`].join(' = ');

test('#44: what a lane\'s integrate merge brings from the main branch and the remote already holds is no finding, files and lines, also once the remote moved on; the push goes through', async () => {
  const r = pushRepo();
  r.sh('checkout', '-q', '-b', 'lane');
  r.commit('src/lane.mjs', 'export const l = 1;\n');
  // the owner's work on the main branch, pushed by hand while the lane runs: an evidence log and a credential line
  r.sh('checkout', '-q', 'main');
  r.commit('evidence/m1.sql.log', 'applied 1\n');
  r.commit('src/db.mjs', `${PW_LINE}\n`);
  r.sh('push', '-q', 'origin', 'main');
  // turbo integrates the main branch into the lane, and the lane goes on
  r.sh('checkout', '-q', 'lane');
  r.sh('merge', '-q', '--no-edit', 'main');
  r.commit('src/lane2.mjs', 'export const m = 2;\n');
  // the owner changes the log again and pushes: the version the lane took in is in the remote's history, not at its tip
  r.sh('checkout', '-q', 'main');
  r.commit('evidence/m1.sql.log', 'applied 1 again\n');
  r.sh('push', '-q', 'origin', 'main');
  // the lane's merge into the main branch, the main branch first
  r.sh('merge', '-q', '--no-ff', '--no-edit', 'lane');
  const sha = r.sh('rev-parse', 'HEAD');
  const tip = r.sh('rev-parse', 'refs/remotes/origin/main');
  assert.deepEqual(scanRange(r.git, tip, sha), []);
  const { ctx, notes } = supervisorCtx(r);
  ask(r, ctx.config.push);
  await pushTick(ctx, NOW);
  assert.deepEqual([readJson(recordFile(r.root, '3')).outcome, r.remoteHead(), notes], ['pushed', sha, []]);
});

test('#44: what only the local main branch has, or what a merge adds itself, is still a finding, named by the commit that brings it', () => {
  const r = pushRepo();
  const tip = r.sh('rev-parse', 'refs/remotes/origin/main');
  r.sh('checkout', '-q', '-b', 'lane');
  r.commit('src/lane.mjs', 'export const l = 1;\n');
  // committed on the main branch and never pushed: this push would publish it
  r.sh('checkout', '-q', 'main');
  const local = r.commit('evidence/m2.sql.log', 'applied 2\n');
  // an integrate merge that adds a line of its own as it resolves
  r.sh('checkout', '-q', 'lane');
  r.sh('merge', '-q', '--no-edit', '--no-commit', 'main');
  fs.writeFileSync(path.join(r.root, 'src', 'lane.mjs'), `export const l = 1;\nexport const t = '${GH}';\n`);
  r.sh('add', '-A');
  r.sh('commit', '-q', '--no-edit');
  const merge = r.sh('rev-parse', 'HEAD');
  r.sh('checkout', '-q', 'main');
  r.sh('merge', '-q', '--no-ff', '--no-edit', 'lane');
  const sha = r.sh('rev-parse', 'HEAD');
  const fps = new Map();
  assert.deepEqual(scanRange(r.git, tip, sha, { fingerprints: fps }), [{ file: 'evidence/m2.sql.log', kind: 'forbidden name *.log' }, { file: 'src/lane.mjs', kind: 'github token' }]);
  // the merge's own line, with the fingerprint of its text (as a commit with one parent would add it)
  assert.deepEqual(fps.get(scanFingerprint('src/lane.mjs', 'github token', `export const t = '${GH}';`)), { commit: merge, file: 'src/lane.mjs', line: 2, kind: 'github token' });
  assert.deepEqual([...fps.values()].filter((w) => w.kind === 'forbidden name *.log').map((w) => w.commit), [local]);
});

test('#44: a file version or a line the remote tip already holds is no finding, whichever commit brings it again; another version, another file or a new line is', () => {
  const r = pushRepo();
  const fork = r.sh('rev-parse', 'HEAD');
  r.commit('evidence/m1.sql.log', 'applied 1\n');
  r.commit('src/db.mjs', `export const a = 1;\n${PW_LINE}\n`);
  r.sh('push', '-q', 'origin', 'main');
  const tip = r.sh('rev-parse', 'HEAD');
  // a branch forked before them makes the same things again, as a cherry-pick would
  r.sh('checkout', '-q', '-b', 'lane', fork);
  r.commit('evidence/m1.sql.log', 'applied 1\n');
  r.commit('src/db.mjs', `${PW_LINE}\nexport const b = 2;\n`);
  r.commit('evidence/m2.sql.log', 'applied 2\n');
  const sha = r.commit('src/other.mjs', `${PW_LINE}\n`);
  assert.deepEqual(scanRange(r.git, tip, sha), [{ file: 'evidence/m2.sql.log', kind: 'forbidden name *.log' }, { file: 'src/other.mjs', kind: 'credential assignment' }]);
});

// #21: a merge is judged by what differs from every parent, since each parent is on the remote or a commit of the range that
// is scanned itself. The first test holds what must still be refused under that rule, whatever git makes of the merge; the
// second what a lane's own integrate merge may bring. Each history starts at the same remote tip.
function mergeRig() {
  const r = pushRepo();
  const long = Array.from({ length: 40 }, (_, i) => `line ${i + 1}\n`).join('');
  r.commit('src/shared.txt', long);
  r.commit('art/f.bin', '\0one\ntwo\nthree\n');
  r.commit('settings.txt', 'A=1\n');
  r.sh('push', '-q', 'origin', 'main');
  const tip = r.sh('rev-parse', 'HEAD');
  let n = 0;
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(r.root, file)), { recursive: true });
    fs.writeFileSync(path.join(r.root, file), text);
  };
  const save = (m = 'merge') => {
    r.sh('add', '-A');
    r.sh('commit', '-q', '-m', m);
  };
  // a merge up to its commit, a conflict or not
  const open = (...a) => spawnSync('git', ['merge', '-q', '--no-ff', '--no-commit', ...a], { cwd: r.root, env: r.env });
  const start = (branch, from = tip) => {
    r.sh('checkout', '-q', '-f', '-B', branch, from);
    return branch;
  };
  // a lane and the main branch, one commit each since the tip; the main branch is checked out
  const sides = (lane = () => r.commit('lane.txt', 'l\n'), main = () => r.commit('main.txt', 'm\n')) => {
    const name = start(`lane${++n}`);
    lane();
    start('main');
    main();
    return name;
  };
  return { ...r, tip, long, write, save, open, start, sides, scan: () => scanRange(r.git, tip, r.sh('rev-parse', 'HEAD')).map((x) => `${x.file}: ${x.kind}`) };
}

test('#21: a secret stays refused wherever a merge has it: typed into the resolution, in either side\'s commits, in an octopus, a rename, a binary file, behind a replace ref', () => {
  const r = mergeRig();
  const T = 'github token';
  const octopus = (then) => {
    for (const b of ['x', 'y', 'z']) {
      r.start(b);
      r.commit(`${b}.txt`, `${b}\n`);
    }
    r.start('main');
    r.sh('merge', '-q', '--no-ff', '--no-commit', 'x', 'y', 'z');
    then();
    r.save('octopus');
  };
  const cases = {
    'an octopus merge, typed into a file no branch touched': [() => octopus(() => r.write('src/shared.txt', `${r.long}${GH}\n`)), 'src/shared.txt'],
    'an octopus merge, typed into a binary file': [() => octopus(() => r.write('art/f.bin', `\0one\n${GH}\nthree\n`)), 'art/f.bin'],
    'one side taken whole, the token in an earlier commit of that side': [() => {
      const lane = r.sides(() => {
        r.commit('settings.txt', `A=${GH}\n`);
        r.commit('settings.txt', 'A=2\n');
      }, () => r.commit('settings.txt', 'A=3\n'));
      r.open(lane);
      r.sh('checkout', '--theirs', 'settings.txt');
      r.save();
    }, 'settings.txt'],
    'the other side taken whole (-s ours): what the tree leaves out is sent too': [() => {
      const lane = r.sides(() => r.commit('gone.txt', `${GH}\n`));
      r.sh('merge', '-q', '--no-ff', '--no-edit', '-s', 'ours', lane);
    }, 'gone.txt'],
    'a file only the merge adds, gone in the next commit': [() => {
      r.open(r.sides());
      r.write('note.txt', `${GH}\n`);
      r.save();
      r.sh('rm', '-q', 'note.txt');
      r.save('clean up');
    }, 'note.txt'],
    'a file the merge renames, the token added on the way': [() => {
      r.open(r.sides());
      r.sh('mv', 'src/shared.txt', 'src/moved.txt');
      r.write('src/moved.txt', `${r.long}${GH}\n`);
      r.save();
    }, 'src/moved.txt'],
    'a file the merge gives a name that is a secret\'s, its content unchanged': [() => {
      r.open(r.sides());
      r.sh('mv', 'settings.txt', '.env.production');
      r.save();
    }, '.env.production', 'forbidden name .env*'],
    'a merge inside the merge: the outer one takes the other side': [() => {
      const inner = r.sides(() => r.commit('settings.txt', 'A=2\n'), () => r.commit('settings.txt', 'A=3\n'));
      r.open(inner);
      r.write('settings.txt', `A=${GH}\n`);
      r.save('inner');
      r.sh('branch', '-f', 'inner');
      r.start('main');
      r.commit('settings.txt', 'A=4\n');
      r.open('inner');
      r.sh('checkout', '--ours', 'settings.txt');
      r.save('outer');
    }, 'settings.txt'],
    'both parents on the remote already, the merge alone is new': [() => {
      r.start('main');
      r.write('settings.txt', `A=${GH}\n`);
      r.sh('add', '-A');
      r.sh('reset', '-q', '--hard', r.sh('commit-tree', r.sh('write-tree'), '-p', r.tip, '-p', `${r.tip}~2`, '-m', 'merge'));
    }, 'settings.txt'],
    // a cleaned history (git filter-repo writes such refs): every look at the old commits shows the clean ones, and a push
    // sends the old ones as they are
    'commits git replaces by clean ones when it shows them': [() => {
      r.start('main');
      const commit = (text) => [r.commit('conf.txt', text), r.commit('later.txt', 'x\n')];
      const old = commit(`${GH}\n`);
      r.sh('reset', '-q', '--hard', r.tip);
      commit('cleaned\n').forEach((sha, i) => r.sh('replace', old[i], sha));
      r.sh('reset', '-q', '--hard', old[1]);
    }, 'conf.txt'],
  };
  const got = Object.entries(cases).map(([what, [make]]) => {
    make();
    return [what, r.scan()];
  });
  assert.deepEqual(got, Object.entries(cases).map(([what, [, file, kind = T]]) => [what, [`${file}: ${kind}`]]));
});

test('#21: what the remote\'s main branch holds is no finding when a lane\'s own merge brings it: a log, an environment file, a database, a credential line, renamed, deleted since or taken whole in a conflict', () => {
  const r = mergeRig();
  const push = () => r.sh('push', '-q', 'origin', 'main');
  r.start('lane');
  r.commit('lane.txt', 'l\n');
  r.sh('rm', '-q', 'settings.txt');
  r.save('the lane drops the settings');
  r.start('stale');
  r.commit('stale.txt', 's\n');
  // main goes on and is pushed: names no push may add, and lines the scan stops
  r.start('main');
  r.commit('ev/a.log', '1\n');
  r.commit('data/app.db', 'x\0y');
  r.commit('src/db.mjs', `${PW_LINE}\n`);
  r.commit('prod.env', 'A=1\n');
  push();
  r.sh('checkout', '-q', 'lane');
  r.sh('merge', '-q', '--no-edit', 'main');
  r.commit('lane2.txt', 'l\n');
  r.sh('checkout', '-q', 'main');
  r.sh('mv', 'prod.env', 'next.env');
  r.save('a new name');
  r.commit('ev/a.log', '1\n2\n');
  r.sh('rm', '-q', 'src/db.mjs');
  r.save('the credential goes');
  r.commit('settings.txt', 'A=9\n');
  push();
  // the second integrate meets a conflict and takes main's side whole
  r.sh('checkout', '-q', 'lane');
  r.open('main');
  r.sh('checkout', 'main', '--', 'settings.txt');
  r.save('integrate');
  r.sh('checkout', '-q', 'main');
  const tip = r.sh('rev-parse', 'origin/main');
  const scan = () => scanRange(r.git, tip, r.sh('rev-parse', 'HEAD'));
  // git's own view of the last integrate merge from the lane's side: this is what was reported
  assert.match(r.sh('diff', '--name-only', 'lane^1', 'lane'), /ev\/a\.log[\s\S]*next\.env/);
  r.sh('merge', '-q', '--no-ff', '--no-edit', 'lane');
  assert.deepEqual(scan(), []);
  // the same with an octopus that takes in a branch which forked before all of it
  r.sh('reset', '-q', '--hard', tip);
  r.sh('merge', '-q', '--no-ff', '--no-edit', 'lane', 'stale');
  assert.deepEqual(scan(), []);
});

// B2 of the read of 0.11.14: the private-key rule matches the header line only, the same for every key of a type, so a
// header the tip's version of the file shows hid a new key added under it. What the tip holds is no finding for the
// credential assignment only; a line in a secret's exact form is a finding whenever a commit of the range adds it.
// Header and body joined at run time.
test('#44, B2: a private key added under a header line the remote tip\'s version of the file already shows is refused; so is a token line the tip holds, added again', () => {
  const r = pushRepo();
  const fork = r.sh('rev-parse', 'HEAD');
  const begin = `    -----BEGIN ${'OPENSSH PRIVATE'} KEY-----`;
  const end = `    -----END ${'OPENSSH PRIVATE'} KEY-----`;
  const doc = ['# Deploy', 'The key file looks like this:', begin, '    <your key>', end, ''];
  r.commit('README.md', doc.join('\n'));
  r.commit('src/conf.mjs', `export const t = '${GH}';\n`);
  r.sh('push', '-q', 'origin', 'main');
  const tip = r.sh('rev-parse', 'HEAD');
  const body = createHash('sha256').update('B2 fixture key body').digest('base64');
  const sha = r.commit('README.md', [...doc, 'The staging box:', begin, `    ${body}`, end, ''].join('\n'));
  const fps = new Map();
  assert.deepEqual(scanRange(r.git, tip, sha, { fingerprints: fps }), [{ file: 'README.md', kind: 'private key' }]);
  assert.deepEqual([...fps.values()].map((w) => [w.file, w.line, w.kind]), [['README.md', 8, 'private key']]);
  // the token line the tip holds, made again by a branch forked before it (a cherry-pick)
  r.sh('checkout', '-q', '-b', 'lane', fork);
  const again = r.commit('src/conf.mjs', `export const t = '${GH}';\n`);
  assert.deepEqual(scanRange(r.git, tip, again), [{ file: 'src/conf.mjs', kind: 'github token' }]);
});

// v0.13.5: the private-key rule matches the header line, so a key replaced by another one under the same header went out
// unseen: the diff holds its body alone. The keys are made at run time.
const pemKey = (type, format, opts = {}) => generateKeyPairSync(type, type === 'rsa' ? { modulusLength: 1024 } : type === 'ec' ? { namedCurve: 'prime256v1' } : {}).privateKey.export({ type: format, format: 'pem', ...opts });
const armored = (name, seed, width, ...before) => {
  const body = Array.from({ length: 6 }, (_, i) => createHash('sha512').update(`${seed} ${i}`).digest('base64').replace(/=+$/, '')).join('');
  return [`-----BEGIN ${name}-----`, ...before, ...body.match(new RegExp(`.{1,${width}}`, 'g')), `-----END ${name}-----`, ''].join('\n');
};
const KEY_FORMS = {
  'rsa.txt': () => pemKey('rsa', 'pkcs1'),
  'plain.txt': () => pemKey('rsa', 'pkcs8'),
  'ed25519.txt': () => pemKey('ed25519', 'pkcs8'),
  'ec.txt': () => pemKey('ec', 'sec1'),
  'encrypted.txt': () => pemKey('rsa', 'pkcs8', { cipher: 'aes-256-cbc', passphrase: 'x' }),
  // Proc-Type and DEK-Info between the header and the body
  'proc-type.txt': () => pemKey('rsa', 'pkcs1', { cipher: 'aes-128-cbc', passphrase: 'x' }),
  'openssh.txt': (n) => armored(`OPENSSH ${'PRIVATE'} KEY`, `openssh ${n}`, 70),
  'pgp.txt': (n) => armored(`PGP ${'PRIVATE'} KEY BLOCK`, `pgp ${n}`, 64, 'Version: GnuPG v2', ''),
  'crlf.txt': () => pemKey('rsa', 'pkcs1').replace(/\n/g, '\r\n'),
  'no-footer.txt': () => pemKey('rsa', 'pkcs1').replace(/-----END.*\n/, ''),
  'values.yaml': () => `tls:\n  key: |\n${pemKey('rsa', 'pkcs1').replace(/^(?=.)/gm, '    ')}  port: 8443\n`,
  'key.mjs': () => `export const key = ${pemKey('rsa', 'pkcs1').trimEnd().split('\n').map((l) => `"${l}\\n"`).join(' +\n  ')};\n`,
  'commented.py': () => `${pemKey('rsa', 'pkcs1').replace(/^(?=.)/gm, '# ')}x = 1\n`,
  'numbered.txt': () => pemKey('rsa', 'pkcs1').split('\n').map((l, i) => (l ? `${i + 1}. ${l}` : l)).join('\n'),
  'one-line.json': () => `${JSON.stringify({ key: pemKey('rsa', 'pkcs8') })}\n`,
  'one-line.ini': () => `KEY="${pemKey('rsa', 'pkcs8').replace(/\n/g, '\\n')}"\n`,
  'wide.txt': () => Buffer.from(`\ufeff${pemKey('rsa', 'pkcs1')}`, 'utf16le'),
};

test('v0.13.5: a private key replaced under the same header line is refused, in every form of a key and in a merge, each key with its own fingerprint', () => {
  const r = mergeRig();
  const files = Object.keys(KEY_FORMS);
  const put = (n) => {
    for (const [file, make] of Object.entries(KEY_FORMS)) r.write(`forms/${file}`, make(n));
  };
  put(1);
  r.save('keys the remote holds');
  r.sh('push', '-q', '-f', 'origin', 'main');
  const tip = r.sh('rev-parse', 'HEAD');
  const scan = (opts) => scanRange(r.git, tip, r.sh('rev-parse', 'HEAD'), opts).map((x) => `${x.file}: ${x.kind}`);
  const back = () => r.sh('reset', '-q', '--hard', tip);
  put(2);
  r.save('other keys');
  // git's diff holds the header line of the two that have the key on one line, and of no other
  assert.deepEqual(r.sh('diff', '--text', '-U0', tip, 'HEAD').split('\n').filter((l) => /^\+.*BEGIN/.test(l)).length, 2);
  const fps = new Map();
  assert.deepEqual(scan({ fingerprints: fps }), files.map((x) => `forms/${x}: private key`).sort());
  assert.deepEqual([...fps.values()].filter((w) => ['forms/rsa.txt', 'forms/proc-type.txt', 'forms/values.yaml'].includes(w.file)).map((w) => [w.file, w.line]).sort(), [['forms/proc-type.txt', 5], ['forms/rsa.txt', 2], ['forms/values.yaml', 4]]);
  // the same from a project in a subfolder, where git names what it finds by the way from there
  fs.mkdirSync(path.join(r.root, 'app'), { recursive: true });
  assert.equal(scanRange(createGit(path.join(r.root, 'app'), { env: r.env }), tip, r.sh('rev-parse', 'HEAD')).length, files.length);
  // an allow of these keys covers these keys: the next ones under the same headers are refused
  const allowed = new Set(fps.keys());
  assert.deepEqual(scan({ allowed }), []);
  put(3);
  r.save('keys nobody looked at');
  assert.deepEqual(scan({ allowed }), files.map((x) => `forms/${x}: private key`).sort());

  // one line of the body, the last and short one too
  back();
  const text = fs.readFileSync(path.join(r.root, 'forms', 'rsa.txt'), 'utf8');
  r.commit('forms/rsa.txt', text.replace(/[A-Za-z0-9+/=]{4}(?=\n-----END)/, 'Ab1='));
  assert.deepEqual(scan(), ['forms/rsa.txt: private key']);
  // a file renamed on the way
  back();
  r.sh('mv', 'forms/rsa.txt', 'forms/box.txt');
  r.commit('forms/box.txt', KEY_FORMS['rsa.txt']());
  assert.deepEqual(scan(), ['forms/box.txt: private key']);
  // typed into the resolution of a merge, in a text file and in one git calls binary
  for (const attributes of [null, 'forms/rsa.txt -diff\n']) {
    back();
    if (attributes) r.commit('.gitattributes', attributes);
    r.sh('checkout', '-q', '-B', 'side');
    r.commit('side.txt', 's\n');
    r.sh('checkout', '-q', 'main');
    r.commit('main.txt', 'm\n');
    r.open('side');
    r.write('forms/rsa.txt', KEY_FORMS['rsa.txt']());
    r.save();
    assert.deepEqual(scan(), ['forms/rsa.txt: private key'], String(attributes));
  }
});

test('v0.13.5: lines around a private key the remote holds, another certificate or public key, a mention of the header and a removed key are no findings', () => {
  const r = mergeRig();
  const [a, b, c] = [1, 2, 3].map(() => pemKey('rsa', 'pkcs1'));
  const long = (n) => armored('CERTIFICATE', `certificate ${n}`, 64);
  const pub = (n) => armored('PUBLIC KEY', `public ${n}`, 64);
  const list = (x) => x.map((l) => `${l}\n`).join('');
  const above = Array.from({ length: 6 }, (_, i) => `setting_${i} = ${i}`);
  const header = a.split('\n')[0];
  const doc = (...more) => list(['# Keys', '', `A key starts with ${header} on a line of its own.`, '', ...more, 'Never commit one.']);
  const names = (...more) => list(['const HEADERS = [', `  '${header}',`, "  'somethingElse',", "  'anotherHeaderName1',", ...more, '];']);
  // a certificate in the file of a key, before and after it
  r.write('mixed.txt', long(1) + a + long(2));
  r.write('around.txt', list(above) + a + list(['last = 1']));
  r.write('two.txt', a + b);
  r.write('pub.txt', pub(1));
  r.write('doc.md', doc());
  r.write('test/names.test.mjs', names());
  r.write('gone.txt', a);
  r.write('header-gone.txt', a);
  r.save('what the remote holds');
  r.sh('push', '-q', '-f', 'origin', 'main');
  const tip = r.sh('rev-parse', 'HEAD');
  const scan = () => scanRange(r.git, tip, r.sh('rev-parse', 'HEAD')).map((x) => `${x.file}: ${x.kind}`);
  r.write('mixed.txt', long(3) + a + long(4));
  r.write('around.txt', list([...above.slice(3), 'new = 7']) + a + list([...above.slice(0, 3), 'last = 2']));
  r.write('two.txt', b + a);
  r.write('pub.txt', pub(2));
  r.write('doc.md', doc('One word on a line:', '', 'continue', '', `The checksum is ${createHash('sha256').update('doc').digest('hex')}.`, ''));
  r.write('test/names.test.mjs', names("  'aThirdHeaderNameThatIsLongerThanFortyCharactersInAll',", "  'yetAnother2',"));
  r.sh('rm', '-q', '--cached', 'gone.txt');
  fs.renameSync(path.join(r.root, 'gone.txt'), path.join(tmpDir('gone'), 'gone.txt'));
  r.write('header-gone.txt', a.split('\n').slice(1).join('\n'));
  r.save('changes around them');
  // (two.txt: the keys changed places, so git shows one as added, its header with it; the parent holds the same key)
  assert.deepEqual(scan(), []);
  // a new key that main got and the remote holds, taken in by a lane's own merge
  r.sh('checkout', '-q', '-B', 'lane', tip);
  r.commit('lane.txt', 'l\n');
  r.sh('checkout', '-q', '-B', 'main', tip);
  r.commit('around.txt', list(above) + c + list(['last = 1']));
  r.sh('push', '-q', '-f', 'origin', 'main');
  const now = r.sh('rev-parse', 'HEAD');
  r.sh('checkout', '-q', 'lane');
  r.sh('merge', '-q', '--no-edit', 'main');
  r.sh('checkout', '-q', 'main');
  r.sh('merge', '-q', '--no-ff', '--no-edit', 'lane');
  assert.deepEqual(scanRange(r.git, now, r.sh('rev-parse', 'HEAD')), []);
});

test('v0.13.5: an allow of one private key never covers another one in the same file, its header line added again or not; a refusal of an older turbo is scanned again', async () => {
  const r = pushRepo();
  const { ctx, notes } = supervisorCtx(r);
  const first = pemKey('rsa', 'pkcs1');
  const header = first.split('\n')[0];
  const sha = r.commit('conf/box.txt', first);
  const req = ask(r, ctx.config.push).request;
  // 0.13.4 refused it by the header line, and the owner allowed that line right before the update
  const old = scanFingerprint('conf/box.txt', 'private key', header);
  writeJsonAtomic(recordFile(r.root, '3'), { requestId: req.id, phase: '3', remote: 'origin', at: NOW.toISOString(), outcome: 'refused', branch: 'main', sha, findings: [{ file: 'conf/box.txt', kind: 'private key' }], refusal: 'aaaaaaaa', allowable: [old], lines: [{ fp: old, commit: sha, file: 'conf/box.txt', line: 1, kind: 'private key' }], allowSeen: '', scan: 4 });
  allowRefusal(r.root, '3', readJson(recordFile(r.root, '3')), { now: NOW });
  await pushTick(ctx, NOW);
  const rec = readJson(recordFile(r.root, '3'));
  assert.deepEqual([rec.outcome, rec.findings, rec.lines.map((l) => [l.file, l.line, l.kind]), notes.map((n) => n.key)], ['refused', [{ file: 'conf/box.txt', kind: 'private key' }], [['conf/box.txt', 1, 'private key']], ['pushRefused']]);
  assert.ok(!rec.allowable.includes(old), 'the key is named, not its header line');
  // the owner looks at this one and allows it
  allowRefusal(r.root, '3', rec, { now: later(1) });
  await pushTick(ctx, later(1));
  assert.deepEqual([readJson(recordFile(r.root, '3')).outcome, r.remoteHead()], ['pushed', sha]);
  // two more in the same file: under the header that stands there, and with everything written anew
  for (const [n, text] of [[2, pemKey('rsa', 'pkcs1')], [3, `other: 1\n${pemKey('rsa', 'pkcs1').replace(/^(?=.)/gm, '  ')}`]]) {
    r.commit('conf/box.txt', text);
    ask(r, ctx.config.push);
    await pushTick(ctx, later(n));
    assert.deepEqual([readJson(recordFile(r.root, '3')).outcome, r.remoteHead()], ['refused', sha], String(n));
  }
});

// #44: the shared credential rule matched code; in a code file the push scan asks for a quoted literal or a long
// high-entropy bare word. Config files keep a bare value. Made-up values, joined at run time.
test('#44: in a code file a constant, a destructured default or the next NAME= is no credential, a literal or a high-entropy word is; env, yaml, properties, shell and dotfiles keep a bare value', () => {
  const r = pushRepo();
  const base = r.sh('rev-parse', 'HEAD');
  const kv = (key, value, sep = ' = ') => [key, value].join(sep);
  const word = createHash('sha256').update('push test fixture word').digest('base64').replace(/=+$/, '');
  const bare = `S3cret-${'x9'.repeat(3)}`;
  r.commit('src/conf.mjs', [
    `export const config = { ${kv('password', 'PASSWORD', ': ')} };`,
    `const { ${kv('token', 'ADMIN_TOKEN')} } = {};`,
    `run('${kv('API_TOKEN', ' NODE_ENV', '=')}=test node x.js');`,
    `export const ${kv('password', `'${'k9'.repeat(5)}'`)};`,
    `// ${kv('token', word)}`,
  ].join('\n'));
  r.commit('.env.example', `${kv('API_KEY', bare, '=')}\n`);
  r.commit('config/app.yaml', `db:\n  ${kv('password', bare, ': ')}\n`);
  r.commit('config/db.properties', `${kv('db.password', bare, '=')}\n`);
  r.commit('deploy/run.sh', `export ${kv('API_TOKEN', bare, '=')}\n`);
  const sha = r.commit('.dbrc', `${kv('password', bare, '=')}\n`);
  const fps = new Map();
  assert.deepEqual(scanRange(r.git, base, sha, { fingerprints: fps }).filter((f) => f.kind === CRED).map((f) => f.file), ['.dbrc', '.env.example', 'config/app.yaml', 'config/db.properties', 'deploy/run.sh', 'src/conf.mjs']);
  // in the code file, the literal and the high-entropy word only
  assert.deepEqual([...fps.values()].filter((w) => w.file === 'src/conf.mjs').map((w) => w.line), [4, 5]);
  // a real .env stays refused by its name, and its bare value by its line
  const env = r.commit('.env', `${kv('API_KEY', bare, '=')}\n`);
  assert.deepEqual(scanRange(r.git, sha, env), [{ file: '.env', kind: CRED }, { file: '.env', kind: 'forbidden name .env*' }]);
});

// M1 (b) of the read of 0.11.14: a secret default in a call is a common way a real one is committed
test('#44, M1: in a Python or Ruby file a literal default of an environment lookup is a credential; the lookup alone is not', () => {
  const r = pushRepo();
  const base = r.sh('rev-parse', 'HEAD');
  const kv = (key, value) => [key, value].join(' = ');
  const lit = `S3cret-${'x9'.repeat(3)}`;
  r.commit('app/settings.py', [
    'import os',
    kv('DB_PASSWORD', `os.getenv("DB_PASSWORD", "${lit}")`),
    kv('API_TOKEN', `os.environ.get("API_TOKEN") or "${lit}"`),
    kv('DB_USER_PASSWORD', 'os.getenv("DB_USER_PASSWORD")'),
    kv('password', 'getpass()'),
    '',
  ].join('\n'));
  const sha = r.commit('config/app.rb', `${kv('DB_PASSWORD', `ENV.fetch('DB_PASSWORD', '${lit}')`)}\n`);
  const fps = new Map();
  assert.deepEqual(scanRange(r.git, base, sha, { fingerprints: fps }), [{ file: 'app/settings.py', kind: CRED }, { file: 'config/app.rb', kind: CRED }]);
  assert.deepEqual([...fps.values()].map((w) => [w.file, w.line]).sort(), [['app/settings.py', 2], ['app/settings.py', 3], ['config/app.rb', 1]]);
});

// J4-1 of the hunt of 2026-12-24: the most common way a JS project hardcodes a password was pushed without a word
test('v0.13.2: a literal fallback of an environment variable is refused in a code file and in a workflow; a plain default is not', () => {
  const r = pushRepo();
  const lit = `Made${'up4'.repeat(3)}x`;
  const line = (key, value, sep) => [key, value].join(sep);
  r.commit('src/db.mjs', `export const ${line('password', `process.env.DB_PASSWORD || "${lit}";`, ' = ')}\n`);
  r.commit('src/api.ts', `const ${line('token', "process.env.API_TOKEN ?? 'anonymous';", ' = ')}\n`);
  r.commit('.github/workflows/ci.yml', `env:\n  ${line('DB_PASSWORD', `\${{ secrets.PW || '${lit}' }}`, ': ')}\n`);
  assert.deepEqual(scanRange(r.git, 'origin/main', r.sh('rev-parse', 'HEAD')), [
    { file: '.github/workflows/ci.yml', kind: 'credential assignment' }, { file: 'src/db.mjs', kind: 'credential assignment' },
  ]);
});

// J4-2 and H4-9 of the hunt of 2026-12-24: the usual keys of a web project's files named nothing for the scan
test('v0.13.2: a secret under a camelCase key or a common key name is refused in every kind of file; a message, a route or a flag under one is not', () => {
  const r = pushRepo();
  const v = `Made${'up4'.repeat(3)}x`;
  const line = (key, value, sep = ': ') => [key, value].join(sep);
  const files = {
    '.npmrc': line('//registry.host.example/:_authToken', v, '='),
    'config/app.json': `{\n  ${line('"clientSecret"', `"${v}"`)}\n}`,
    'k8s/values.yaml': line('dbPassword', v),
    'src/auth.ts': `const ${line('accessToken', `"${v}";`, ' = ')}`,
    'app/settings.py': line('SECRET_KEY', `'${v}'`, ' = '),
    'deploy.conf': line('AWS_SECRET_ACCESS_KEY', v, '='),
    'docs/setup.md': `Set \`${line('botToken', `"${v}"`)}\` first.`,
  };
  for (const [file, text] of Object.entries(files)) r.commit(file, `${text}\n`);
  r.commit('locales/en.json', `{\n  ${line('"confirmPassword"', '"Confirm password"')},\n  ${line('"weakPassword"', '"At least 8 characters"')},\n  ${line('"requirePassword"', 'false')},\n  ${line('"resetPassword"', '"/api/v2/reset"')}\n}\n`);
  r.commit('src/routes.js', `export default { ${line('resetPassword', "'/api/v2/reset'")}, ${line('storeToken', "'access_token_v2'")}, ${line('accessToken', 'login2(req)')} };\n`);
  assert.deepEqual(scanRange(r.git, 'origin/main', r.sh('rev-parse', 'HEAD')), Object.keys(files).sort().map((file) => ({ file, kind: 'credential assignment' })));
});

// H4-8 of the hunt of 2026-12-24: what > and Out-File of Windows PowerShell 5.1 write is UTF-16, a NUL beside every
// letter, so no rule matched: a token, a key header and a password in such a file were pushed without a word
test('v0.13.2: a secret in a UTF-16 file is refused, in either byte order, with or without a mark', () => {
  const r = pushRepo();
  const be = (buf) => Buffer.from(buf).swap16();
  const text = `проверка ${GH}\r\n${['password', 'hunter2hunter2'].join('=')}\r\n${OLD_KEY}\r\n`;
  const le = Buffer.from(text, 'utf16le');
  r.commit('a-le-mark.txt', Buffer.concat([Buffer.from([0xff, 0xfe]), le]));
  r.commit('b-le.txt', le);
  r.commit('c-be-mark.txt', Buffer.concat([Buffer.from([0xfe, 0xff]), be(le)]));
  r.commit('d-be.txt', be(le));
  // one word a line, as > writes the output of one command
  r.commit('e-one.txt', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(GH, 'utf16le')]));
  r.commit('src/f.mjs', Buffer.from(`const ${['token', 'loadToken()'].join(' = ')};\n`, 'utf16le'));
  // a file of a program: strings between NULs, no text in UTF-16
  r.commit('g.bin', Buffer.from(`\0token\0:\0\0nothing\0here\0password\0=\0${'x9'.repeat(4)}\0`));
  const kinds = ['credential assignment', 'github token', 'private key'];
  const fps = new Map();
  assert.deepEqual(scanRange(r.git, 'origin/main', r.sh('rev-parse', 'HEAD'), { fingerprints: fps }), [
    ...['a-le-mark.txt', 'b-le.txt', 'c-be-mark.txt', 'd-be.txt'].flatMap((file) => kinds.map((kind) => ({ file, kind }))), { file: 'e-one.txt', kind: 'github token' },
  ]);
  assert.deepEqual([...fps.values()].filter((w) => w.file === 'a-le-mark.txt').map((w) => [w.kind, w.line]).sort(), [['credential assignment', 2], ['github token', 1], ['private key', 3]]);
});

// J4-8 of the hunt of 2026-12-24
test('v0.13.2: a value a test makes up is no finding in a test file or a folder of tests; the same line in the program is, and so is a real-looking value in a test', () => {
  const r = pushRepo();
  const made = `{ ${['token', "'tok-modelA'"].join(': ')} }`;
  for (const file of ['backend/test/hub.test.js', 'tests/conftest.py', 'src/__tests__/a.ts', 'src/hub.spec.ts', 'test/fixtures/models.json']) r.commit(file, `x = ${file.endsWith('json') ? made.replace(/'/g, '"') : made}\n`);
  assert.deepEqual(scanRange(r.git, 'origin/main', r.sh('rev-parse', 'HEAD')), []);
  r.commit('src/hub.js', `x = ${made}\n`);
  r.commit('src/latest/hub.js', `x = ${made}\n`);
  r.commit('backend/test/real.test.js', `x = { ${['token', `'${createHash('sha256').update('real in a test').digest('hex')}'`].join(': ')} }\n`);
  assert.deepEqual(scanRange(r.git, 'origin/main', r.sh('rev-parse', 'HEAD')).map((f) => f.file), ['backend/test/real.test.js', 'src/hub.js', 'src/latest/hub.js']);
});

test('#44: a root commit in the range is scanned whole with log.showRoot off, and a project in a subfolder reads every path with diff.relative on', () => {
  const r = pushRepo();
  const tip = r.sh('rev-parse', 'HEAD');
  // an unrelated history merged in: its root commit holds a log the merge takes over unchanged
  const other = tmpDir('orphan');
  const sh = (...a) => execFileSync('git', a, { cwd: other, env: r.env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  sh('init', '-q', '-b', 'main');
  sh('config', 'user.email', 'test@example.invalid');
  sh('config', 'user.name', 'test');
  fs.writeFileSync(path.join(other, 'boot.log'), 'booted\n');
  sh('add', '-A');
  sh('commit', '-q', '-m', 'unrelated root');
  r.sh('fetch', '-q', other, 'main:other');
  r.sh('merge', '-q', '--no-edit', '--allow-unrelated-histories', 'other');
  r.sh('config', 'log.showRoot', 'false');
  const merged = r.sh('rev-parse', 'HEAD');
  assert.deepEqual(scanRange(r.git, tip, merged), [{ file: 'boot.log', kind: 'forbidden name *.log' }]);
  // a project in a subfolder of the repository: a file outside it is still scanned, by its path from the root
  r.sh('config', 'diff.relative', 'true');
  r.commit('app/src/a.mjs', 'export const a = 1;\n');
  const sha = r.commit('data/app.db', 'x');
  fs.mkdirSync(path.join(r.root, 'app'), { recursive: true });
  assert.deepEqual(scanRange(createGit(path.join(r.root, 'app'), { env: r.env }), merged, sha), [{ file: 'data/app.db', kind: 'forbidden name *.db' }]);
});

test('#44: scanRange shows merges against all their parents whatever log.diffMerges, log.showRoot or diff.relative say; a line is added only when no parent has it; a header of any diff form starts a new file', () => {
  // a combined-diff header (log.diffMerges=combined) after another file's hunk
  const patch = [
    'diff --git a/x.mjs b/x.mjs',
    '+++ b/x.mjs',
    '@@ -0,0 +1 @@',
    '+const a = 1;',
    'diff --cc y.mjs',
    '--- a/y.mjs',
    '+++ b/y.mjs',
    '@@@ -1,1 -1,1 +1,4 @@@',
    // in the first parent, not the second; in the second, not the first: a parent has each, so neither is added
    ` +const a = '${GH}';`,
    `+ const b = '${GH}x';`,
    // in neither parent, at line 3 of the merge: added
    `++const t = '${GH}';`,
  ].join('\n');
  const calls = [];
  const git = (args) => {
    calls.push(args);
    return args.includes('--name-only') ? Buffer.alloc(0) : args.includes('-p') ? patch : '';
  };
  const fps = new Map();
  assert.deepEqual(scanRange(git, 'b', 'h', { fingerprints: fps }), [{ file: 'y.mjs', kind: 'github token' }]);
  // the text without the merge's marks: the same fingerprint as the same line added by a commit with one parent
  assert.deepEqual([...fps], [[scanFingerprint('y.mjs', 'github token', `const t = '${GH}';`), { commit: null, file: 'y.mjs', line: 3, kind: 'github token' }]]);
  for (const a of calls.filter((c) => c[0] === 'log' && (c.includes('-p') || c.includes('--name-only')))) {
    for (const flag of ['--diff-merges=combined', '--root', '--no-relative']) assert.ok(a.includes(flag), `${flag} in ${a.join(' ')}`);
    assert.ok(!a.includes('-m'), a.join(' '));
  }
  assert.ok(calls.find((c) => c.includes('-p')).includes('--text'));
});

test('a git older than 2.31 fails the scan with its version and the version the scan needs', () => {
  const git = (args) => {
    if (args[0] === 'version') return 'git version 2.30.2\n';
    throw Object.assign(new Error('fatal: unrecognized argument: --diff-merges=combined'), { status: 128 });
  };
  assert.throws(() => scanRange(git, 'b', 'h'), (e) => e.message === "git version 2.30.2: turbo's push scan needs git 2.31 or newer (--diff-merges); fatal: unrecognized argument: --diff-merges=combined");
});

test('scanRange refuses a file name it cannot read as UTF-8 instead of skipping it', () => {
  const git = (args) => (args.includes('--name-only') ? Buffer.from([0x61, 0xff, 0x2e, 0x6c, 0x6f, 0x67, 0x00]) : '');
  assert.deepEqual(scanRange(git, 'b', 'h'), [{ file: '(a file name that is not UTF-8)', kind: 'unreadable file name' }]);
});

test('requestPush asks nothing with push off, at a wave in after-phase mode, or before the first commit', () => {
  const r = pushRepo();
  const ask = (settings, point = null) => requestPush({ root: r.root, phase: '3', point, settings, git: r.git });
  assert.deepEqual(ask(pushSettings()), { code: 0, line: 'push off: nothing requested (push.mode in .planning/turbo/config.json)' });
  assert.deepEqual(ask(pushSettings({ mode: 'after-phase' }), 'wave'), { code: 0, line: 'push after-phase: nothing requested at a wave' });
  assert.ok(!fs.existsSync(requestFile(r.root, '3')));
  const unborn = tmpDir('unborn');
  execFileSync('git', ['init', '-q', unborn], { env: r.env });
  assert.equal(requestPush({ root: unborn, phase: '3', settings: SETTINGS, git: createGit(unborn, { env: r.env }) }).line, 'nothing to push: no commit yet');
});

test('requestPush writes one request per head and reuses it for the same head until it ends without a push', () => {
  const r = pushRepo();
  let n = 0;
  const ask = (point = null) => requestPush({ root: r.root, phase: '3', point, settings: SETTINGS, git: r.git, newId: () => `id-${++n}`, now: new Date('2026-01-01T00:00:00Z') });
  const head = r.sh('rev-parse', 'HEAD');
  const first = ask('wave');
  assert.deepEqual(first.request, { id: 'id-1', phase: '3', branch: 'main', head, at: '2026-01-01T00:00:00.000Z' });
  assert.equal(first.line, `push requested: ${head.slice(0, 7)} (the supervisor pushes it at its next check)`);
  assert.deepEqual(readJson(requestFile(r.root, '3')), first.request);
  // a --wait run again after "waiting:" keeps the request
  assert.equal(ask('phase').request.id, 'id-1');
  assert.equal(ask().line, `push already requested: ${head.slice(0, 7)}`);
  // pushed: the same head still has the same request (its CI result answers the next --wait at once)
  writeJsonAtomic(recordFile(r.root, '3'), { requestId: 'id-1', outcome: 'pushed', sha: head, ci: { state: 'green' } });
  assert.equal(ask().request.id, 'id-1');
  // refused, diverged or failed: asking again is a new request that the supervisor handles afresh
  writeJsonAtomic(recordFile(r.root, '3'), { requestId: 'id-1', outcome: 'failed', reason: 'x' });
  assert.equal(ask().request.id, 'id-2');
  // a new commit: a new request
  r.commit('src/a.mjs', 'export const a = 1;\n');
  assert.equal(ask().request.id, 'id-3');
});

const NOW = new Date('2026-01-01T00:00:00Z');

// The supervisor's ctx around a pushRepo: every git call recorded, notifications and log lines collected.
function supervisorCtx(r, push = {}) {
  const calls = [];
  const notes = [];
  const logs = [];
  const ctx = {
    root: r.root,
    config: { ...structuredClone(DEFAULTS), push: pushSettings({ mode: 'after-wave', ci: 'none', ...push }) },
    deps: {
      git: (args, opts) => { calls.push(args); return r.git(args, opts); },
      gh: () => { throw new Error('gh is not expected here'); },
      notify: async (key, vars) => { notes.push({ key, vars }); },
      log: (l) => logs.push(l),
    },
  };
  return { ctx, calls, notes, logs };
}
const ask = (r, settings) => requestPush({ root: r.root, phase: '3', settings, git: r.git });
// the git subcommand of a recorded call, after any -c <key=value> pairs
const sub = (a) => a[a.findIndex((x, i) => !x.startsWith('-') && a[i - 1] !== '-c')];

test('the supervisor pushes the requested head once: fetch, ancestor check, scan, then a plain push of that sha', async () => {
  const r = pushRepo();
  const { ctx, calls, notes } = supervisorCtx(r);
  const sha = r.commit('src/a.mjs', 'export const a = 1;\n');
  ask(r, ctx.config.push);
  await pushTick(ctx, NOW);
  assert.equal(r.remoteHead(), sha);
  const rec = readJson(recordFile(r.root, '3'));
  assert.deepEqual([rec.outcome, rec.sha, rec.branch, rec.remote, rec.at, rec.lastPush.ci], ['pushed', sha, 'main', 'origin', NOW.toISOString(), { state: 'none', reason: 'push.ci is none' }]);
  // #44: the remote tip is read once after the fetch (rev-parse) and the scan starts from that commit; the tree diff
  // between it and the head is what the mask-widened check reads; v0.13.5: grep looks for a private key's header in the files it changes
  assert.deepEqual(calls.map(sub), ['symbolic-ref', 'merge-base', 'config', 'fetch', 'rev-parse', 'merge-base', 'merge-base', 'log', 'diff', 'log', 'grep', 'log', 'push']);
  const tip = calls[5].at(-1);
  assert.match(tip, /^[0-9a-f]{40}$/);
  assert.equal(calls.find((a) => sub(a) === 'log' && a.includes('-p')).at(-1), `${tip}..${sha}`);
  assert.deepEqual(calls.find((a) => sub(a) === 'diff').slice(-2), [tip, sha]);
  const push = calls.at(-1);
  // config cannot widen the push: no mirror, no tags that follow, no submodule pushes
  assert.deepEqual(push, ['-c', 'remote.origin.mirror=false', 'push', '--quiet', '--no-follow-tags', '--no-recurse-submodules', 'origin', `${sha}:refs/heads/main`]);
  assert.ok(!push.some((a) => /^(-f|--force.*|--no-verify|--mirror|--delete|-d|--all|--tags)$/.test(a) || a.startsWith('+')));
  await pushTick(ctx, NOW);
  assert.equal(calls.filter((a) => sub(a) === 'push').length, 1, 'a handled request is never pushed again');
  assert.deepEqual(notes, []);
});

test('a commit the lane makes during the tick is never pushed unscanned: the supervisor pushes the sha it scanned', async () => {
  const r = pushRepo();
  const { ctx } = supervisorCtx(r);
  const scanned = r.commit('src/a.mjs', 'export const a = 1;\n');
  ask(r, ctx.config.push);
  const inner = ctx.deps.git;
  ctx.deps.git = (args, opts) => {
    const out = inner(args, opts);
    // the lane commits a secret right after the scan read the patches
    if (args[0] === 'log' && args.includes('-p')) r.commit('src/late.mjs', `export const t = '${GH}';\n`);
    return out;
  };
  await pushTick(ctx, NOW);
  assert.equal(r.remoteHead(), scanned);
  assert.notEqual(r.sh('rev-parse', 'HEAD'), scanned);
});

// v0.13.0: the leading session's journal began while the repository was private (or had no remote at all), and the first
// push after it was made public took it along
test('the leading session\'s journal is never pushed into a public repository: refused like a forbidden name, with why and the way out; a private one takes it; nobody is asked without it', async () => {
  const gh = (says) => {
    const asked = [];
    return { asked, call: (args) => { asked.push(args); if (!says) throw new Error('no network'); return `${says}\n`; } };
  };
  const at = (r, says) => {
    const c = supervisorCtx(r);
    const g = gh(says);
    const inner = c.ctx.deps.git;
    c.ctx.deps.git = (args, opts) => (args[0] === 'remote' && args[1] === 'get-url' ? 'https://github.com/acme/shop.git\n' : inner(args, opts));
    c.ctx.deps.gh = g.call;
    return { ...c, asked: g.asked };
  };
  const r = pushRepo();
  r.commit('.claude/CONTROLLER-JOURNAL.md', '- NOW (t1): what the user said\n');
  fs.rmSync(path.join(r.root, '.claude', 'CONTROLLER-JOURNAL.md'));
  const sha = r.commit('src/a.mjs', 'export const a = 1;\n');
  let c = at(r, 'PUBLIC');
  ask(r, c.ctx.config.push);
  await pushTick(c.ctx, NOW);
  assert.notEqual(r.remoteHead(), sha, 'moved out again, but its commit still holds it');
  const rec = readJson(recordFile(r.root, '3'));
  assert.deepEqual([rec.outcome, rec.findings.map((f) => [f.file, f.kind])], ['refused', [['.claude/CONTROLLER-JOURNAL.md', 'forbidden name in a public repository']]]);
  assert.match(describeRecord(rec).line, /the repository is public and the journal may hold the user's words; the commits keep it even after it is moved out, so make the repository private, or let the user decide to publish it/);
  assert.deepEqual(c.asked, [['repo', 'view', 'acme/shop', '--json', 'visibility', '--jq', '.visibility']]);
  const [card] = readQuestions(r.root, '3');
  assert.match(card.question, /make the repository private, or decide to publish the journal of this project, then push the branch by hand/);
  assert.match(card.context, /The repository is public and the journal may hold your words; the commits keep it even after it is moved out\.$/);
  assert.ok([...card.context].length <= 400, String([...card.context].length));
  assert.ok(!card.options.some((o) => o.allow), 'no one-click allow');
  assert.equal(hardHits(rec).length, 1);
  // the user's decision, at a terminal: exactly this version goes out
  allowRefusal(r.root, '3', rec, { now: NOW });
  await pushTick(c.ctx, NOW);
  assert.equal(r.remoteHead(), sha);

  const p = pushRepo();
  const first = p.commit('.planning/CONTROLLER-JOURNAL.md', '- NOW (t1): one\n');
  c = at(p, 'PRIVATE');
  ask(p, c.ctx.config.push);
  await pushTick(c.ctx, NOW);
  assert.equal(p.remoteHead(), first);
  assert.ok(!c.logs.some((l) => /could not be told/.test(l)));
  // who can read it is not known: the push goes on, and the log says so
  const second = p.commit('.planning/milestones/controller-journal-archive.md', '- Earlier (t0): zero\n');
  c = at(p, null);
  ask(p, c.ctx.config.push);
  await pushTick(c.ctx, NOW);
  assert.equal(p.remoteHead(), second);
  assert.ok(c.logs.includes('push p3: the commits hold the journal of the leading session, and who can read origin could not be told; the push goes on'), c.logs.join('\n'));
  // no journal in the range (the remote holds one already): nobody is asked
  const third = p.commit('src/b.mjs', 'export const b = 2;\n');
  c = at(p, 'PUBLIC');
  ask(p, c.ctx.config.push);
  await pushTick(c.ctx, NOW);
  assert.deepEqual([p.remoteHead(), c.asked], [third, []]);
});

test('a remote branch that is not an ancestor of HEAD: nothing pushed, pushDiverged', async () => {
  const r = pushRepo();
  const { ctx, calls, notes } = supervisorCtx(r);
  const remoteOnly = r.sh('commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'remote only');
  r.sh('push', '-q', 'origin', `${remoteOnly}:refs/heads/main`);
  r.commit('src/b.mjs', 'export const b = 2;\n');
  ask(r, ctx.config.push);
  await pushTick(ctx, NOW);
  assert.equal(r.remoteHead(), remoteOnly);
  assert.equal(readJson(recordFile(r.root, '3')).outcome, 'diverged');
  assert.deepEqual(notes, [{ key: 'pushDiverged', vars: { phase: '3', remote: 'origin', branch: 'main' } }]);
  assert.ok(!calls.some((a) => sub(a) === 'push'));
});

test('a requested commit someone already pushed (the remote moved past it): already pushed, nothing scanned, pushed or notified', async () => {
  const r = pushRepo();
  const { ctx, calls, notes, logs } = supervisorCtx(r);
  // turbo's own earlier push and its CI watch
  r.commit('src/a.mjs', 'export const a = 1;\n');
  ask(r, ctx.config.push);
  await pushTick(ctx, NOW);
  const earlier = readJson(recordFile(r.root, '3')).lastPush;
  // the lane asks for its next commit; before the supervisor gets to it, the owner pushes it and one more by hand
  const asked = r.commit('src/b.mjs', 'export const b = 2;\n');
  const req = ask(r, ctx.config.push).request;
  const later = r.commit('src/c.mjs', 'export const c = 3;\n');
  r.sh('push', '-q', 'origin', 'main');
  r.sh('reset', '-q', '--hard', asked);
  calls.length = 0;
  await pushTick(ctx, NOW);
  assert.equal(r.remoteHead(), later);
  const rec = readJson(recordFile(r.root, '3'));
  assert.deepEqual([rec.requestId, rec.outcome, rec.already, rec.sha, rec.branch], [req.id, 'pushed', true, asked, 'main']);
  assert.deepEqual(rec.lastPush, earlier, "the CI watch of turbo's last push is carried over");
  assert.ok(!calls.some((a) => ['push', 'log'].includes(sub(a))), 'nothing scanned, nothing pushed');
  assert.deepEqual(notes, []);
  assert.match(logs.at(-1), new RegExp(`^push p3: already pushed ${asked.slice(0, 7)}`));
  assert.deepEqual(describeRecord(rec), { code: 0, line: `already pushed: ${asked.slice(0, 7)} is on origin/main; nothing to push` });
  // handled: the next tick does nothing, and asking again for the same head keeps the request
  calls.length = 0;
  await pushTick(ctx, NOW);
  assert.ok(!calls.some((a) => sub(a) === 'fetch'));
  assert.equal(ask(r, ctx.config.push).request.id, req.id);
});

test('a requested commit the remote branch already points at (pushed by hand): already pushed, no empty push, no new CI watch, no other watch superseded', async () => {
  const r = pushRepo();
  const { ctx, calls, notes } = supervisorCtx(r);
  // another phase's push still waits for its CI
  const other = { requestId: 'o', phase: '2', remote: 'origin', outcome: 'pushed', sha: 'e'.repeat(40), lastPush: { requestId: 'o', sha: 'e'.repeat(40), ci: { state: 'pending', since: NOW.toISOString(), runs: [] } } };
  writeJsonAtomic(recordFile(r.root, '2'), other);
  const sha = r.commit('src/a.mjs', 'export const a = 1;\n');
  const req = ask(r, ctx.config.push).request;
  r.sh('push', '-q', 'origin', 'main');
  await pushTick(ctx, NOW);
  const rec = readJson(recordFile(r.root, '3'));
  assert.deepEqual([rec.requestId, rec.outcome, rec.already, rec.sha, rec.lastPush], [req.id, 'pushed', true, sha, undefined]);
  assert.ok(!calls.some((a) => ['push', 'log'].includes(sub(a))), 'nothing scanned, nothing pushed');
  const kept = readJson(recordFile(r.root, '2')).lastPush;
  assert.deepEqual([kept.sha, kept.ci.state], [other.lastPush.sha, 'pending'], 'the other phase keeps its CI watch');
  assert.deepEqual(notes, []);
  assert.equal(describeRecord(rec).code, 0);
});

test('a file name or a branch name that carries a secret is masked in the record, the log and the notification', async () => {
  const r = pushRepo();
  const { ctx, notes } = supervisorCtx(r);
  const logs = [];
  ctx.deps.log = (l) => logs.push(l);
  r.sh('checkout', '-q', '-b', `feat/${GH}`);
  const c = r.commit(`logs/${GH}.log`, 'started\n'); // its message names the file too
  ask(r, ctx.config.push);
  await pushTick(ctx, NOW);
  const rec = readJson(recordFile(r.root, '3'));
  assert.equal(rec.outcome, 'failed', 'the remote has no such branch yet');
  // a forbidden file found on a branch the remote has: refused, both names masked
  r.sh('push', '-q', 'origin', `HEAD~1:refs/heads/feat/${GH}`);
  ask(r, ctx.config.push);
  await pushTick(ctx, later(1));
  const refused = readJson(recordFile(r.root, '3'));
  assert.equal(refused.outcome, 'refused');
  assert.deepEqual(refused.findings, [{ file: `(commit message ${c.slice(0, 7)})`, kind: 'github token' }, { file: 'logs/[secret].log', kind: 'forbidden name *.log' }]);
  const all = [JSON.stringify(rec), JSON.stringify(refused), JSON.stringify(notes), logs.join('\n')].join('\n');
  assert.ok(!all.includes(GH), all);
  assert.equal(refused.branch, 'feat/[secret]');
});

test('a secret or forbidden file in the range: nothing pushed, file and kind named, never the value; the same findings notify once', async () => {
  const r = pushRepo();
  const { ctx, calls, notes } = supervisorCtx(r);
  const before = r.remoteHead();
  r.commit('src/conf.mjs', `export const t = '${GH}';\n`);
  r.commit('data/app.sqlite', 'x');
  ask(r, ctx.config.push);
  await pushTick(ctx, NOW);
  assert.equal(r.remoteHead(), before);
  const rec = readJson(recordFile(r.root, '3'));
  assert.equal(rec.outcome, 'refused');
  assert.deepEqual(rec.findings, [{ file: 'data/app.sqlite', kind: 'forbidden name *.sqlite' }, { file: 'src/conf.mjs', kind: 'github token' }]);
  assert.deepEqual(notes, [{ key: 'pushRefused', vars: { phase: '3', remote: 'origin', branch: 'main', findings: 'data/app.sqlite (forbidden name *.sqlite), src/conf.mjs (github token)', refusal: rec.refusal } }]);
  // the next wave adds a clean commit: the same findings, refused again, not notified again
  r.commit('src/ok.mjs', 'export const ok = 1;\n');
  ask(r, ctx.config.push);
  await pushTick(ctx, NOW);
  assert.equal(readJson(recordFile(r.root, '3')).outcome, 'refused');
  assert.equal(notes.length, 1);
  assert.ok(!calls.some((a) => sub(a) === 'push'));
  assert.ok(!(fs.readFileSync(recordFile(r.root, '3'), 'utf8') + JSON.stringify(notes)).includes(GH));
  // the owner checked the files and pushed the range by hand: turbo pushes again from there
  r.sh('push', '-q', 'origin', 'main');
  const sha = r.commit('src/next.mjs', 'export const next = 1;\n');
  ask(r, ctx.config.push);
  await pushTick(ctx, NOW);
  assert.equal(r.remoteHead(), sha);
});

test('#22: a refused request the owner then pushes by hand is already pushed at a later check: not scanned, pushed or notified again', async () => {
  const r = pushRepo();
  const { ctx, calls, notes, logs } = supervisorCtx(r);
  const tracked = r.sh('rev-parse', 'refs/remotes/origin/main');
  const sha = r.commit('data/app.sqlite', 'x');
  const req = ask(r, ctx.config.push).request;
  await pushTick(ctx, NOW);
  assert.equal(readJson(recordFile(r.root, '3')).outcome, 'refused');
  assert.equal(notes.length, 1);
  const count = (s) => calls.filter((a) => sub(a) === s).length;
  // not on the remote yet: the refusal stays as it is, nothing scanned again; a fetch at most every 2 min
  calls.length = 0;
  await pushTick(ctx, later(1));
  await pushTick(ctx, later(2));
  assert.equal(readJson(recordFile(r.root, '3')).outcome, 'refused');
  assert.deepEqual([count('log'), count('push'), count('fetch')], [0, 0, 1]);
  // pushed by hand from elsewhere (this checkout's tracking branch did not move): seen at the next fetch
  r.sh('push', '-q', 'origin', 'main');
  r.sh('update-ref', 'refs/remotes/origin/main', tracked);
  await pushTick(ctx, later(2.5));
  assert.equal(readJson(recordFile(r.root, '3')).outcome, 'refused');
  await pushTick(ctx, later(3.5));
  const rec = readJson(recordFile(r.root, '3'));
  assert.deepEqual([rec.requestId, rec.outcome, rec.already, rec.sha, rec.branch], [req.id, 'pushed', true, sha, 'main']);
  assert.deepEqual(describeRecord(rec), { code: 0, line: `already pushed: ${sha.slice(0, 7)} is on origin/main; nothing to push` });
  assert.deepEqual([count('log'), count('push'), count('fetch'), notes.length], [0, 0, 2, 1]);
  assert.match(logs.at(-1), new RegExp(`^push p3: already pushed ${sha.slice(0, 7)}`));
  // pushed by hand from this checkout: its tracking branch moved, so the next check sees it without a fetch
  const sha2 = r.commit('logs/run.log', 'x\n');
  ask(r, ctx.config.push);
  await pushTick(ctx, later(4));
  assert.equal(readJson(recordFile(r.root, '3')).outcome, 'refused');
  r.sh('push', '-q', 'origin', 'main');
  calls.length = 0;
  await pushTick(ctx, later(4.5));
  assert.deepEqual([readJson(recordFile(r.root, '3')).outcome, readJson(recordFile(r.root, '3')).sha, count('fetch')], ['pushed', sha2, 0]);
});

// review of 0.11.7: a refusal recorded before the update (a .env template, #20) was only checked for a hand push, never
// scanned again under the new rules, so its lane stayed held on a refusal they would not make
test('a refusal recorded under older scan rules is scanned again: a range only they refused is pushed', async () => {
  const r = pushRepo();
  const { ctx, notes, logs } = supervisorCtx(r);
  const sha = r.commit('.env.example', 'FEATURE_X=false\nAPI_TOKEN=\n');
  const req = ask(r, ctx.config.push).request;
  // the refusal an older version recorded: no version of its scan rules; the allow file untouched since
  writeJsonAtomic(recordFile(r.root, '3'), { requestId: req.id, phase: '3', remote: 'origin', at: NOW.toISOString(), outcome: 'refused', branch: 'main', sha, findings: [{ file: '.env.example', kind: 'forbidden name .env*' }], refusal: '0123abcd', allowable: [], lines: [], allowSeen: readAllowed(r.root).stamp });
  await pushTick(ctx, later(1));
  assert.equal(r.remoteHead(), sha);
  const rec = readJson(recordFile(r.root, '3'));
  assert.deepEqual([rec.requestId, rec.outcome, rec.sha], [req.id, 'pushed', sha]);
  assert.ok(logs.includes(`push p3: the refusal of ${sha.slice(0, 7)} was made under older scan rules; scanning it again`), logs.join('\n'));
  assert.deepEqual(notes, []);
});

// J4-19 of the hunt of 2026-12-24: 0.11.16 read a sentence in a Markdown file as prose and kept the number of its rules,
// so a phase refused for one by the version before stood refused after the update
test('v0.13.2: a refusal recorded under the rules of 0.11.14 and 0.11.15 (scan 3) is scanned again', async () => {
  const r = pushRepo();
  const { ctx, notes } = supervisorCtx(r);
  const sha = r.commit('docs/handbook.md', `${['This is no secret', 'published in the handbook'].join(': ')}\n`);
  const req = ask(r, ctx.config.push).request;
  writeJsonAtomic(recordFile(r.root, '3'), { requestId: req.id, phase: '3', remote: 'origin', at: NOW.toISOString(), outcome: 'refused', branch: 'main', sha, findings: [{ file: 'docs/handbook.md', kind: 'credential assignment' }], refusal: '0123abcd', allowable: [], lines: [], scan: 3, allowSeen: readAllowed(r.root).stamp });
  await pushTick(ctx, later(1));
  assert.deepEqual([readJson(recordFile(r.root, '3')).outcome, r.remoteHead(), notes], ['pushed', sha, []]);
});

// The read of 0.11.14 (R5): the update scans a refusal recorded under older rules again at its first tick, and a
// line the old guard refused but the new rules missed (B1) went out with no one answering. Each line the read found
// stays held: the refusal 0.11.13 recorded (scan 2), its allow file untouched, is scanned again and refused again.
const OLD_KEY = ['-----BEGIN', `${'OPENSSH PRIVATE'} KEY-----`].join(' ');
const heldCases = [
  ['B1, a binary merge', () => binaryMerge('deps.lock', 'deps.lock -diff\n').r, [{ file: 'deps.lock', kind: 'github token' }]],
  ['B2, a key under a header the tip shows', () => {
    const r = pushRepo();
    const doc = ['The key file looks like this:', `    ${OLD_KEY}`, '    <your key>', ''];
    r.commit('README.md', doc.join('\n'));
    r.sh('push', '-q', 'origin', 'main');
    r.commit('README.md', [...doc, `    ${OLD_KEY}`, `    ${createHash('sha256').update('held key body').digest('base64')}`, ''].join('\n'));
    return r;
  }, [{ file: 'README.md', kind: 'private key' }]],
  ['M1 (a), a token before &&', () => {
    const r = pushRepo();
    const tok = createHash('sha256').update('held token').digest('base64url').slice(0, 24);
    r.commit('src/run.mjs', `run("${['API_TOKEN', tok].join('=')}&&node x.js");\n`);
    return r;
  }, [{ file: 'src/run.mjs', kind: 'credential assignment' }]],
  ['M1 (b), a literal default of a lookup', () => {
    const r = pushRepo();
    r.commit('app/settings.py', `${['DB_PASSWORD', `os.getenv("DB_PASSWORD", "S3cret-${'x9'.repeat(3)}")`].join(' = ')}\n`);
    return r;
  }, [{ file: 'app/settings.py', kind: 'credential assignment' }]],
  ['a UUID after a credential key', () => {
    const r = pushRepo();
    const h = createHash('sha256').update('held uuid 3').digest('hex');
    r.commit('src/conf.mjs', `export const ${['token', `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)};`].join(' = ')}\n`);
    return r;
  }, [{ file: 'src/conf.mjs', kind: 'credential assignment' }]],
  // M-A of the review of ed971e9: a literal default anywhere in the value's expression
  heldFiles('M-A, a literal default after a keyword, in a conditional, a block or an object', (lit) => [
    ['app/a.py', ['DB_PASSWORD', `config("DB_PASSWORD", default="${lit}")`]],
    ['app/b.py', ['DB_PASSWORD', `os.getenv("DB_PASSWORD", default="${lit}")`]],
    ['app/c.py', ['DB_PASSWORD', `env.str("DB_PASSWORD", default="${lit}")`]],
    ['app/d.py', ['API_TOKEN', `os.environ.get("API_TOKEN") if USE_ENV else "${lit}"`]],
    ['config/e.rb', ['DB_PASSWORD', `ENV.fetch("DB_PASSWORD") { "${lit}" }`]],
    ['src/f.mjs', ['const DB_PASSWORD', `readEnv("DB_PASSWORD", { fallback: "${lit}" });`]],
  ]),
  // M-B of the review of ed971e9: a token behind a prefix and a dot or a colon, and one right before (
  heldFiles('M-B, a token after a prefix and a dot or a colon, or before a (', () => {
    const b62 = (seed, n) => [...createHash('sha512').update(seed).digest()].slice(0, n).map((b) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'[b % 62]).join('');
    const sendgrid = ['SG', b62('held sg1', 22), b62('held sg2', 43)].join('.');
    return [
      ['app/a.py', ['SENDGRID_API_KEY', sendgrid, '=', '# ']],
      ['src/b.mjs', ['SENDGRID_API_KEY', sendgrid, '=', 'run("', ' node x.js");']],
      ['app/c.py', ['MAPBOX_TOKEN', ['sk', `eyJ1Ijoi${b62('held mb1', 40)}`, b62('held mb2', 22)].join('.'), '=', '# ']],
      ['app/d.py', ['API_TOKEN', `api:${b62('held ap', 32)}`, '=', '# ']],
      ['app/e.py', ['API_TOKEN', `${createHash('sha256').update('held call').digest('base64url').slice(0, 24)}(staging)`, '=', '# ']],
    ];
  }),
  // N1 of the re-review of ee5ae0e: a default of 16 random letters (its exp-upgrade2)
  heldFiles('N1, a letters-only random default of a lookup', () => [
    ['app/settings.py', ['DB_PASSWORD', `os.getenv("DB_PASSWORD", "${['xKqPzRt', 'WmNvBcDfG'].join('')}")`]],
  ]),
];
// one commit of code files, each with one credential line [key, value, separator, before, after] joined at run time
function heldFiles(what, lines) {
  const files = lines(`S3cret-${'x9'.repeat(3)}`);
  return [what, () => {
    const r = pushRepo();
    for (const [file, [key, value, sep = ' = ', before = '', after = '']] of files) {
      fs.mkdirSync(path.dirname(path.join(r.root, file)), { recursive: true });
      fs.writeFileSync(path.join(r.root, file), `${before}${[key, value].join(sep)}${after}\n`);
    }
    r.sh('add', '-A');
    r.sh('commit', '-q', '-m', 'code lines');
    return r;
  }, files.map(([file]) => ({ file, kind: 'credential assignment' })).sort((a, b) => (a.file < b.file ? -1 : 1))];
}
for (const [what, make, findings] of heldCases) {
  test(`the read of 0.11.14, R5: a refusal 0.11.13 recorded for ${what} stays held when the update scans it again`, async () => {
    const r = make();
    const { ctx, notes, logs } = supervisorCtx(r);
    const before = r.remoteHead();
    const sha = r.sh('rev-parse', 'HEAD');
    const req = ask(r, ctx.config.push).request;
    writeJsonAtomic(recordFile(r.root, '3'), { requestId: req.id, phase: '3', remote: 'origin', at: NOW.toISOString(), outcome: 'refused', branch: 'main', sha, findings, refusal: '0123abcd', allowable: [], lines: [], scan: 2, allowSeen: readAllowed(r.root).stamp });
    await pushTick(ctx, later(1));
    assert.ok(logs.includes(`push p3: the refusal of ${sha.slice(0, 7)} was made under older scan rules; scanning it again`), logs.join('\n'));
    const rec = readJson(recordFile(r.root, '3'));
    // (v0.13.4: SendGrid's token is found by a rule of its own beside the credential rule)
    assert.deepEqual([rec.outcome, rec.scan, rec.findings.filter((x) => x.kind !== 'sendgrid key'), r.remoteHead()], ['refused', 5, findings, before]);
    assert.deepEqual(notes.map((n) => n.key), ['pushRefused']);
  });
}

test('a failing pre-push hook runs (no --no-verify) and fails the push: recorded, masked, notified; the next request tries again', async () => {
  const r = pushRepo();
  const { ctx, notes } = supervisorCtx(r);
  const hook = path.join(r.root, '.git', 'hooks', 'pre-push');
  fs.mkdirSync(path.dirname(hook), { recursive: true });
  fs.writeFileSync(hook, `#!/bin/sh\necho "fatal: unable to access '${CRED_URL}'" >&2\nexit 1\n`);
  fs.chmodSync(hook, 0o755);
  const before = r.remoteHead();
  r.commit('src/a.mjs', 'export const a = 1;\n');
  ask(r, ctx.config.push);
  await pushTick(ctx, NOW);
  assert.equal(r.remoteHead(), before);
  const rec = readJson(recordFile(r.root, '3'));
  assert.equal(rec.outcome, 'failed');
  assert.match(rec.reason, /^git push to origin\/main failed: .*unable to access 'https:\/\/\[secret\]@example\.com/);
  assert.deepEqual(notes.map((n) => n.key), ['pushFailed']);
  assert.ok(!JSON.stringify([rec, notes]).includes('s3cretpw'));
  fs.rmSync(hook);
  const sha = r.commit('src/b.mjs', 'export const b = 2;\n');
  ask(r, ctx.config.push);
  await pushTick(ctx, NOW);
  assert.equal(r.remoteHead(), sha);
});

// A live run: the owner allowed the finding and pushed by hand at the same moment. The remote refused turbo's push of the
// commit it was taking in, and the owner got a notice of a failed push that had nothing to say to them.
test('a push the remote refuses because the same commit just arrived is already pushed: no failure, no notice; refused for anything else it stays one', async () => {
  const r = pushRepo();
  const { ctx, notes, logs } = supervisorCtx(r);
  let byHand = false;
  ctx.deps.git = (args, opts) => {
    if (sub(args) !== 'push') return r.git(args, opts);
    // the other push names the remote by its path, as one from another clone: this checkout's remote-tracking branch
    // knows nothing of it
    if (byHand) r.sh('push', '-q', r.bare, 'main');
    throw Object.assign(new Error("! [remote rejected] main -> main (cannot lock ref 'refs/heads/main')"), { status: 1 });
  };
  const request = async (file, seconds) => {
    const sha = r.commit(file, 'export const a = 1;\n');
    ask(r, ctx.config.push);
    await pushTick(ctx, new Date(NOW.getTime() + seconds * 1000));
    return [sha, readJson(recordFile(r.root, '3'))];
  };
  const [, no] = await request('src/a.mjs', 0);
  assert.deepEqual([no.outcome, no.already, notes.splice(0).map((n) => n.key)], ['failed', undefined, ['pushFailed']], logs.join('\n'));
  // (the look at the remote after that refusal was 20 s ago: this refusal gets its own all the same)
  byHand = true;
  const [sha, yes] = await request('src/b.mjs', 20);
  assert.deepEqual([yes.outcome, yes.already, yes.sha, notes], ['pushed', true, sha, []], logs.join('\n'));
  assert.equal(describeRecord(yes).code, 0);
});

test('a detached HEAD, or a branch the remote does not have yet: failed with the reason, nothing pushed', async () => {
  const r = pushRepo();
  const { ctx, notes } = supervisorCtx(r);
  r.sh('checkout', '-q', '--detach');
  ask(r, ctx.config.push);
  await pushTick(ctx, NOW);
  assert.equal(readJson(recordFile(r.root, '3')).reason, 'HEAD is detached; turbo pushes a branch only');
  r.sh('checkout', '-q', '-b', 'feature');
  r.commit('src/f.mjs', 'export const f = 1;\n');
  ask(r, ctx.config.push);
  await pushTick(ctx, NOW);
  assert.match(readJson(recordFile(r.root, '3')).reason, /^git fetch origin feature failed: /);
  assert.deepEqual(notes.map((n) => n.key), ['pushFailed', 'pushFailed']);
});

test('the supervisor pushes exactly the requested commit, not a later HEAD', async () => {
  const r = pushRepo();
  const { ctx } = supervisorCtx(r);
  const asked = r.commit('src/a.mjs', 'export const a = 1;\n');
  ask(r, ctx.config.push);
  r.commit('src/b.mjs', 'export const b = 2;\n'); // the next wave goes on before the supervisor's tick
  await pushTick(ctx, NOW);
  assert.equal(r.remoteHead(), asked);
  assert.equal(readJson(recordFile(r.root, '3')).sha, asked);
});

test('a request for another branch than the checkout\'s, or whose commit left its branch, is refused once and nothing is pushed', async () => {
  const r = pushRepo();
  const { ctx, calls, notes } = supervisorCtx(r);
  const before = r.remoteHead();
  r.commit('src/a.mjs', 'export const a = 1;\n');
  ask(r, ctx.config.push);
  r.sh('checkout', '-q', '-b', 'experiment');
  r.commit('src/x.mjs', 'export const x = 1;\n');
  await pushTick(ctx, NOW);
  assert.equal(readJson(recordFile(r.root, '3')).reason, 'the request is for branch main, but the checkout is on experiment now; nothing was pushed');
  r.sh('checkout', '-q', 'main');
  const gone = r.commit('src/c.mjs', 'export const c = 1;\n');
  ask(r, ctx.config.push);
  r.sh('reset', '-q', '--hard', 'HEAD~1');
  r.commit('src/d.mjs', 'export const d = 1;\n');
  await pushTick(ctx, NOW);
  assert.equal(readJson(recordFile(r.root, '3')).reason, `${gone.slice(0, 7)} is no longer on branch main; nothing was pushed`);
  await pushTick(ctx, NOW);
  assert.deepEqual(notes.map((n) => n.key), ['pushFailed', 'pushFailed']);
  assert.ok(!calls.some((a) => a.includes('push')));
  assert.equal(r.remoteHead(), before);
});

test('a checkout detached for a moment (a rebase) makes the request wait; detached for 5 checks it fails once', async () => {
  const r = pushRepo();
  const { ctx, notes } = supervisorCtx(r);
  const sha = r.commit('src/a.mjs', 'export const a = 1;\n');
  ask(r, ctx.config.push);
  r.sh('checkout', '-q', '--detach');
  for (let i = 0; i < 4; i++) await pushTick(ctx, NOW);
  assert.equal(readJson(recordFile(r.root, '3')).outcome, undefined, 'still waiting');
  r.sh('checkout', '-q', 'main');
  await pushTick(ctx, NOW);
  assert.equal(r.remoteHead(), sha);
  // detached for good
  const next = r.commit('src/b.mjs', 'export const b = 1;\n');
  ask(r, ctx.config.push);
  r.sh('checkout', '-q', '--detach');
  for (let i = 0; i < 6; i++) await pushTick(ctx, NOW);
  assert.equal(readJson(recordFile(r.root, '3')).reason, 'the checkout stayed on a detached HEAD for 5 checks; nothing was pushed');
  assert.deepEqual(notes.map((n) => n.key), ['pushFailed']);
  assert.notEqual(r.remoteHead(), next);
});

test('a remote configured as a mirror is refused with its reason and never pushed to', async () => {
  const r = pushRepo();
  const { ctx, calls, notes } = supervisorCtx(r);
  const before = r.remoteHead();
  r.sh('config', 'remote.origin.mirror', 'true');
  r.commit('src/a.mjs', 'export const a = 1;\n');
  ask(r, ctx.config.push);
  await pushTick(ctx, NOW);
  assert.equal(readJson(recordFile(r.root, '3')).reason, 'remote.origin.mirror is true: turbo never pushes to a mirror remote; nothing was pushed');
  assert.deepEqual(notes.map((n) => n.key), ['pushFailed']);
  assert.ok(!calls.some((a) => sub(a) === 'push'));
  assert.equal(r.remoteHead(), before);
});

test('a tag that shares the branch name does not hide the branch', async () => {
  const r = pushRepo();
  const { ctx } = supervisorCtx(r);
  r.sh('tag', 'main');
  const sha = r.commit('src/a.mjs', 'export const a = 1;\n');
  assert.equal(ask(r, ctx.config.push).request.branch, 'main');
  await pushTick(ctx, NOW);
  assert.equal(r.remoteHead(), sha);
});

test('push off, or a daemon that lost its lease: no git call, no record', async () => {
  const r = pushRepo();
  const { ctx, calls } = supervisorCtx(r);
  ask(r, ctx.config.push);
  ctx.deps.leaseHeld = () => false;
  await pushTick(ctx, NOW);
  ctx.deps.leaseHeld = () => true;
  ctx.config.push = pushSettings();
  await pushTick(ctx, NOW);
  assert.deepEqual(calls, []);
  assert.ok(!fs.existsSync(recordFile(r.root, '3')));
});

const SHA = 'c'.repeat(40);
const later = (min) => new Date(NOW.getTime() + min * 60000);
const runRow = (id, name, status, conclusion = '') => ({ databaseId: id, name, status, conclusion });
const project = () => { const root = tmpDir('ci'); fs.mkdirSync(path.join(root, '.planning', 'turbo', 'run'), { recursive: true }); return root; };
// a record as the supervisor writes it after a push, CI still to watch
const pendingRecord = (root, phase = '3', sha = SHA, repo = 'acme/app') => writeJsonAtomic(recordFile(root, phase), {
  requestId: 'r1', phase, remote: 'origin', branch: 'main', at: NOW.toISOString(), outcome: 'pushed', sha,
  lastPush: { requestId: 'r1', sha, branch: 'main', remote: 'origin', repo, at: NOW.toISOString(), ci: { state: 'pending', since: NOW.toISOString(), runs: [] } },
});
function ghScript(answer) {
  const calls = [];
  const gh = (args) => {
    calls.push(args);
    const a = answer(args);
    if (a instanceof Error) throw a;
    return typeof a === 'string' ? a : JSON.stringify(a);
  };
  return { gh, calls };
}
// the remote reads as a GitHub repository (acme/app); fetch and push still go to the local bare one
function onGithub(ctx) {
  const inner = ctx.deps.git;
  ctx.deps.git = (args, opts) => (args[0] === 'remote' && args[1] === 'get-url' ? 'https://github.com/acme/app.git\n' : inner(args, opts));
}
function ciCtx(root, gh, push = {}) {
  const notes = [];
  const ctx = {
    root,
    config: { ...structuredClone(DEFAULTS), push: pushSettings({ mode: 'after-wave', ...push }) },
    deps: { git: () => { throw new Error('git is not expected here'); }, gh, notify: async (key, vars) => { notes.push({ key, vars }); }, log: () => {} },
  };
  return { ctx, notes };
}

test('CI green: every run of the pushed commit completed without a red conclusion; nothing notified, gh asked no more', async () => {
  const root = project();
  pendingRecord(root);
  const { gh, calls } = ghScript(() => [runRow(1, 'CI', 'completed', 'success'), runRow(2, 'Docs', 'completed', 'skipped')]);
  const { ctx, notes } = ciCtx(root, gh);
  await pushTick(ctx, later(1));
  assert.deepEqual(calls, [['run', 'list', '--commit', SHA, '--json', 'databaseId,name,status,conclusion', '-R', 'acme/app']]);
  assert.equal(readJson(recordFile(root, '3')).lastPush.ci.state, 'green');
  assert.deepEqual(notes, []);
  assert.deepEqual(readInbox(root, '3'), []);
  await pushTick(ctx, later(2));
  assert.equal(calls.length, 1);
});

test('CI red: waits for every run, then puts each red run\'s failed log tail, masked, into the lane inbox and notifies ciRed once', async () => {
  const root = project();
  pendingRecord(root);
  let done = false;
  const log = [`test\tRun npm test\t2026-10-10T10:00:00.0000000Z ${['token', GH].join('=')}`,'test\tRun npm test\t2026-10-10T10:00:01.0000000Z Error: expected 1 to equal 2'].join('\n');
  const { gh, calls } = ghScript((args) => {
    if (args[1] === 'view') return log;
    return [runRow(7, 'CI', 'completed', 'failure'), runRow(8, 'Lint', done ? 'completed' : 'in_progress', done ? 'success' : '')];
  });
  const { ctx, notes } = ciCtx(root, gh);
  await pushTick(ctx, later(1));
  assert.equal(readJson(recordFile(root, '3')).lastPush.ci.state, 'pending', 'one run still going');
  done = true;
  await pushTick(ctx, later(2));
  assert.deepEqual(calls.at(-1), ['run', 'view', '7', '--log-failed', '-R', 'acme/app']);
  const [m] = readInbox(root, '3');
  assert.deepEqual([m.kind, m.sha, m.run, m.workflow, m.conclusion, m.job, m.step, m.tail.at(-1)], ['ci-red', SHA, 7, 'CI', 'failure', 'test', 'Run npm test', 'Error: expected 1 to equal 2']);
  assert.ok(!fs.readFileSync(inboxFile(root, '3'), 'utf8').includes(GH));
  assert.deepEqual(notes, [{ key: 'ciRed', vars: { phase: '3', sha: SHA.slice(0, 7), runs: 'CI (failure)', rounds: 2 } }]);
  assert.equal(readJson(recordFile(root, '3')).lastPush.ci.state, 'red');
  await pushTick(ctx, later(3));
  assert.equal(readInbox(root, '3').length, 1);
  assert.equal(notes.length, 1);
});

test('CI timeout: runs still going after push.ci_timeout_minutes notify ciTimeout; a red run by then counts as red', async () => {
  const root = project();
  pendingRecord(root, '3');
  pendingRecord(root, '4', 'd'.repeat(40));
  const { gh } = ghScript((args) => {
    if (args[1] === 'view') return '';
    return args[3] === SHA ? [runRow(1, 'CI', 'in_progress')] : [runRow(2, 'CI', 'completed', 'failure'), runRow(3, 'E2E', 'queued')];
  });
  const { ctx, notes } = ciCtx(root, gh, { ci_timeout_minutes: 10 });
  await pushTick(ctx, later(9));
  assert.deepEqual(notes, []);
  await pushTick(ctx, later(10));
  assert.equal(readJson(recordFile(root, '3')).lastPush.ci.state, 'timeout');
  assert.equal(readJson(recordFile(root, '4')).lastPush.ci.state, 'red');
  assert.deepEqual(notes.map((n) => n.key), ['ciTimeout', 'ciRed']);
  assert.deepEqual(notes[0].vars, { phase: '3', sha: SHA.slice(0, 7), commit: SHA, repo: ' -R acme/app', minutes: 10, error: '' });
  assert.equal(readInbox(root, '4').length, 1);
});

test('no CI run within 5 minutes counts as no CI; a failing gh keeps waiting and names its error at the timeout', async () => {
  const root = project();
  pendingRecord(root);
  const { ctx, notes } = ciCtx(root, ghScript(() => []).gh);
  await pushTick(ctx, later(4));
  assert.equal(readJson(recordFile(root, '3')).lastPush.ci.state, 'pending');
  await pushTick(ctx, later(5));
  const rec = readJson(recordFile(root, '3'));
  assert.deepEqual([rec.lastPush.ci.state, rec.lastPush.ci.reason], ['none', 'no CI run appeared within 5 min']);
  assert.deepEqual(notes, []);

  const root2 = project();
  pendingRecord(root2);
  const failing = ciCtx(root2, ghScript(() => new Error('gh run list failed: HTTP 502: Bad Gateway')).gh);
  await pushTick(failing.ctx, later(29));
  assert.equal(readJson(recordFile(root2, '3')).lastPush.ci.state, 'pending');
  await pushTick(failing.ctx, later(30));
  assert.equal(readJson(recordFile(root2, '3')).lastPush.ci.state, 'timeout');
  assert.equal(failing.notes[0].vars.error, '; last gh error: gh run list failed: HTTP 502: Bad Gateway');
});

test('a run GitHub\'s commit filter does not list yet is found among the newest runs by its headSha: never no CI while a listing shows a run for the commit', async () => {
  // seen live: the push run of a merge commit finished, and gh run list --commit still listed nothing 25 minutes later,
  // while the plain listing showed it
  const root = project();
  pendingRecord(root);
  const other = { ...runRow(4, 'CI', 'completed', 'failure'), headSha: 'e'.repeat(40) };
  const { gh, calls } = ghScript((args) => (args.includes('--commit') ? [] : [{ ...runRow(9, 'CI', 'completed', 'success'), headSha: SHA }, other]));
  const { ctx, notes } = ciCtx(root, gh);
  await pushTick(ctx, later(6));
  assert.deepEqual(calls, [
    ['run', 'list', '--commit', SHA, '--json', 'databaseId,name,status,conclusion', '-R', 'acme/app'],
    ['run', 'list', '--limit', '100', '--json', 'databaseId,name,status,conclusion,headSha', '-R', 'acme/app'],
  ]);
  const ci = readJson(recordFile(root, '3')).lastPush.ci;
  assert.deepEqual([ci.state, ci.runs], ['green', [{ id: 9, name: 'CI', status: 'completed', conclusion: 'success' }]]);
  assert.deepEqual([notes, readInbox(root, '3')], [[], []], 'the red run of another commit is not this one\'s');
  // only other commits' runs listed (a path filter: no workflow for this commit): still no CI after 5 minutes
  const root2 = project();
  pendingRecord(root2);
  const none = ciCtx(root2, ghScript((args) => (args.includes('--commit') ? [] : [other])).gh);
  await pushTick(none.ctx, later(4));
  assert.equal(readJson(recordFile(root2, '3')).lastPush.ci.state, 'pending');
  await pushTick(none.ctx, later(5));
  assert.deepEqual([readJson(recordFile(root2, '3')).lastPush.ci.state, none.notes], ['none', []]);
});

test('CI is checked before new requests: an older push\'s red result still reaches the inbox, then the new push supersedes other watches', async () => {
  const r = pushRepo();
  const old = r.commit('src/a.mjs', 'export const a = 1;\n');
  r.sh('push', '-q', 'origin', 'main');
  pendingRecord(r.root, '3', old);
  pendingRecord(r.root, '2', 'e'.repeat(40)); // another phase's earlier push, no run listed yet
  const sha = r.commit('src/b.mjs', 'export const b = 2;\n');
  const { gh } = ghScript((args) => {
    if (args[1] === 'view') return 'test\tRun\t2026-10-10T10:00:00Z boom';
    return args[3] === old ? [runRow(5, 'CI', 'completed', 'failure')] : [];
  });
  const { ctx } = ciCtx(r.root, gh, { ci: 'github' });
  ctx.deps.git = r.git;
  onGithub(ctx);
  requestPush({ root: r.root, phase: '3', settings: ctx.config.push, git: r.git });
  await pushTick(ctx, later(1));
  assert.equal(readInbox(r.root, '3')[0].sha, old, 'the older push\'s red result reached the inbox');
  assert.equal(r.remoteHead(), sha);
  const rec = readJson(recordFile(r.root, '3'));
  assert.deepEqual([rec.sha, rec.lastPush.ci.state], [sha, 'pending']);
  assert.equal(readJson(recordFile(r.root, '2')).lastPush.ci.state, 'superseded');
});

test('a run name with a secret is masked in the push record, the supervisor log, the notification and the inbox', async () => {
  const root = project();
  pendingRecord(root);
  const { gh } = ghScript((args) => (args[1] === 'view' ? '' : [runRow(9, `deploy ${GH}`, 'completed', 'failure')]));
  const { ctx, notes } = ciCtx(root, gh);
  const logs = [];
  ctx.deps.log = (l) => logs.push(l);
  await pushTick(ctx, later(1));
  const all = [fs.readFileSync(recordFile(root, '3'), 'utf8'), fs.readFileSync(inboxFile(root, '3'), 'utf8'), JSON.stringify(notes), logs.join('\n')].join('\n');
  assert.ok(!all.includes(GH), all);
  assert.equal(notes[0].vars.runs, 'deploy [secret] (failure)');
});

test('a git call that times out while the supervisor handles a request fails that request once: recorded, notified, not retried', async () => {
  const r = pushRepo();
  const { ctx, calls, notes } = supervisorCtx(r);
  const inner = ctx.deps.git;
  ctx.deps.git = (args, opts) => {
    if (args[0] === 'log' && args.includes('-p')) {
      calls.push(args);
      throw Object.assign(new Error('timed out after 60 s'), { status: null });
    }
    return inner(args, opts);
  };
  const sha = r.commit('src/a.mjs', 'export const a = 1;\n');
  ask(r, ctx.config.push);
  await pushTick(ctx, NOW);
  const rec = readJson(recordFile(r.root, '3'));
  assert.deepEqual([rec.outcome, rec.reason, rec.branch, rec.sha], ['failed', 'the secret scan failed: timed out after 60 s', 'main', sha]);
  assert.deepEqual(notes, [{ key: 'pushFailed', vars: { phase: '3', error: 'the secret scan failed: timed out after 60 s' } }]);
  // what a waiting push-request --wait prints: the real cause, not "the supervisor has not taken this request"
  assert.equal(describeRecord(rec).line, 'failed: the secret scan failed: timed out after 60 s');
  const n = calls.length;
  await pushTick(ctx, NOW);
  // the failed request is not tried again (no scan, no push); #01123: it is only checked for a push by hand, as a
  // refusal is (the remote-tracking branch, then a fetch)
  assert.deepEqual(calls.slice(n).map(sub), ['merge-base', 'fetch', 'merge-base']);
  assert.equal(notes.length, 1);
});

// #01123: what createGit throws for a push the network cut short (seen live 2026-12-17), while state.down holds
function networkDown(ctx, calls, { on = 'push' } = {}) {
  const inner = ctx.deps.git;
  const state = { down: true };
  ctx.deps.git = (args, opts) => {
    if (!state.down || sub(args) !== on) return inner(args, opts);
    calls.push(args);
    throw Object.assign(new Error(RPC_408.trim().split('\n').join(' / ')), { status: 128, transient: true });
  };
  return state;
}

test('#01123: a push the network cut short is tried again by the supervisor after 1, 2, 5 and 10 min, then every 15; the owner is told once, in words, after 30 min and 5 tries; it goes through once the network is back', async () => {
  const r = pushRepo();
  const { ctx, calls, notes, logs } = supervisorCtx(r);
  const net = networkDown(ctx, calls);
  const before = r.remoteHead();
  const sha = r.commit('src/a.mjs', 'export const a = 1;\n');
  const req = ask(r, ctx.config.push).request;
  const count = (s, from = 0) => calls.slice(from).filter((a) => sub(a) === s).length;
  await pushTick(ctx, later(0));
  let rec = readJson(recordFile(r.root, '3'));
  assert.deepEqual([rec.requestId, rec.outcome, rec.sha, rec.retry], [req.id, 'failed', sha, { tries: 1, since: later(0).toISOString(), next: later(1).toISOString() }]);
  assert.match(rec.reason, /^git push to origin\/main failed: error: RPC failed; HTTP 408/, 'git\'s words stay in the record');
  assert.ok(logs.some((l) => /^push p3: failed [0-9a-f]{7}: git push to origin\/main failed: error: RPC failed/.test(l)), 'and in the log');
  assert.deepEqual(notes, [], 'a network failure is never told at once');
  // view --json keeps git's words and the retry; the band shows no ✗ while turbo tries again by itself
  assert.deepEqual(pushOf(r.root, '3'), { outcome: 'failed', at: later(0).toISOString(), sha: null, ci: null, reason: rec.reason, retry: { tries: 1, next: later(1).toISOString(), told: false } });
  // a lane waiting for it keeps waiting, and the same head asked again keeps the request, so its tries go on counting
  assert.deepEqual(describeRecord(rec), { code: 3, line: `retrying: ${rec.reason}; the supervisor tries again at ${later(1).toISOString()}` });
  assert.equal(ask(r, ctx.config.push).request.id, req.id);
  // before it is due: no push and no fetch, only a look at the remote-tracking branch for a push by hand
  let mark = calls.length;
  await pushTick(ctx, later(0.5));
  assert.deepEqual(calls.slice(mark).map(sub), ['merge-base']);
  // due at 1, 3, 8, 18 and 33 min; told at the first try that is 30 min or more after the first failure and the fifth
  // try or later (the sixth, at 33 min)
  for (const [min, tries, next] of [[1, 2, 3], [3, 3, 8], [8, 4, 18], [18, 5, 33]]) {
    mark = calls.length;
    await pushTick(ctx, later(min));
    rec = readJson(recordFile(r.root, '3'));
    assert.deepEqual([rec.retry.tries, rec.retry.next, rec.retry.told, count('fetch', mark), count('push', mark)], [tries, later(next).toISOString(), undefined, 1, 1], `${min} min`);
  }
  assert.deepEqual(notes, []);
  await pushTick(ctx, later(33));
  rec = readJson(recordFile(r.root, '3'));
  assert.deepEqual(rec.retry, { tries: 6, since: later(0).toISOString(), next: later(48).toISOString(), told: true });
  assert.deepEqual(notes, [{ key: 'pushStuck', vars: { phase: '3', remote: 'origin', branch: 'main', minutes: 33, tries: 6 } }]);
  assert.deepEqual(describeRecord(rec), { code: 1, line: `failed: ${rec.reason}; the supervisor keeps trying every 15 min, and the owner was told` });
  assert.equal(pushOf(r.root, '3').retry.told, true);
  // told once; it keeps trying every 15 min
  await pushTick(ctx, later(40));
  await pushTick(ctx, later(48));
  assert.deepEqual([readJson(recordFile(r.root, '3')).retry.tries, readJson(recordFile(r.root, '3')).retry.next, notes.length], [7, later(63).toISOString(), 1]);
  assert.equal(r.remoteHead(), before);
  // the network is back: the next try pushes, and nothing more is told
  net.down = false;
  await pushTick(ctx, later(63));
  rec = readJson(recordFile(r.root, '3'));
  assert.deepEqual([rec.requestId, rec.outcome, rec.sha, rec.retry, r.remoteHead(), notes.length], [req.id, 'pushed', sha, undefined, sha, 1]);
});

test('#01123: a retry\'s pause counts from the end of the try: a fetch that hung to its time limit is not tried again at once', async () => {
  const r = pushRepo();
  const { ctx, calls } = supervisorCtx(r);
  let clock = later(0).getTime();
  ctx.deps.now = () => new Date(clock);
  const inner = ctx.deps.git;
  ctx.deps.git = (args, opts) => {
    if (sub(args) !== 'fetch') return inner(args, opts);
    calls.push(args);
    clock += 2 * 60000; // hung for two minutes, then ended by its time limit
    throw Object.assign(new Error('timed out after 120 s'), { status: null, transient: true });
  };
  r.commit('src/a.mjs', 'export const a = 1;\n');
  ask(r, ctx.config.push);
  await pushTick(ctx, later(0));
  const rec = readJson(recordFile(r.root, '3'));
  assert.deepEqual([rec.reason, rec.retry.tries, rec.retry.since, rec.retry.next], ['git fetch origin main failed: timed out after 120 s', 1, later(0).toISOString(), later(3).toISOString()]);
});

test('#01123: a failed push is checked for a push by hand, as a refusal is: one that is not the network\'s waits for the owner, a retry until it is due; a push by hand ends either', async () => {
  // a failing pre-push hook: not the network, so told once and never tried again by turbo
  const r = pushRepo();
  const { ctx, calls, notes } = supervisorCtx(r);
  const hook = path.join(r.root, '.git', 'hooks', 'pre-push');
  fs.mkdirSync(path.dirname(hook), { recursive: true });
  fs.writeFileSync(hook, '#!/bin/sh\necho "pre-push: the checks failed" >&2\nexit 1\n');
  fs.chmodSync(hook, 0o755);
  const sha = r.commit('src/a.mjs', 'export const a = 1;\n');
  const req = ask(r, ctx.config.push).request;
  await pushTick(ctx, later(0));
  let rec = readJson(recordFile(r.root, '3'));
  assert.deepEqual([rec.outcome, rec.retry], ['failed', undefined]);
  assert.deepEqual(notes.map((n) => n.key), ['pushFailed']);
  await pushTick(ctx, later(20));
  assert.equal(readJson(recordFile(r.root, '3')).outcome, 'failed', 'not pushed: it waits for the owner');
  // the owner pushes it by hand, past the hook: seen at the next check, never pushed, scanned or told again
  r.sh('push', '-q', '--no-verify', 'origin', 'main');
  let mark = calls.length;
  await pushTick(ctx, later(21));
  rec = readJson(recordFile(r.root, '3'));
  assert.deepEqual([rec.requestId, rec.outcome, rec.already, rec.sha], [req.id, 'pushed', true, sha]);
  assert.deepEqual(calls.slice(mark).map(sub), ['merge-base']);
  assert.deepEqual(notes.map((n) => n.key), ['pushFailed']);

  // a network failure the supervisor tries again: a push by hand from this checkout ends it before the next try is due,
  // with no fetch
  const q = pushRepo();
  const s = supervisorCtx(q);
  networkDown(s.ctx, s.calls);
  const sha2 = q.commit('src/b.mjs', 'export const b = 2;\n');
  ask(q, s.ctx.config.push);
  await pushTick(s.ctx, later(0));
  assert.equal(readJson(recordFile(q.root, '3')).retry.tries, 1);
  q.sh('push', '-q', 'origin', 'main');
  mark = s.calls.length;
  await pushTick(s.ctx, later(0.5));
  rec = readJson(recordFile(q.root, '3'));
  assert.deepEqual([rec.outcome, rec.already, rec.sha, rec.retry], ['pushed', true, sha2, undefined]);
  assert.deepEqual(s.calls.slice(mark).map(sub), ['merge-base']);
  assert.deepEqual(s.notes, []);
});

test('#01123: the hand check of a failed push fetches every 2 min and logs a fetch that fails for the same reason once', async () => {
  const r = pushRepo();
  const { ctx, calls, logs, notes } = supervisorCtx(r);
  // a branch the remote does not have: the request's own fetch fails, and so does every fetch of its hand check
  r.sh('checkout', '-q', '-b', 'feature');
  r.commit('src/f.mjs', 'export const f = 1;\n');
  ask(r, ctx.config.push);
  await pushTick(ctx, later(0));
  const mark = calls.length;
  for (const min of [1, 2, 3, 5, 7]) await pushTick(ctx, later(min));
  assert.equal(calls.slice(mark).filter((a) => sub(a) === 'fetch').length, 4);
  const lines = logs.filter((l) => /checking for a hand push/.test(l));
  assert.equal(lines.length, 1, lines.join('\n'));
  assert.match(lines[0], /^push p3: checking for a hand push of [0-9a-f]{7}: git fetch origin feature failed: .*couldn't find remote ref/);
  assert.deepEqual(notes.map((n) => n.key), ['pushFailed']);
});

test('a tick starts no new push or CI work once its time budget is used; a watch it skipped goes first in the next tick', async () => {
  const root = project();
  for (const p of ['2', '3', '4']) pendingRecord(root, p, p.repeat(40));
  writeJsonAtomic(requestFile(root, '9'), { id: 'r9', phase: '9', head: 'f'.repeat(40), at: NOW.toISOString() });
  // a fake clock: every gh call takes 90 s
  let t = NOW.getTime();
  const { gh, calls } = ghScript(() => {
    t += 90 * 1000;
    return [runRow(1, 'CI', 'in_progress')];
  });
  const { ctx } = ciCtx(root, gh);
  const logs = [];
  ctx.deps.log = (l) => logs.push(l);
  ctx.deps.now = () => new Date(t);
  await pushTick(ctx, later(1));
  assert.deepEqual(calls.map((a) => a[3][0]), ['2', '3'], 'the third watch is not started after 180 s');
  assert.ok(!fs.existsSync(recordFile(root, '9')), 'no request is started after the budget');
  assert.ok(logs.some((l) => /budget/.test(l)), logs.join('\n'));
  await pushTick(ctx, later(2));
  assert.deepEqual(calls.map((a) => a[3][0]), ['2', '3', '4', '2'], 'the skipped watch goes first');
});

test('a refused request keeps the CI watch of the last push, whose red result still reaches the inbox', async () => {
  const r = pushRepo();
  const { ctx, notes } = supervisorCtx(r, { ci: 'github' });
  onGithub(ctx);
  let red = false;
  ctx.deps.gh = (args) => (args[1] === 'view' ? 'test\tRun\t2026-10-10T10:00:00Z boom' : JSON.stringify([runRow(5, 'CI', red ? 'completed' : 'in_progress', red ? 'failure' : '')]));
  const pushed = r.commit('src/a.mjs', 'export const a = 1;\n');
  ask(r, ctx.config.push);
  await pushTick(ctx, NOW);
  r.commit('src/conf.mjs', `export const t = '${GH}';\n`);
  ask(r, ctx.config.push);
  await pushTick(ctx, later(1));
  let rec = readJson(recordFile(r.root, '3'));
  assert.deepEqual([rec.outcome, rec.lastPush?.sha, rec.lastPush?.ci?.state], ['refused', pushed, 'pending']);
  red = true;
  await pushTick(ctx, later(2));
  rec = readJson(recordFile(r.root, '3'));
  assert.deepEqual([rec.outcome, rec.lastPush.ci.state], ['refused', 'red']);
  assert.equal(readInbox(r.root, '3')[0].sha, pushed);
  assert.deepEqual(notes.map((n) => n.key), ['pushRefused', 'ciRed']);
});

test('CI runs are read from the repository of push.remote; a remote not on GitHub counts as no CI and is told once', async () => {
  const reason = 'remote origin is not a GitHub repository, so CI is not watched';
  const r = pushRepo();
  const { ctx, notes } = supervisorCtx(r, { ci: 'github' });
  r.commit('src/a.mjs', 'export const a = 1;\n');
  ask(r, ctx.config.push);
  await pushTick(ctx, NOW);
  const rec = readJson(recordFile(r.root, '3'));
  assert.deepEqual(rec.lastPush.ci, { state: 'none', reason });
  assert.deepEqual(describeRecord(rec), { code: 0, line: `pushed ${rec.sha.slice(0, 7)} to origin/main · CI none (${reason})` });
  r.commit('src/b.mjs', 'export const b = 1;\n');
  ask(r, ctx.config.push);
  await pushTick(ctx, NOW);
  assert.deepEqual(notes, [{ key: 'ciUnavailable', vars: { phase: '3', reason } }]);
  // on GitHub: the watch names the repository for gh -R
  onGithub(ctx);
  r.commit('src/c.mjs', 'export const c = 1;\n');
  ask(r, { ...ctx.config.push });
  await pushTick(ctx, NOW);
  assert.equal(readJson(recordFile(r.root, '3')).lastPush.repo, 'acme/app');
});

test('CI is watched in the repository the push goes to (the push URL), not the one fetched from', async () => {
  const r = pushRepo();
  const { ctx } = supervisorCtx(r, { ci: 'github' });
  const inner = ctx.deps.git;
  // fetch from upstream, push to a fork (remote.origin.pushurl or pushInsteadOf)
  ctx.deps.git = (args, opts) => (args[0] === 'remote' && args[1] === 'get-url'
    ? (args.includes('--push') ? 'git@github.com:acme/app.git\n' : 'https://github.com/upstream/app.git\n')
    : inner(args, opts));
  r.commit('src/a.mjs', 'export const a = 1;\n');
  ask(r, ctx.config.push);
  await pushTick(ctx, NOW);
  assert.equal(readJson(recordFile(r.root, '3')).lastPush.repo, 'acme/app');
});

test('gh missing or not logged in: that push counts as having no CI at once, and the owner is told once', async () => {
  const why = 'gh run list failed: the GitHub CLI (gh) is not installed or not on PATH';
  const root = project();
  pendingRecord(root, '3');
  pendingRecord(root, '4', 'd'.repeat(40));
  const { gh } = ghScript(() => Object.assign(new Error(why), { unavailable: true }));
  const { ctx, notes } = ciCtx(root, gh);
  await pushTick(ctx, later(1));
  for (const p of ['3', '4']) {
    const rec = readJson(recordFile(root, p));
    assert.deepEqual([rec.lastPush.ci.state, rec.lastPush.ci.reason], ['none', `CI not watched: ${why}`]);
    assert.equal(describeRecord(rec).code, 0, 'a waiting push-request returns at once');
  }
  assert.deepEqual(notes, [{ key: 'ciUnavailable', vars: { phase: '3', reason: `CI not watched: ${why}` } }]);
});

test('every run cancelled is CI cancelled, not green: nothing notified, a waiting push-request ends with exit 1', async () => {
  const root = project();
  pendingRecord(root);
  const { ctx, notes } = ciCtx(root, ghScript(() => [runRow(1, 'CI', 'completed', 'cancelled')]).gh);
  await pushTick(ctx, later(1));
  const rec = readJson(recordFile(root, '3'));
  assert.equal(rec.lastPush.ci.state, 'cancelled');
  assert.equal(describeRecord(rec).code, 1);
  assert.deepEqual(notes, []);
});

test('a request whose tick ran out of time waits before its scan, goes on first in the next tick, and the heartbeat is kept between steps', async () => {
  const r = pushRepo();
  const { ctx, notes } = supervisorCtx(r);
  let t = NOW.getTime();
  ctx.deps.now = () => new Date(t);
  const beats = [];
  ctx.deps.heartbeat = () => beats.push(t);
  const inner = ctx.deps.git;
  // every fetch takes 150 s: more than the tick's budget
  ctx.deps.git = (args, opts) => {
    if (sub(args) === 'fetch') t += 150 * 1000;
    return inner(args, opts);
  };
  const sha = r.commit('src/a.mjs', 'export const a = 1;\n');
  ask(r, ctx.config.push);
  await pushTick(ctx, NOW);
  assert.notEqual(r.remoteHead(), sha, 'nothing started after the budget');
  assert.equal(readJson(recordFile(r.root, '3')).deferred.requestId, readJson(requestFile(r.root, '3')).id);
  const before = beats.length;
  await pushTick(ctx, later(5));
  assert.equal(r.remoteHead(), sha, 'the deferred request finishes in the next tick, budget or not');
  assert.ok(beats.length - before >= 3, `a heartbeat before the fetch, the scan and the push: ${beats.length - before}`);
  assert.deepEqual(notes, []);
});

test('push work stops as soon as the heartbeat reports a lost lease: no fetch, no push, no record', async () => {
  const r = pushRepo();
  const { ctx, calls } = supervisorCtx(r);
  ctx.deps.heartbeat = () => false;
  r.commit('src/a.mjs', 'export const a = 1;\n');
  ask(r, ctx.config.push);
  await pushTick(ctx, NOW);
  assert.ok(!calls.some((a) => ['fetch', 'push'].includes(sub(a))), calls.map(sub).join(' '));
  assert.ok(!fs.existsSync(recordFile(r.root, '3')));
});

test('without a fresh heartbeat each git call\'s time limit ends inside the heartbeat window', async () => {
  const r = pushRepo();
  const { ctx } = supervisorCtx(r);
  let t = NOW.getTime();
  ctx.deps.now = () => new Date(t);
  const limits = {};
  const inner = ctx.deps.git;
  ctx.deps.git = (args, opts = {}) => {
    limits[sub(args)] = opts.timeout;
    if (sub(args) === 'fetch') t += 6 * 60 * 1000; // a fetch that took 6 minutes
    return inner(args, opts);
  };
  r.commit('src/a.mjs', 'export const a = 1;\n');
  const { request } = ask(r, ctx.config.push);
  // already deferred once: no budget check stops it
  writeJsonAtomic(recordFile(r.root, '3'), { deferred: { requestId: request.id, at: NOW.toISOString() } });
  await pushTick(ctx, NOW);
  // 10 min window - 6 min spent - 30 s margin
  assert.equal(limits.push, 210000);
  assert.equal(limits.fetch, 120000);
});

test('CI on a host other than github.com is read only once gh is logged in to that host; otherwise no request goes there', async () => {
  // not logged in: one auth check per host, then no CI for either push, told once, nothing sent to the host
  const root = project();
  pendingRecord(root, '3', SHA, 'git.example.test/acme/app');
  pendingRecord(root, '4', 'd'.repeat(40), 'git.example.test/acme/other');
  const out = ghScript((args) => (args[0] === 'auth' ? new Error('gh auth status failed: You are not logged into any GitHub hosts') : [runRow(1, 'CI', 'completed', 'success')]));
  const { ctx, notes } = ciCtx(root, out.gh);
  await pushTick(ctx, later(1));
  assert.deepEqual(out.calls, [['auth', 'status', '--hostname', 'git.example.test']]);
  for (const p of ['3', '4']) assert.equal(readJson(recordFile(root, p)).lastPush.ci.state, 'none', p);
  assert.deepEqual(notes, [{ key: 'ciUnavailable', vars: { phase: '3', reason: 'CI not watched: gh is not logged in to git.example.test, so turbo sends it no request' } }]);
  // logged in (GitHub Enterprise): checked once, then watched with -R host/owner/repo
  const root2 = project();
  pendingRecord(root2, '3', SHA, 'ghe.example.test/acme/app');
  const ok = ghScript((args) => (args[0] === 'auth' ? 'Logged in to ghe.example.test' : [runRow(1, 'CI', 'in_progress')]));
  const c2 = ciCtx(root2, ok.gh);
  await pushTick(c2.ctx, later(1));
  await pushTick(c2.ctx, later(2));
  assert.deepEqual(ok.calls.map((a) => a.slice(0, 2).join(' ')), ['auth status', 'run list', 'run list']);
  assert.ok(ok.calls[1].includes('ghe.example.test/acme/app'));
});

// a prose line the credential rule still reads as an assignment: a false alarm the owner reviewed (joined at run time)
const PROSE = ['Tok', 'en: rotate-monthly'].join('');
const CRED = 'credential assignment';

test('scanRange skips a line whose fingerprint is allowed, keeps any other hit in the same file, and names the commit, file and line of each fingerprint it reports', () => {
  const r = pushRepo();
  const base = r.sh('rev-parse', 'HEAD');
  const c1 = r.commit('docs/a.md', `intro\n${PROSE}\n`);
  r.commit('logs/run.log', 'started\n');
  const sha = r.commit('src/conf.mjs', `export const t = '${GH}';\n`);
  const fps = new Map();
  assert.deepEqual(scanRange(r.git, base, sha, { fingerprints: fps }), [
    { file: 'docs/a.md', kind: CRED }, { file: 'logs/run.log', kind: 'forbidden name *.log' }, { file: 'src/conf.mjs', kind: 'github token' },
  ]);
  const mine = scanFingerprint('docs/a.md', CRED, PROSE);
  const conf = scanFingerprint('src/conf.mjs', 'github token', `export const t = '${GH}';`);
  assert.match(mine, /^[0-9a-f]{16}$/);
  // #43: a forbidden name has one per version of the file (its blob), no line
  const log = scanFingerprint('logs/run.log', 'forbidden name *.log', r.sh('rev-parse', `${sha}:logs/run.log`));
  assert.deepEqual([...fps.keys()].sort(), [mine, conf, log].sort());
  assert.equal(fps.get(log).line, undefined);
  assert.deepEqual(fps.get(mine), { commit: c1, file: 'docs/a.md', line: 2, kind: CRED });
  assert.deepEqual(fps.get(conf), { commit: sha, file: 'src/conf.mjs', line: 1, kind: 'github token' });
  assert.ok(!JSON.stringify([...fps]).includes(GH), 'never the value');
  const allowed = new Set([mine]);
  assert.deepEqual(scanRange(r.git, base, sha, { allowed }), [{ file: 'logs/run.log', kind: 'forbidden name *.log' }, { file: 'src/conf.mjs', kind: 'github token' }]);
  // a new hit in the same file is not covered by the allowed line
  const next = ['Tok', 'en: another-value'].join('');
  const sha2 = r.commit('docs/a.md', `intro\n${PROSE}\n${next}\n`);
  assert.deepEqual(scanRange(r.git, sha, sha2, { allowed }), [{ file: 'docs/a.md', kind: CRED }]);
  // a commit message line: the same fingerprint whatever its commit, so a rewritten commit keeps the clearance
  fs.writeFileSync(path.join(r.root, 'src', 'b.mjs'), 'export const b = 1;\n');
  r.sh('add', '-A');
  r.sh('commit', '-q', '-m', `docs\n\n${PROSE}`);
  const sha3 = r.sh('rev-parse', 'HEAD');
  const msgFps = new Map();
  assert.deepEqual(scanRange(r.git, sha2, sha3, { fingerprints: msgFps }), [{ file: `(commit message ${sha3.slice(0, 7)})`, kind: CRED }]);
  assert.deepEqual([...msgFps.values()], [{ commit: sha3, file: `(commit message ${sha3.slice(0, 7)})`, line: 3, kind: CRED }]);
  assert.deepEqual(scanRange(r.git, sha2, sha3, { allowed: new Set([scanFingerprint('(commit message)', CRED, PROSE)]) }), []);
});

test('the owner clears a reviewed false alarm: the refused record names the refusal and its lines, the allow file lies outside the checkout, and once it has them the same request is scanned again and pushed', async () => {
  const r = pushRepo();
  const { ctx, calls, notes, logs } = supervisorCtx(r);
  const before = r.remoteHead();
  const sha = r.commit('docs/a.md', `${PROSE}\n`);
  ask(r, ctx.config.push);
  await pushTick(ctx, NOW);
  assert.equal(r.remoteHead(), before);
  const rec = readJson(recordFile(r.root, '3'));
  assert.equal(rec.outcome, 'refused');
  const fp = scanFingerprint('docs/a.md', CRED, PROSE);
  assert.deepEqual(rec.allowable, [fp]);
  assert.deepEqual(rec.lines, [{ fp, commit: sha, file: 'docs/a.md', line: 1, kind: CRED }]);
  assert.match(rec.refusal, /^[0-9a-f]{8}$/);
  assert.equal(notes.length, 1);
  assert.equal(notes[0].vars.refusal, rec.refusal, 'the notification names the refusal');
  const rel = path.relative(r.root, allowFile(r.root));
  assert.ok(rel.startsWith('..') || path.isAbsolute(rel), 'the allow file lies outside the checkout');
  const scans = () => calls.filter((a) => sub(a) === 'log' && a.includes('-p')).length;
  // nothing changed: the refused request is not scanned again
  await pushTick(ctx, later(1));
  assert.equal(scans(), 1);
  // an allow file that does not cover it: scanned again, still refused, nobody notified
  fs.mkdirSync(path.dirname(allowFile(r.root)), { recursive: true });
  fs.writeFileSync(allowFile(r.root), `# reviewed\n${'0'.repeat(16)}\n`);
  await pushTick(ctx, later(2));
  assert.equal(scans(), 2);
  assert.equal(readJson(recordFile(r.root, '3')).outcome, 'refused');
  assert.equal(notes.length, 1);
  fs.appendFileSync(allowFile(r.root), `${fp}\n`);
  await pushTick(ctx, later(3));
  assert.equal(r.remoteHead(), sha);
  assert.equal(readJson(recordFile(r.root, '3')).outcome, 'pushed');
  assert.deepEqual(notes.slice(1), [{ key: 'pushAllowed', vars: { phase: '3', count: 1 } }]);
  assert.ok(logs.some((l) => /^push p3: the allow file changed: 1 finding of the last refusal allowed/.test(l)), logs.join('\n'));
});

test('a refusal with the same files and kinds but other lines is a new refusal: notified again with a new id', async () => {
  const r = pushRepo();
  const { ctx, notes } = supervisorCtx(r);
  r.commit('docs/a.md', `${PROSE}\n`);
  ask(r, ctx.config.push);
  await pushTick(ctx, NOW);
  const first = readJson(recordFile(r.root, '3'));
  // a clean wave: the same lines, so the same refusal id (the notified id stays valid), not notified again
  r.commit('src/ok.mjs', 'export const ok = 1;\n');
  ask(r, ctx.config.push);
  await pushTick(ctx, later(1));
  assert.equal(readJson(recordFile(r.root, '3')).refusal, first.refusal);
  assert.equal(notes.length, 1);
  // the next wave adds a real secret-shaped line to the same file: the same (file, kind), another fingerprint
  r.commit('docs/a.md', `${PROSE}\n${['pass', 'word=', 'hunter2'.repeat(2)].join('')}\n`);
  ask(r, ctx.config.push);
  await pushTick(ctx, later(2));
  const second = readJson(recordFile(r.root, '3'));
  assert.deepEqual(second.findings, first.findings);
  assert.notEqual(second.refusal, first.refusal);
  assert.equal(second.allowable.length, 2);
  assert.deepEqual(notes.map((n) => [n.key, n.vars.refusal]), [['pushRefused', first.refusal], ['pushRefused', second.refusal]]);
});

// #43: a project that tracks evidence logs on purpose had a push refused for their names, and push-allow could allow
// only lines. A forbidden-name hit is bound like a line: the path, the rule and the content (each version's blob).
const LOG = 'forbidden name *.log';
const blobOf = (r, rev, file) => r.sh('rev-parse', `${rev}:${file}`);

test('#43: scanRange gives a forbidden-name hit a fingerprint per version it pushes; an allowed version is no finding, a changed one is refused again', () => {
  const r = pushRepo();
  const base = r.sh('rev-parse', 'HEAD');
  const c1 = r.commit('evidence/m1.sql.log', 'applied 1\n');
  const fps = new Map();
  assert.deepEqual(scanRange(r.git, base, c1, { fingerprints: fps }), [{ file: 'evidence/m1.sql.log', kind: LOG }]);
  const fp1 = scanFingerprint('evidence/m1.sql.log', LOG, blobOf(r, c1, 'evidence/m1.sql.log'));
  assert.deepEqual([...fps], [[fp1, { commit: c1, file: 'evidence/m1.sql.log', kind: LOG }]], 'the commit that adds that version; no line');
  assert.deepEqual(scanRange(r.git, base, c1, { allowed: new Set([fp1]) }), []);
  // the same path with other content is another version: the allow of the first covers nothing of it
  const c2 = r.commit('evidence/m1.sql.log', 'applied 1\napplied 2\n');
  const fps2 = new Map();
  assert.deepEqual(scanRange(r.git, c1, c2, { allowed: new Set([fp1]), fingerprints: fps2 }), [{ file: 'evidence/m1.sql.log', kind: LOG }]);
  assert.deepEqual([...fps2.keys()], [scanFingerprint('evidence/m1.sql.log', LOG, blobOf(r, c2, 'evidence/m1.sql.log'))]);
  // a range that pushes both versions is refused while either is not allowed
  assert.deepEqual(scanRange(r.git, base, c2, { allowed: new Set([fp1]) }), [{ file: 'evidence/m1.sql.log', kind: LOG }]);
  assert.deepEqual(scanRange(r.git, base, c2, { allowed: new Set([fp1, ...fps2.keys()]) }), []);
});

test('#43: the owner allows the forbidden names of one refusal: the same request is pushed at the next check; that allow covers no other range', async () => {
  const r = pushRepo();
  const { ctx, notes } = supervisorCtx(r);
  const before = r.remoteHead();
  r.commit('evidence/m1.sql.log', 'applied 1\n');
  const sha = r.commit('evidence/m2.sql.log', 'applied 2\n');
  ask(r, ctx.config.push);
  await pushTick(ctx, NOW);
  const rec = readJson(recordFile(r.root, '3'));
  assert.equal(rec.outcome, 'refused');
  assert.equal(r.remoteHead(), before);
  const fps = ['evidence/m1.sql.log', 'evidence/m2.sql.log'].map((f) => scanFingerprint(f, LOG, blobOf(r, sha, f)));
  assert.deepEqual(rec.allowable, [...fps].sort());
  assert.deepEqual(rec.lines.map((l) => [l.file, l.kind, l.line]).sort(), [['evidence/m1.sql.log', LOG, undefined], ['evidence/m2.sql.log', LOG, undefined]]);
  assert.match(rec.refusal, /^[0-9a-f]{8}$/);
  // a refusal of names alone has an id of its own, not the id of an empty list
  assert.notEqual(rec.refusal, '00000000');
  assert.equal(allowRefusal(r.root, '3', rec, { now: NOW }).length, 2);
  await pushTick(ctx, later(1));
  assert.equal(r.remoteHead(), sha);
  assert.equal(readJson(recordFile(r.root, '3')).outcome, 'pushed');
  assert.deepEqual(notes.map((n) => n.key), ['pushRefused', 'pushAllowed']);
  // the next range: a new log and the first one changed; neither is covered by what was allowed
  r.commit('evidence/m3.sql.log', 'applied 3\n');
  const sha2 = r.commit('evidence/m1.sql.log', 'applied 1 again\n');
  ask(r, ctx.config.push);
  await pushTick(ctx, later(2));
  const second = readJson(recordFile(r.root, '3'));
  assert.deepEqual([second.outcome, second.findings.map((f) => f.file)], ['refused', ['evidence/m1.sql.log', 'evidence/m3.sql.log']]);
  assert.notEqual(second.refusal, rec.refusal);
  assert.equal(r.remoteHead(), sha);
  // allowing the first refusal again adds nothing for the second one
  assert.equal(allowRefusal(r.root, '3', rec, { now: NOW }).length, 0);
  await pushTick(ctx, later(3));
  assert.equal(readJson(recordFile(r.root, '3')).outcome, 'refused');
  assert.notEqual(r.remoteHead(), sha2);
});

// #43, B: push.allow_names, the project's standing allow for evidence it keeps under a forbidden name. The owner puts it
// on the remote branch (here: a commit pushed by hand); turbo reads it from there.
const TURBO_CONFIG = '.planning/turbo/config.json';
const config = (allowNames) => `${JSON.stringify({ push: { mode: 'after-phase', allow_names: allowNames } }, null, 2)}\n`;
function ownerConfig(r, allowNames) {
  r.commit(TURBO_CONFIG, typeof allowNames === 'string' ? allowNames : config(allowNames));
  r.sh('push', '-q', 'origin', 'main');
}
const files = (rec) => (rec.findings || []).map((f) => `${f.file} (${f.kind})`);

test('#43: push.allow_names on the remote branch lets the evidence names it matches go; such a file is still refused for a secret line', async () => {
  const r = pushRepo();
  ownerConfig(r, ['**/*.sql.log']);
  const { ctx } = supervisorCtx(r);
  const clean = r.commit('evidence/m1.sql.log', 'applied 1\n');
  ask(r, ctx.config.push);
  await pushTick(ctx, NOW);
  assert.equal(readJson(recordFile(r.root, '3')).outcome, 'pushed');
  assert.equal(r.remoteHead(), clean);
  // a log the mask names, with a secret-shaped line in it: refused for the line, not for the name
  r.commit('evidence/m2.sql.log', `connect with ${GH}\n`);
  ask(r, ctx.config.push);
  await pushTick(ctx, later(1));
  const rec = readJson(recordFile(r.root, '3'));
  assert.deepEqual([rec.outcome, files(rec)], ['refused', ['evidence/m2.sql.log (github token)']]);
  assert.equal(r.remoteHead(), clean);
  // a log the mask does not name is still refused by its name
  const other = pushRepo();
  ownerConfig(other, ['**/*.sql.log']);
  const o = supervisorCtx(other);
  other.commit('logs/run.log', 'started\n');
  ask(other, o.ctx.config.push);
  await pushTick(o.ctx, NOW);
  assert.deepEqual(files(readJson(recordFile(other.root, '3'))), ['logs/run.log (forbidden name *.log)']);
});

test('#43: a lane\'s own config commit grants nothing: the masks come from the remote branch before the range, and one that is no list of masks gives none', async () => {
  const r = pushRepo();
  const { ctx, logs } = supervisorCtx(r);
  // the range itself adds the key, then a log it would match
  r.commit(TURBO_CONFIG, config(['**/*.sql.log']));
  r.commit('evidence/m1.sql.log', 'applied 1\n');
  ask(r, ctx.config.push);
  await pushTick(ctx, NOW);
  const rec = readJson(recordFile(r.root, '3'));
  assert.equal(rec.outcome, 'refused');
  assert.ok(files(rec).includes('evidence/m1.sql.log (forbidden name *.log)'), files(rec).join(', '));
  // the checkout's own config has no say either
  assert.equal(fs.readFileSync(path.join(r.root, TURBO_CONFIG), 'utf8'), config(['**/*.sql.log']));
  // a value on the remote that is not a list of masks: no masks, said in the log
  const bad = pushRepo();
  ownerConfig(bad, JSON.stringify({ push: { allow_names: '**/*.sql.log' } }));
  const b = supervisorCtx(bad);
  bad.commit('evidence/m1.sql.log', 'applied 1\n');
  ask(bad, b.ctx.config.push);
  await pushTick(b.ctx, NOW);
  assert.deepEqual(files(readJson(recordFile(bad.root, '3'))), ['evidence/m1.sql.log (forbidden name *.log)']);
  assert.ok(b.logs.some((l) => /^push p3: push\.allow_names on the remote branch is not used: invalid turbo config push\.allow_names: /.test(l)), b.logs.join('\n'));
  assert.ok(!logs.some((l) => /allow_names/.test(l)), 'no key on the remote: nothing to say');
});

test('#43: a mask never relaxes a name that is a secret by itself, and the refusal says so', async () => {
  const r = pushRepo();
  ownerConfig(r, ['**/*.log', '**/.env*', '**/*.pem']);
  const { ctx, notes } = supervisorCtx(r);
  r.commit('.env.log', 'X=1\n');
  r.commit('certs/site.pem', 'cert\n');
  r.commit('logs/run.log', 'started\n');
  ask(r, ctx.config.push);
  await pushTick(ctx, NOW);
  const rec = readJson(recordFile(r.root, '3'));
  assert.equal(rec.outcome, 'refused');
  const never = (mask) => `push.allow_names ${mask} never allows a name that is a secret by itself`;
  assert.deepEqual(rec.findings, [
    { file: '.env.log', kind: 'forbidden name .env*', note: never('**/*.log') },
    { file: 'certs/site.pem', kind: 'forbidden name *.pem', note: never('**/*.pem') },
  ]);
  assert.match(notes[0].vars.findings, /\.env\.log \(forbidden name \.env\*; push\.allow_names \*\*\/\*\.log never allows a name that is a secret by itself\)/);
  // the owner may still allow them after a review, by the refusal's id
  assert.deepEqual(rec.lines.map((l) => l.file).sort(), ['.env.log', 'certs/site.pem']);
});

// #43: the masks come from the remote branch, so without this a lane could get one there in two steps: a clean push that
// adds the key, then the logs in the next one. A range that adds a mask is refused until the owner allows it.
test('#43: a range that adds a mask to push.allow_names is refused until the owner allows it, so a clean push cannot hand the next one a mask', async () => {
  const r = pushRepo();
  const { ctx } = supervisorCtx(r);
  const before = r.remoteHead();
  const sha = r.commit(TURBO_CONFIG, config(['**/*.sql.log']));
  ask(r, ctx.config.push);
  await pushTick(ctx, NOW);
  const rec = readJson(recordFile(r.root, '3'));
  assert.deepEqual([rec.outcome, rec.findings], ['refused', [{ file: TURBO_CONFIG, kind: 'push.allow_names widened', note: 'adds **/*.sql.log' }]]);
  assert.equal(r.remoteHead(), before);
  // bound to the masks it adds and to the remote branch it adds them to
  const fp = scanFingerprint(TURBO_CONFIG, 'push.allow_names widened', `${before}\n**/*.sql.log`);
  assert.deepEqual(rec.lines, [{ fp, commit: sha, file: TURBO_CONFIG, kind: 'push.allow_names widened' }]);
  // the owner checked the new mask and allows it: pushed, and from then on it counts
  allowRefusal(r.root, '3', rec, { now: NOW });
  await pushTick(ctx, later(1));
  assert.equal(r.remoteHead(), sha);
  const log = r.commit('evidence/m1.sql.log', 'applied 1\n');
  ask(r, ctx.config.push);
  await pushTick(ctx, later(2));
  assert.equal(r.remoteHead(), log);
  // a range that drops or keeps masks gains nothing: no finding
  r.commit(TURBO_CONFIG, config([]));
  const dropped = r.commit('src/a.mjs', 'export const a = 1;\n');
  ask(r, ctx.config.push);
  await pushTick(ctx, later(3));
  assert.equal(r.remoteHead(), dropped);
  // the same mask added again after the owner dropped it is a new finding: the earlier allow covered that one push
  r.commit(TURBO_CONFIG, config(['**/*.sql.log']));
  ask(r, ctx.config.push);
  await pushTick(ctx, later(4));
  assert.deepEqual(readJson(recordFile(r.root, '3')).findings, [{ file: TURBO_CONFIG, kind: 'push.allow_names widened', note: 'adds **/*.sql.log' }]);
  assert.equal(r.remoteHead(), dropped);
});

// F2 of the read of #43: the check read only the files the range's commits change, so a merge that took the config of
// an older remote commit, whose other parent is the remote tip, brought back a mask the owner had dropped unseen.
test('#43: a merge that takes back a mask the owner dropped, from a parent the remote holds, is refused as widened', async () => {
  const r = pushRepo();
  ownerConfig(r, ['**/*.sql.log']);
  const older = r.sh('rev-parse', 'HEAD');
  ownerConfig(r, []);
  // ordinary work on the older commit, merged with the remote tip keeping its own side: no commit of the range shows
  // the config, and the tree it pushes has the mask again
  r.sh('checkout', '-q', '-b', 'side', older);
  r.commit('src/a.mjs', 'export const a = 1;\n');
  r.sh('merge', '-q', '-s', 'ours', '--no-edit', 'main');
  r.sh('checkout', '-q', 'main');
  r.sh('merge', '-q', '--ff-only', 'side');
  const { ctx } = supervisorCtx(r);
  const before = r.remoteHead();
  ask(r, ctx.config.push);
  await pushTick(ctx, NOW);
  const rec = readJson(recordFile(r.root, '3'));
  assert.deepEqual([rec.outcome, rec.findings], ['refused', [{ file: TURBO_CONFIG, kind: 'push.allow_names widened', note: 'adds **/*.sql.log' }]]);
  assert.equal(r.remoteHead(), before);
});

// #43, C: a refused push held the phase's slot with nothing but a log line and a notification; the owner now gets one
// card per refusal, which status and the brief list like any other, and whose allow option performs the allow.
const NO_COMMIT = () => ({ committed: true });
const openCards = (r) => readQuestions(r.root, '3').filter((q) => q.state === 'open');
async function refusedWithCard(lang = 'en') {
  const r = pushRepo();
  const s = supervisorCtx(r);
  s.ctx.config.lang = lang;
  r.commit('evidence/m1.sql.log', 'applied 1\n');
  r.commit('evidence/m2.sql.log', 'applied 2\n');
  r.commit('docs/a.md', `${PROSE}\n`);
  // a credential assignment: a guess, so the card may allow it (a token in its exact form is hard: see below)
  s.sha = r.commit('src/conf.mjs', `${PW_LINE}\n`);
  ask(r, s.ctx.config.push);
  await pushTick(s.ctx, NOW);
  return { r, ...s, rec: readJson(recordFile(r.root, '3')) };
}

test('#43: a refused push raises one card for the owner: the hits in its details, never a value; status and the brief list it; never answered automatically', async () => {
  const { r, ctx, rec } = await refusedWithCard();
  assert.equal(rec.outcome, 'refused');
  const cards = openCards(r);
  assert.equal(cards.length, 1);
  const q = cards[0];
  assert.equal(rec.card, q.id);
  assert.deepEqual([q.phase, q.kind, q.held, q.autoOk, q.allowOther, q.push], ['3', 'decision', true, false, false, { refusal: rec.refusal }]);
  // the read of #43, F1: the hand push first and recommended (the pane's primary button), then the allow
  assert.deepEqual(q.options.map((o) => [o.recommended, o.allow === true]), [[true, false], [false, true]]);
  // what the pane and Telegram show (the question, the context, the options; never the details) names the first paths
  // and kinds, and where the whole list is; never "the details below"
  for (const want of ['`evidence/m1.sql.log`', '`evidence/m2.sql.log`', '(`forbidden name *.log`)', '`docs/a.md:1`', '`src/conf.mjs:1`', '(`credential assignment`)', '`turbo-run push-allow 3`']) {
    assert.ok(q.context.includes(want), `${want} in ${q.context}`);
  }
  assert.doesNotMatch(q.context, /details/);
  assert.ok([...q.context].length <= 400, q.context);
  // F5: the refusal holds logs, so the allow option names the standing way out
  assert.match(q.options.find((o) => o.allow).description, /`push\.allow_names`/);
  const details = q.details.join('\n');
  for (const want of [rec.refusal, 'evidence/m1.sql.log', 'evidence/m2.sql.log', 'forbidden name *.log', 'docs/a.md:1', 'credential assignment', 'src/conf.mjs:1', `turbo-run push-allow 3 ${rec.refusal}`, 'git push origin main']) {
    assert.ok(details.includes(want), `${want} in ${details}`);
  }
  assert.ok(!JSON.stringify(readQuestions(r.root, '3')).includes('k9k9k9k9k9'), 'never the value');
  assert.ok(!JSON.stringify(readQuestions(r.root, '3')).includes('rotate-monthly'), 'never the text of a line');
  // status (the count) and the brief (the list) read the open cards
  assert.deepEqual(openQuestions(r.root).map((x) => [x.id, x.phase]), [[q.id, '3']]);
  // turbo's auto-answer never takes it, however long it waits
  assert.ok(autoChoice(q, [], 'en').skip, JSON.stringify(autoChoice(q, [], 'en')));
  // the same refusal at the next wave keeps its card
  r.commit('src/ok.mjs', 'export const ok = 1;\n');
  ask(r, ctx.config.push);
  await pushTick(ctx, later(1));
  assert.deepEqual([readJson(recordFile(r.root, '3')).card, openCards(r).map((x) => x.id)], [q.id, [q.id]]);
  // in Russian too, in the owner's words, with the same technical details
  const ru = await refusedWithCard('ru');
  const card = openCards(ru.r)[0];
  assert.match(card.question, /[А-Яа-яЁё]/);
  assert.ok(card.details.join('\n').includes(`turbo-run push-allow 3 ${ru.rec.refusal}`));
  for (const want of ['`evidence/m1.sql.log`', '`src/conf.mjs:1`', '`docs/a.md:1`', 'покажет их все']) assert.ok(card.context.includes(want), `${want} in ${card.context}`);
  assert.ok([...card.context].length <= 400, card.context);
  assert.deepEqual(card.options.map((o) => [o.label, o.recommended]), [['Отправлю сам', true], ['Разрешить и отправить', false]]);
});

// F1 of the read of #43, where the owner answers: the pane (which cuts a card's context at 400 characters) and
// Telegram (which gives the options their room first) draw the context whole, its first paths in it.
test('#43: the pane and Telegram show the card\'s context whole, with its first paths, in English and in Russian', async () => {
  // a bot token's shape, built at run time; the chat id is made up
  const env = { TURBO_TELEGRAM_TOKEN: `${'123456789'}:${'B'.repeat(35)}`, TURBO_TELEGRAM_CHAT: '4242' };
  for (const lang of ['en', 'ru']) {
    const { r } = await refusedWithCard(lang);
    const [q] = openCards(r);
    assert.ok(q.context.includes('`evidence/m1.sql.log`'), q.context);
    const pane = spanText(render({ v: 1, at: NOW.toISOString(), supervisor: { running: true, pid: 1, finished: false, halted: false, failingSince: null, updatedAt: NOW.toISOString() }, range: { from: '3', to: '3' }, lanes: [], questions: [q] }));
    assert.ok(pane.includes(q.context), `${lang} pane: ${pane}`);
    const sent = [];
    let n = 0;
    const telegram = async (method, body) => {
      if (method === 'sendMessage') sent.push(body.text);
      return method === 'sendMessage' ? { message_id: 101 + sent.length } : method === 'getUpdates' ? [] : {};
    };
    const config = { ...structuredClone(DEFAULTS), lang, notify: { desktop: false, telegram: true }, answer: { telegram: true } };
    await telegramTick({ root: r.root, config, deps: { env, telegram, nonce: () => String(++n).padStart(8, '0'), log: () => {}, notify: async () => {}, now: () => NOW } }, NOW, { open: [q] });
    assert.equal(sent.length, 1, lang);
    assert.ok(sent[0].includes(q.context), `${lang} telegram: ${sent[0]}`);
  }
});

// the option of a push card that allows, by its place on the card (1-based), and the hand push's
const allowOpt = (q) => q.options.findIndex((o) => o.allow === true) + 1;
const handOpt = (q) => q.options.findIndex((o) => o.allow !== true) + 1;

test('#43: answering the card with its allow option allows exactly that refusal, and the push goes through at the next check; the card never reaches a lane', async () => {
  const { r, ctx, rec, sha } = await refusedWithCard();
  const id = rec.card;
  const res = answerQuestion({ root: r.root, phase: '3', id, option: allowOpt(openCards(r)[0]), by: 'telegram', now: later(1), commit: NO_COMMIT });
  assert.equal(res.status, 'recorded');
  assert.deepEqual([...readAllowed(r.root).allowed].sort(), [...rec.allowable].sort());
  // acted on at the answer: closed, so no lane is ever handed it as its own answer
  assert.equal(readQuestions(r.root, '3').find((q) => q.id === id).state, 'delivered');
  assert.deepEqual(deliveries(r.root, '3'), []);
  await pushTick(ctx, later(2));
  assert.deepEqual([readJson(recordFile(r.root, '3')).outcome, r.remoteHead()], ['pushed', sha]);
  assert.deepEqual(openCards(r), []);
});

// H4-11 of the hunt of 2026-12-24: the phases merged after a refused one push the same commits, so each got a card and a
// notice of its own for one finding; answered differently, or one of them only, the others stood on
const cardsOf = (r) => ['3', '4', '5'].flatMap((p) => readQuestions(r.root, p).filter((q) => q.state === 'open').map((q) => `${p}/${q.id}`));
async function sameFinding() {
  const s = await refusedWithCard();
  const { r, ctx } = s;
  for (const phase of ['4', '5']) {
    r.commit(`src/p${phase}.mjs`, `export const p = ${phase};\n`);
    requestPush({ root: r.root, phase, settings: ctx.config.push, git: r.git });
    await pushTick(ctx, later(Number(phase)));
  }
  return { ...s, rec4: () => readJson(recordFile(r.root, '4')), rec5: () => readJson(recordFile(r.root, '5')) };
}
test('v0.13.2: one finding held in the pushes of three phases is one card and one notice; its allow pushes them all', async () => {
  const { r, ctx, rec, notes, rec4, rec5 } = await sameFinding();
  assert.deepEqual([rec4().refusal, rec4().sameAs, rec4().card, rec5().sameAs], [rec.refusal, '3', undefined, '3']);
  assert.deepEqual([cardsOf(r), notes.map((n) => [n.key, n.vars.phase])], [[`3/${rec.card}`], [['pushRefused', '3']]]);
  // each stands until it is pushed, and is named by status and the brief
  assert.deepEqual(standingRefusals(r.root).map((x) => [x.phase, x.same]), [['3', null], ['4', '3'], ['5', '3']]);
  // the checks in between ask nothing again
  await pushTick(ctx, later(9));
  assert.deepEqual([cardsOf(r).length, notes.length], [1, 1]);
  answerQuestion({ root: r.root, phase: '3', id: rec.card, option: allowOpt(openCards(r)[0]), by: 'telegram', now: later(10), commit: NO_COMMIT });
  await pushTick(ctx, later(11));
  assert.deepEqual([rec4().outcome, rec5().outcome, r.remoteHead()], ['pushed', 'pushed', r.sh('rev-parse', 'HEAD')]);
  assert.deepEqual([cardsOf(r), notes.map((n) => [n.key, n.vars.phase])], [[], [['pushRefused', '3'], ['pushAllowed', '3']]]);
});

test('v0.13.2: once the phase that holds the card is pushed by hand, the others are scanned again: pushed when the remote holds the lines, else asked on a card of their own', async () => {
  const { r, ctx, sha, notes, rec4, rec5 } = await sameFinding();
  // the user pushes phase 3's commit alone: what the scan found is on the remote now
  r.sh('push', '-q', 'origin', `${sha}:refs/heads/main`);
  await pushTick(ctx, later(20));
  await pushTick(ctx, later(21));
  assert.deepEqual([rec4().outcome, rec5().outcome, r.remoteHead(), cardsOf(r)], ['pushed', 'pushed', r.sh('rev-parse', 'HEAD'), []]);
  assert.deepEqual(notes.map((n) => n.key), ['pushRefused']);
  // a refusal whose holder went another way (its push failed, say) is asked by the next phase, and told
  const b = await sameFinding();
  const rec3 = readJson(recordFile(b.r.root, '3'));
  writeJsonAtomic(recordFile(b.r.root, '3'), { ...rec3, outcome: 'failed', reason: 'made up', card: undefined });
  await pushTick(b.ctx, later(20));
  assert.deepEqual([Boolean(b.rec4().card), b.rec4().sameAs, b.rec5().card, b.notes.filter((n) => n.key === 'pushRefused').map((n) => n.vars.phase)], [true, undefined, undefined, ['3', '4']]);
});

test('a push the owner asks for again (their resume) after «I will push it myself» and that finds the same is asked about again, not refused without a word (v0.13.2)', async () => {
  const { r, ctx, rec } = await refusedWithCard();
  answerQuestion({ root: r.root, phase: '3', id: rec.card, option: handOpt(openCards(r)[0]), by: 'telegram', now: later(1), commit: NO_COMMIT });
  await pushTick(ctx, later(2));
  // the next wave asks nothing: the owner has said that they see to it
  r.commit('src/ok.mjs', 'export const ok = 1;\n');
  ask(r, ctx.config.push);
  await pushTick(ctx, later(3));
  assert.deepEqual([readJson(recordFile(r.root, '3')).outcome, openCards(r).length], ['refused', 0]);
  const again = () => requestPush({ root: r.root, phase: '3', settings: ctx.config.push, git: r.git, now: later(4), again: true });
  again();
  await pushTick(ctx, later(5));
  const card = readJson(recordFile(r.root, '3')).card;
  assert.deepEqual([openCards(r).map((q) => q.id), card === rec.card], [[card], false]);
  // a card that still waits is not asked twice
  again();
  await pushTick(ctx, later(6));
  assert.deepEqual(openCards(r).map((q) => q.id), [card]);
});

test('the resume of a phase whose refused push is asked on another phase\'s card, answered since, asks again too: one card for both (v0.13.2)', async () => {
  const { r, ctx, rec, rec4, notes } = await sameFinding();
  const again = (n) => requestPush({ root: r.root, phase: '4', settings: ctx.config.push, git: r.git, now: later(n), again: true });
  // the card still waits: nothing is asked twice
  again(20);
  await pushTick(ctx, later(21));
  assert.deepEqual(cardsOf(r), [`3/${rec.card}`]);
  answerQuestion({ root: r.root, phase: '3', id: rec.card, option: handOpt(openCards(r)[0]), by: 'telegram', now: later(22), commit: NO_COMMIT });
  await pushTick(ctx, later(23));
  assert.deepEqual([rec4().outcome, cardsOf(r)], ['refused', []]);
  again(24);
  for (const n of [25, 26, 30]) await pushTick(ctx, later(n));
  const open = cardsOf(r);
  assert.deepEqual([open.length, open[0] === `3/${rec.card}`, notes.length], [1, false, 1]);
});

test('#43: the card\'s allow is never taken by turbo, a standing rule or the assistant, and an answer about another refusal allows nothing', async () => {
  const { r, ctx, rec } = await refusedWithCard();
  const id = rec.card;
  const k = allowOpt(openCards(r)[0]);
  assert.equal(k, 2);
  for (const by of ['auto', 'standing-rule', 'agent']) {
    assert.throws(() => answerQuestion({ root: r.root, phase: '3', id, option: k, by, commit: NO_COMMIT }), AnswerRefused, by);
  }
  assert.equal(readAllowed(r.root).allowed.size, 0);
  assert.equal(openCards(r)[0].id, id, 'still open');
  // the record now names another refusal (a later scan replaced it): the card's allow is refused, nothing recorded
  writeJsonAtomic(recordFile(r.root, '3'), { ...rec, refusal: 'feed0000' });
  assert.throws(() => answerQuestion({ root: r.root, phase: '3', id, option: k, by: 'session', commit: NO_COMMIT }), (e) => e instanceof AnswerRefused && /refused push/.test(e.message));
  assert.equal(readAllowed(r.root).allowed.size, 0);
  writeJsonAtomic(recordFile(r.root, '3'), rec);
  // a new refusal (the next wave adds a log) replaces the card: the old one is gone, a new one names the new refusal
  r.commit('evidence/m3.sql.log', 'applied 3\n');
  ask(r, ctx.config.push);
  await pushTick(ctx, later(1));
  const next = readJson(recordFile(r.root, '3'));
  assert.notEqual(next.refusal, rec.refusal);
  assert.deepEqual(openCards(r).map((q) => [q.id, q.push.refusal]), [[next.card, next.refusal]]);
  assert.notEqual(next.card, id);
  assert.throws(() => answerQuestion({ root: r.root, phase: '3', id, option: k, by: 'session', commit: NO_COMMIT }), AnswerRefused);
  assert.equal(readAllowed(r.root).allowed.size, 0);
  // the assistant may say the owner pushes by hand: recorded, nothing allowed
  assert.equal(answerQuestion({ root: r.root, phase: '3', id: next.card, option: handOpt(openCards(r)[0]), by: 'agent', commit: NO_COMMIT }).status, 'recorded');
  assert.equal(readAllowed(r.root).allowed.size, 0);
});

test('#43: a refusal with nothing to allow (a Git LFS pointer) asks the owner to push by hand, with no allow option', async () => {
  const r = pushRepo();
  const { ctx } = supervisorCtx(r);
  r.commit('art/big.psd', `version https://git-lfs.github.com/spec/v1\noid sha256:${'0'.repeat(64)}\nsize 12\n`);
  ask(r, ctx.config.push);
  await pushTick(ctx, NOW);
  const rec = readJson(recordFile(r.root, '3'));
  const [q] = openCards(r);
  assert.deepEqual([rec.allowable, q.id, q.kind, q.push, q.options.some((o) => o.allow)], [[], rec.card, 'human-action', { refusal: rec.refusal }, false]);
  assert.match(q.question, /push the branch by hand/);
  assert.ok(q.context.includes('`art/big.psd` (`lfs-content-not-scanned`)'), q.context);
  assert.deepEqual(q.details.slice(0, 3), [`refusal ${rec.refusal}: commit ${rec.sha.slice(0, 7)} to origin/main`, 'push by hand: git push origin main', 'by hand only: art/big.psd (lfs-content-not-scanned)']);
  // its answer allows nothing and closes it
  assert.equal(answerQuestion({ root: r.root, phase: '3', id: q.id, option: 1, by: 'session', commit: NO_COMMIT }).status, 'recorded');
  assert.deepEqual([readAllowed(r.root).allowed.size, openCards(r)], [0, []]);
});

// The owner's ruling on the read of #43: no one-click allow ever covers a file whose name marks it as a secret; F4: the
// allow option is there only when it clears the whole refusal.
test('#43: a refusal with a file whose name marks it as a secret gets no allow option; a forged one allows nothing; push-allow at a terminal still can', async () => {
  const r = pushRepo();
  const { ctx } = supervisorCtx(r);
  r.commit('evidence/m1.sql.log', 'applied 1\n');
  r.commit('.env', 'FEATURE_X=false\n');
  ask(r, ctx.config.push);
  await pushTick(ctx, NOW);
  const rec = readJson(recordFile(r.root, '3'));
  const [q] = openCards(r);
  assert.equal(rec.allowable.length, 2, 'both have fingerprints');
  assert.deepEqual([q.id, q.kind, q.options.some((o) => o.allow)], [rec.card, 'human-action', false]);
  for (const want of ['`.env` (`forbidden name .env*`)', '`evidence/m1.sql.log` (`forbidden name *.log`)', 'Nothing named or shaped like a secret is allowed from this card', '`turbo-run push-allow 3`']) {
    assert.ok(q.context.includes(want), `${want} in ${q.context}`);
  }
  assert.ok([...q.context].length <= 400, q.context);
  // a card that offers the allow anyway (a hand-edited questions file) allows nothing at its answer
  const forged = readQuestions(r.root, '3').map((x) => (x.id === q.id ? { ...x, kind: 'decision', options: [{ label: 'Allow', description: 'x', recommended: false, signal: 'Allow', defer: false, allow: true }, ...x.options] } : x));
  writeQuestions(r.root, '3', forged);
  assert.throws(() => answerQuestion({ root: r.root, phase: '3', id: q.id, option: 1, by: 'telegram', commit: NO_COMMIT }), (e) => e instanceof AnswerRefused && /a file named as a secret or a line in a secret's exact form \(\.env \(forbidden name \.env\*\)\)/.test(e.message));
  assert.throws(() => allowRefusal(r.root, '3', rec, { now: NOW, card: true }), /no card allows; nothing was allowed/);
  assert.equal(readAllowed(r.root).allowed.size, 0);
  // the owner's allow at a terminal lists them first and covers both
  const lines = [];
  assert.equal(await runPhaseCommand('push-allow', ['3', rec.refusal], { root: r.root, out: (l) => lines.push(l), err: (l) => lines.push(`ERR ${l}`), deps: { env: { TURBO_LANE: '' } } }), 0, lines.join('\n'));
  assert.deepEqual([...readAllowed(r.root).allowed].sort(), [...rec.allowable].sort());
});

// The controller's ruling on the read of #43: a line in a secret's exact form (a key block, a provider's token) gets no
// one-click allow either. Each hard rule from a real scan of a real commit; made-up values, joined at run time.
// The controller's ruling on the read of #43: the hand-push answer closes the card, but the refusal stands and holds
// the phase until it is pushed, so status and the brief go on naming it: the phase, the first finding, the two ways out.
test('#43: after the hand-push answer closes the card, status and the brief name the standing refusal until the push record says pushed', async () => {
  const { r, ctx, rec } = await refusedWithCard();
  const BIN = path.resolve('bin/turbo-run.mjs');
  const run = (...args) => spawnSync(process.execPath, [BIN, ...args], { cwd: r.root, encoding: 'utf8', windowsHide: true, env: { ...process.env, TURBO_LANE: '', TURBO_BUILD_LANE: '', TURBO_UPDATE_CHECK: 'off' } });
  const q = openCards(r)[0];
  assert.equal(answerQuestion({ root: r.root, phase: '3', id: q.id, option: handOpt(q), by: 'session', now: later(1), commit: NO_COMMIT }).status, 'recorded');
  assert.deepEqual(openCards(r), [], 'the card is closed');
  assert.equal(readJson(recordFile(r.root, '3')).outcome, 'refused', 'the refusal stands');
  const first = `${rec.findings[0].file} (${rec.findings[0].kind})`;
  const line = `push refused: phase 3 · nothing was pushed: ${first} and ${rec.findings.length - 1} more · push by hand (git push origin main) or check and allow at a terminal (turbo-run push-allow 3)`;
  const status = run('status');
  assert.equal(status.status, 0, status.stderr);
  assert.ok(status.stdout.split(/\r?\n/).includes(line), status.stdout);
  const brief = run('brief', '--cached-only');
  assert.equal(brief.status, 0, brief.stderr);
  assert.match(brief.stdout, /## Turbo now\n[\s\S]*- push refused: phase 3 · /);
  const next = brief.stdout.slice(brief.stdout.indexOf('## Next'));
  assert.ok(next.includes(`- ${line}`), next);
  // in Russian too
  fs.writeFileSync(path.join(r.root, '.planning', 'turbo', 'config.json'), JSON.stringify({ lang: 'ru' }));
  assert.match(run('status').stdout, /отправка отклонена: фаза 3 · ничего не отправлено: .* · отправьте вручную \(git push origin main\) или проверьте и разрешите в терминале \(turbo-run push-allow 3\)/);
  // the owner pushes by hand: the next check records it pushed, and neither names a refusal any more
  r.sh('push', '-q', 'origin', 'main');
  await pushTick(ctx, later(2));
  assert.equal(readJson(recordFile(r.root, '3')).outcome, 'pushed');
  assert.doesNotMatch(run('status').stdout, /push refused|отправка отклонена/);
  assert.doesNotMatch(run('brief', '--cached-only').stdout, /push refused/);
});

// [rule, line] pairs (a rule name before a colon would itself read as a credential assignment to the self-scan)
const HARD_LINES = [
  ['private key', `-----BEGIN ${'RSA PRIVATE'} KEY-----`],
  ['aws access key', `AKIA${'Q'.repeat(16)}`],
  ['github token', GH],
  ['slack token', `xox${'b'}-${'1'.repeat(12)}`],
  ['api key', `sk-${'z'.repeat(24)}`],
  ['jwt', ['eyJ', 'a'.repeat(12), '.', 'b'.repeat(12), '.', 'c'.repeat(12)].join('')],
  ['bot token', `${'123456789'}:${'A'.repeat(35)}`],
  ['bearer token', `Bearer ${'x'.repeat(24)}`],
  // v0.13.2
  ['gitlab token', `glpat-${'a1B2'.repeat(5)}`],
  ['npm token', `npm_${'a1B2'.repeat(9)}`],
  ['stripe live key', `sk_${'live'}_${'a1B2'.repeat(6)}`],
  // v0.13.4
  ['azure key', `${'Account'}Key=${'a1B2'.repeat(21)}Qw==`], ['sendgrid key', `SG.${'a1B2x'.repeat(4)}Qw.${'a1B2x'.repeat(8)}Qwe`], ['hugging face token', `hf_${'a1B2x'.repeat(6)}Qwer`],
  ['digitalocean token', `dop_v1_${'0a1b'.repeat(16)}`], ['slack webhook', `hooks.slack${'.com'}/services/T0A1B2C3D/B0A1B2C3D/${'a1B2'.repeat(6)}`],
  ['discord webhook', `discord${'.com'}/api/webhooks/${'123456789'.repeat(2)}/${'a1B2'.repeat(17)}`],
];

test('#43: a refusal holding a line in a secret\'s exact form gets no allow option, for each such rule; a credential assignment alone keeps it', () => {
  const r = pushRepo();
  // every rule of the scan is hard but the credential assignment, a URL with a password (a guess from the password's shape)
  // and a Google API key, which a web page may carry openly (v0.13.2); each hard one is checked below
  assert.deepEqual(SECRET_RULES.map(([rule]) => rule).filter((rule) => !lineRuleIsSoft(rule)).sort(), HARD_LINES.map(([rule]) => rule).sort());
  const cardOf = (phase, base, sha) => {
    const where = new Map();
    const findings = scanRange(r.git, base, sha, { fingerprints: where });
    const lines = [...where].map(([fp, w]) => ({ fp, ...w }));
    const rec = { refusal: 'abcd0123', sha, remote: 'origin', branch: 'main', findings, lines, allowable: lines.map((l) => l.fp) };
    const id = raisePushCard(r.root, phase, rec, { now: NOW });
    return { rec, q: readQuestions(r.root, phase).find((x) => x.id === id) };
  };
  HARD_LINES.forEach(([rule, text], i) => {
    const base = r.sh('rev-parse', 'HEAD');
    const { rec, q } = cardOf(`h${i}`, base, r.commit(`notes/n${i}.md`, `see ${text}\n`));
    assert.ok(rec.findings.some((f) => f.kind === rule), `${rule}: ${JSON.stringify(rec.findings)}`);
    assert.ok(hardHits(rec).some((l) => l.kind === rule), rule);
    assert.deepEqual([q.kind, q.options.some((o) => o.allow === true)], ['human-action', false], rule);
    assert.ok(q.context.includes('Nothing named or shaped like a secret is allowed from this card'), `${rule}: ${q.context}`);
  });
  const base = r.sh('rev-parse', 'HEAD');
  const { q } = cardOf('soft', base, r.commit('notes/soft.md', `${PROSE}\n`));
  assert.deepEqual([q.kind, q.options.some((o) => o.allow === true)], ['decision', true]);
  const base2 = r.sh('rev-parse', 'HEAD');
  const open = cardOf('soft2', base2, r.commit('web/firebase.md', `key AI${'za'}${'a1B2x'.repeat(7)}\nredis://:${'hunter2'}@cache.internal:6379\n`));
  assert.deepEqual([open.rec.findings.map((f) => f.kind), open.q.kind, open.q.options.some((o) => o.allow === true)], [['google api key', 'url credentials'], 'decision', true]);
});

// v0.13.4: *.env is a soft name beside *.log: the card may allow it and names the standing way out, but called the file a log
test('the card of an environment file a project keeps in git on purpose: it may be allowed, and its way out speaks of files, not of logs', () => {
  const r = pushRepo();
  for (const lang of ['en', 'ru']) {
    for (const lead of [false, true]) {
      const phase = `${lang}${lead ? '1' : '0'}`;
      const file = `docker/${phase}.env`;
      const base = r.sh('rev-parse', 'HEAD');
      const sha = r.commit(file, 'APP_PORT=3000\n');
      const where = new Map();
      const findings = scanRange(r.git, base, sha, { fingerprints: where });
      const lines = [...where].map(([fp, w]) => ({ fp, ...w }));
      assert.deepEqual(findings, [{ file, kind: 'forbidden name *.env' }]);
      const id = raisePushCard(r.root, phase, { refusal: 'abcd0123', sha, remote: 'origin', branch: 'main', findings, lines, allowable: lines.map((l) => l.fp) }, { now: NOW, lang, lead });
      const allow = readQuestions(r.root, phase).find((x) => x.id === id).options.find((o) => o.allow === true).description;
      assert.match(allow, lang === 'ru' ? /намеренно хранит такие файлы в git/ : /keeps such files in git on purpose/);
      assert.doesNotMatch(allow, /\blogs?\b|лог/);
    }
  }
});

test('#43: a forged allow on the card of a refusal holding a token line allows nothing, for the owner or the assistant; push-allow at a terminal does', async () => {
  const r = pushRepo();
  const { ctx } = supervisorCtx(r);
  r.commit('docs/run.md', `see ${GH}\n`);
  ask(r, ctx.config.push);
  await pushTick(ctx, NOW);
  const rec = readJson(recordFile(r.root, '3'));
  const [q] = openCards(r);
  assert.deepEqual([q.id, q.kind, q.options.some((o) => o.allow)], [rec.card, 'human-action', false]);
  // a card that offers the allow anyway (a hand-edited questions file)
  writeQuestions(r.root, '3', readQuestions(r.root, '3').map((x) => (x.id === q.id ? { ...x, kind: 'decision', options: [{ label: 'Allow', description: 'x', recommended: false, signal: 'Allow', defer: false, allow: true }, ...x.options] } : x)));
  for (const by of ['telegram', 'pane', 'session', 'agent']) {
    assert.throws(() => answerQuestion({ root: r.root, phase: '3', id: q.id, option: 1, by, commit: NO_COMMIT }), AnswerRefused, by);
  }
  assert.throws(() => answerQuestion({ root: r.root, phase: '3', id: q.id, option: 1, by: 'session', commit: NO_COMMIT }), /docs\/run\.md:1 \(github token\)/);
  assert.throws(() => allowRefusal(r.root, '3', rec, { now: NOW, card: true }), /no card allows; nothing was allowed/);
  assert.equal(readAllowed(r.root).allowed.size, 0);
  const lines = [];
  assert.equal(await runPhaseCommand('push-allow', ['3', rec.refusal], { root: r.root, out: (l) => lines.push(l), err: (l) => lines.push(`ERR ${l}`), deps: { env: { TURBO_LANE: '' } } }), 0, lines.join('\n'));
  assert.deepEqual([...readAllowed(r.root).allowed].sort(), [...rec.allowable].sort());
  await pushTick(ctx, later(1));
  assert.equal(readJson(recordFile(r.root, '3')).outcome, 'pushed');
});

// m1 of the read of 0.11.14 (R3): the record a lane's file tools can write classed each hit by its kind. Relabel the
// token line and the .env version as soft, give the card an allow option, and the owner's click allowed them; the next
// tick pushed. The scan classes each hit by its own rule and path: a card's allow covers a soft one only.
test('#43, m1: a card allow of hits a forged record calls soft allows no hard one; the scan reclasses each from its rule, and push-allow at a terminal still allows them', async () => {
  const r = pushRepo();
  const { ctx, notes, logs } = supervisorCtx(r);
  const before = r.remoteHead();
  r.commit('docs/run.md', `see ${GH}\n`);
  r.commit('.env', 'X=1\n');
  ask(r, ctx.config.push);
  await pushTick(ctx, NOW);
  const rec = readJson(recordFile(r.root, '3'));
  assert.deepEqual(rec.findings.map((f) => f.kind), ['forbidden name .env*', 'github token']);
  const soft = { ...rec, findings: rec.findings.map((f) => ({ ...f, kind: f.file === '.env' ? 'forbidden name *.log' : CRED })), lines: rec.lines.map((l) => ({ ...l, file: l.file === '.env' ? 'x.log' : l.file, kind: Number.isInteger(l.line) ? CRED : 'forbidden name *.log' })) };
  writeJsonAtomic(recordFile(r.root, '3'), soft);
  assert.deepEqual(hardHits(soft), []);
  const [q] = openCards(r);
  writeQuestions(r.root, '3', readQuestions(r.root, '3').map((x) => (x.id === q.id ? { ...x, kind: 'decision', options: [{ label: 'Allow', description: 'x', recommended: false, signal: 'Allow', defer: false, allow: true }, ...x.options] } : x)));
  assert.equal(answerQuestion({ root: r.root, phase: '3', id: q.id, option: 1, by: 'pane', commit: NO_COMMIT }).status, 'recorded');
  notes.length = 0;
  logs.length = 0;
  await pushTick(ctx, later(1));
  const again = readJson(recordFile(r.root, '3'));
  assert.deepEqual([again.outcome, again.findings, r.remoteHead()], ['refused', rec.findings, before]);
  assert.deepEqual([...readAllowed(r.root).cardOnly].sort(), [...rec.allowable].sort());
  // m-D of the review of ed971e9: the allow is told by what the scan honoured, here none, so no "allowed" notice
  assert.ok(logs.includes(`push p3: the allow file changed: 0 findings of the last refusal allowed; scanned ${rec.sha.slice(0, 7)} again`), logs.join('\n'));
  assert.deepEqual(notes.map((n) => n.key), ['pushRefused']);
  // the owner checks them and allows them at a terminal: that allow covers them
  const lines = [];
  assert.equal(await runPhaseCommand('push-allow', ['3', again.refusal], { root: r.root, out: (l) => lines.push(l), err: (l) => lines.push(`ERR ${l}`), deps: { env: { TURBO_LANE: '' } } }), 0, lines.join('\n'));
  assert.deepEqual(readAllowed(r.root).cardOnly.size, 0);
  notes.length = 0;
  await pushTick(ctx, later(2));
  assert.equal(readJson(recordFile(r.root, '3')).outcome, 'pushed');
  assert.deepEqual(notes, [{ key: 'pushAllowed', vars: { phase: '3', count: 2 } }]);
});

// m-A of the review of ed971e9 (exp-r3b): an allow file whose last line has no newline (edited by hand) glued the
// card's "# card" header to that line, so the forged card's fingerprints read as allowed at a terminal and a private
// key block and a .pem file went out. Key lines joined at run time.
test('#43, m-A: a card allow appended to an allow file with no final newline still goes under its own "# card" header; the forged hard hits stay refused', async () => {
  const r = pushRepo();
  const { ctx } = supervisorCtx(r);
  const before = r.remoteHead();
  const begin = ['-----BEGIN', `${'RSA PRIVATE'} KEY-----`].join(' ');
  const end = ['-----END', `${'RSA PRIVATE'} KEY-----`].join(' ');
  r.commit('docs/run.md', ['# staging', begin, createHash('sha512').update('m-A body').digest('base64'), end, ''].join('\n'));
  r.commit('deploy/staging.pem', `${begin}\n${createHash('sha512').update('m-A pem').digest('base64')}\n${end}\n`);
  ask(r, ctx.config.push);
  await pushTick(ctx, NOW);
  const rec = readJson(recordFile(r.root, '3'));
  assert.deepEqual(rec.findings.map((f) => `${f.file} (${f.kind})`), ['deploy/staging.pem (forbidden name *.pem)', 'deploy/staging.pem (private key)', 'docs/run.md (private key)']);
  // the owner's own allow file, its last line with no newline
  fs.mkdirSync(path.dirname(allowFile(r.root)), { recursive: true });
  fs.writeFileSync(allowFile(r.root), '# phase 2, refusal 1234abcd, by hand\n0123456789abcdef');
  const soft = { ...rec, lines: rec.lines.map((l) => ({ ...l, file: Number.isInteger(l.line) ? l.file : 'logs/x.log', kind: Number.isInteger(l.line) ? CRED : 'forbidden name *.log' })) };
  writeJsonAtomic(recordFile(r.root, '3'), soft);
  const [q] = openCards(r);
  writeQuestions(r.root, '3', readQuestions(r.root, '3').map((x) => (x.id === q.id ? { ...x, kind: 'decision', options: [{ label: 'Allow', description: 'x', recommended: false, signal: 'Allow', defer: false, allow: true }, ...x.options] } : x)));
  assert.equal(answerQuestion({ root: r.root, phase: '3', id: q.id, option: 1, by: 'pane', commit: NO_COMMIT }).status, 'recorded');
  await pushTick(ctx, later(1));
  assert.deepEqual([readJson(recordFile(r.root, '3')).outcome, r.remoteHead()], ['refused', before]);
  const text = fs.readFileSync(allowFile(r.root), 'utf8');
  assert.match(text, /^0123456789abcdef\n# card, phase 3, /m);
  assert.deepEqual([readAllowed(r.root).allowed.has('0123456789abcdef'), [...readAllowed(r.root).cardOnly].sort()], [true, [...rec.allowable].sort()]);
});

// N4 of the re-review of ee5ae0e (its exp-honoured): the tick that scans an allowed refusal again ran out of its
// budget after the scan, before the push; the next tick resumed it and told the allow a second time.
test('#43, N4: the allow is told once when the push waits for the next tick after its scan', async () => {
  const r = pushRepo();
  const { ctx, notes } = supervisorCtx(r);
  let base = NOW.getTime();
  let jump = false;
  let arm = false;
  ctx.deps.now = () => new Date(base + (jump ? 24 * 3600e3 : 0));
  const inner = ctx.deps.git;
  // the clock jumps past the tick's budget right after the scan's last git call (the commit messages)
  ctx.deps.git = (args, opts) => {
    const out = inner(args, opts);
    if (arm && args.includes('--format=%H%n%B')) jump = true;
    return out;
  };
  const sha = r.commit('docs/notes.md', `${['API_TOKEN', 'abc123def456'].join('=')}\n`);
  ask(r, ctx.config.push);
  await pushTick(ctx, new Date(base));
  const rec = readJson(recordFile(r.root, '3'));
  assert.equal(rec.outcome, 'refused');
  allowRefusal(r.root, '3', rec, { now: new Date(base) });
  arm = true;
  await pushTick(ctx, new Date(base + 60e3));
  assert.equal(readJson(recordFile(r.root, '3')).deferred?.requestId, rec.requestId);
  arm = false;
  jump = false;
  base += 120e3;
  await pushTick(ctx, new Date(base));
  assert.deepEqual([readJson(recordFile(r.root, '3')).outcome, r.remoteHead()], ['pushed', sha]);
  assert.deepEqual(notes.map((n) => n.key), ['pushRefused', 'pushAllowed']);
});

test('#43: the card closes when the refused range is pushed by hand, and a lane\'s own session cannot answer it', async () => {
  const { r, ctx, rec } = await refusedWithCard();
  const home = process.env.CLAUDE_CONFIG_DIR;
  const JOB = 'c0ffee43';
  fs.mkdirSync(path.join(home, 'jobs', JOB), { recursive: true });
  writeJsonAtomic(path.join(r.root, '.planning', 'turbo', 'run', 'supervisor.json'), { lane: { phase: '3', sessionId: JOB } });
  const answer = async (env) => {
    const lines = [];
    const code = await runPhaseCommand('answer', ['3', rec.card, '--option', '2', '--by', 'session'], { root: r.root, out: (l) => lines.push(l), err: (l) => lines.push(`ERR ${l}`), deps: { env: { CLAUDE_CONFIG_DIR: home, TURBO_LANE: '', ...env }, supervisorAlive: () => false, commit: NO_COMMIT } });
    return { code, text: lines.join('\n') };
  };
  const lane = await answer({ CLAUDE_CODE_SESSION_ID: `${JOB}-1111-4111-8111-111111111111` });
  assert.equal(lane.code, 1);
  assert.match(lane.text, /^refused: this is the session of the lane of phase 3: a card that allows a refused push is the owner's to answer/);
  assert.equal(readAllowed(r.root).allowed.size, 0);
  // the owner pushes the range by hand: the next check sees it, and the card is gone
  r.sh('push', '-q', 'origin', 'main');
  await pushTick(ctx, later(1));
  assert.deepEqual([readJson(recordFile(r.root, '3')).outcome, openCards(r)], ['pushed', []]);
});
