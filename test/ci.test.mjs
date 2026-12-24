import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGh, parseRuns, ciVerdict, failedLogTail, githubRepo, RED_CONCLUSIONS } from '../lib/ci.mjs';

const GH = `ghp_${'a1B2'.repeat(9)}`;

test('createGh runs gh by name with an argument array, no shell and no prompt; its errors are one masked line', () => {
  const calls = [];
  const gh = createGh('/proj', { exec: (cmd, args, opts) => { calls.push({ cmd, args, opts }); return '[]'; }, env: { KEEP: '1' } });
  assert.equal(gh(['run', 'list', '--commit', 'abc']), '[]');
  const c = calls[0];
  assert.deepEqual([c.cmd, c.args, c.opts.cwd, c.opts.shell, c.opts.timeout, c.opts.env.KEEP, c.opts.env.GH_PROMPT_DISABLED], ['gh', ['run', 'list', '--commit', 'abc'], '/proj', undefined, 60000, '1', '1']);
  const denied = createGh('/proj', { exec: () => { throw Object.assign(new Error(`Command failed: gh run view 7 ${GH}`), { status: 1, stderr: `HTTP 401: Bad credentials (token ${GH})\n` }); } });
  assert.throws(() => denied(['run', 'view', '7']), (e) => e.message === 'gh run view failed: HTTP 401: Bad credentials (token [secret])');
  const hung = createGh('/proj', { exec: () => { throw Object.assign(new Error('x'), { code: 'ETIMEDOUT' }); } });
  const soon = createGh('/proj', { timeout: 15000, exec: (cmd, args, opts) => { assert.equal(opts.timeout, 15000); throw Object.assign(new Error('x'), { code: 'ETIMEDOUT' }); } });
  assert.throws(() => soon(['auth', 'status']), /timed out after 15 s/);
  assert.throws(() => hung(['run', 'list']), (e) => e.message === 'gh run list failed: timed out after 60 s');
});

test('parseRuns reads gh run list JSON and refuses any other shape', () => {
  const text = JSON.stringify([{ databaseId: 11, name: 'CI', status: 'completed', conclusion: 'success' }, { databaseId: 12, name: 'Lint', status: 'in_progress', conclusion: '' }]);
  assert.deepEqual(parseRuns(text), [{ id: 11, name: 'CI', status: 'completed', conclusion: 'success' }, { id: 12, name: 'Lint', status: 'in_progress', conclusion: '' }]);
  assert.deepEqual(parseRuns('[]'), []);
  for (const bad of ['', 'nope', '{}', '[1]', '[{"name":"x","status":"completed"}]', '[{"databaseId":"1","status":"completed"}]']) {
    assert.throws(() => parseRuns(bad), Error, bad);
  }
});

test('ciVerdict: pending until every run completed; red only for failure, timed_out or startup_failure', () => {
  const run = (status, conclusion = '') => ({ id: 1, name: 'x', status, conclusion });
  assert.equal(ciVerdict([]), 'pending');
  assert.equal(ciVerdict([run('completed', 'failure'), run('queued')]), 'pending');
  assert.equal(ciVerdict([run('completed', 'success'), run('completed', 'skipped')]), 'green');
  for (const c of ['cancelled', 'neutral', 'action_required', 'stale']) assert.equal(ciVerdict([run('completed', 'success'), run('completed', c)]), 'green', c);
  for (const c of RED_CONCLUSIONS) assert.equal(ciVerdict([run('completed', 'success'), run('completed', c)]), 'red', c);
  // nothing passed: every run cancelled (a skipped one beside it changes nothing) is neither green nor red
  // v0.13.2: nothing ran, so nothing is green
  for (const c of ['skipped', 'action_required', 'stale', 'neutral']) assert.equal(ciVerdict([run('completed', c), run('completed', 'skipped')]), 'none', c);
  assert.equal(ciVerdict([run('completed', 'cancelled')]), 'cancelled');
  assert.equal(ciVerdict([run('completed', 'cancelled'), run('completed', 'skipped')]), 'cancelled');
  assert.equal(ciVerdict([run('completed', 'cancelled'), run('completed', 'failure')]), 'red');
});

test('failedLogTail masks every line of a private key block in the log, and parseRuns strips control characters from names', () => {
  const begin = `-----BEGIN ${'OPENSSH PRIVATE'} KEY-----`;
  const end = `-----END ${'OPENSSH PRIVATE'} KEY-----`;
  const at = (i, text) => `test\tRun\t2026-10-10T10:00:0${i}.0000000Z ${text}`;
  const r = failedLogTail([at(0, 'start'), at(1, begin), at(2, 'b3BlbnNzaC1rZXktdjEAAAAA'), at(3, 'AAAABG5vbmUAAAAEbm9uZQ'), at(4, end), at(5, 'done')].join('\n'));
  assert.deepEqual(r.tail, ['start', '[secret]', '[secret]', '[secret]', '[secret]', 'done']);
  // whole CSI and OSC sequences go (a colour, a terminal hyperlink), then every other control character
  const [run, link] = parseRuns(JSON.stringify([
    { databaseId: 1, name: 'CI\x1b[31m\r\nfake line\x07', status: 'completed', conclusion: 'success' },
    { databaseId: 2, name: '\x1b]8;;https://example.com\x07Lint\x1b]8;;\x1b\\', status: 'completed', conclusion: 'success' },
  ]));
  assert.deepEqual([run.name, link.name], ['CIfake line', 'Lint']);
  const tail = failedLogTail('test\tRun\t2026-10-10T10:00:00Z \x1b]8;;https://example.com\x07see\x1b]8;;\x07 docs').tail;
  assert.deepEqual(tail, ['see docs']);
});

test('failedLogTail keeps the last 200 lines, the failing job and step, and no colour codes or secrets', () => {
  const lines = [];
  for (let i = 1; i <= 250; i++) lines.push(`test\tRun npm test\t2026-10-10T10:00:${String(i % 60).padStart(2, '0')}.1234567Z \x1b[31mline ${i}\x1b[0m`);
  lines.push(`test\tRun npm test\t2026-10-10T10:05:00.0000000Z ${['token', GH].join('=')}`);
  lines.push(`test\tRun npm test\t2026-10-10T10:05:01.0000000Z ${'x'.repeat(1000)}`);
  const r = failedLogTail(lines.join('\r\n'));
  assert.equal(r.job, 'test');
  assert.equal(r.step, 'Run npm test');
  assert.equal(r.tail.length, 200);
  assert.equal(r.tail[0], 'line 53');
  assert.ok(r.tail.every((l) => !l.includes('\x1b') && !l.includes(GH)));
  assert.equal(r.tail.at(-2), '[secret]');
  assert.equal(r.tail.at(-1).length, 400);
  assert.deepEqual(failedLogTail(''), { job: '', step: '', tail: [] });
});

test('parseRuns masks every text gh prints for a run (S2: all gh output is masked)', () => {
  const text = JSON.stringify([{ databaseId: 1, name: `deploy ${GH}`, status: 'completed', conclusion: 'failure' }]);
  assert.deepEqual(parseRuns(text), [{ id: 1, name: 'deploy [secret]', status: 'completed', conclusion: 'failure' }]);
});

test('githubRepo reads the gh -R repository from the URL forms git prints: owner/repo on github.com, host/owner/repo elsewhere', () => {
  const cases = {
    'https://github.com/acme/app.git': 'acme/app',
    'https://github.com/acme/app': 'acme/app',
    'https://x-access@github.com/acme/app.git': 'acme/app',
    'HTTPS://GitHub.com/acme/app.git/': 'acme/app',
    'git@github.com:acme/app.git': 'acme/app',
    'ssh://git@github.com/acme/app.git': 'acme/app',
    'ssh://git@github.com:22/acme/my.app': 'acme/my.app',
    'ssh://git@ssh.github.com:443/acme/app.git': 'acme/app',
    'https://github.com/acme_corp/app': 'acme_corp/app',
    // GitHub Enterprise: gh takes HOST/OWNER/REPO and decides itself whether it knows the host
    'git@github.example.com:acme/app.git': 'github.example.com/acme/app',
    'https://acme.ghe.com/team_x/app.git': 'acme.ghe.com/team_x/app',
  };
  for (const [url, repo] of Object.entries(cases)) assert.equal(githubRepo(url), repo, url);
  // clearly not GitHub: other forges, local paths and anything without owner and repository
  for (const url of ['https://gitlab.com/acme/app.git', 'git@bitbucket.org:acme/app.git', 'https://codeberg.org/acme/app', '/srv/git/app.git', 'C:/git/app.git', 'https://github.com/acme', 'file:///tmp/x', '']) {
    assert.equal(githubRepo(url), null, url);
  }
});

test('createGh marks a missing gh or a missing login as unavailable, other failures not', () => {
  const fail = (err) => {
    try {
      createGh('/p', { exec: () => { throw err; } })(['run', 'list']);
    } catch (e) {
      return e;
    }
    return null;
  };
  const missing = fail(Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' }));
  assert.deepEqual([missing.unavailable, missing.message], [true, 'gh run list failed: the GitHub CLI (gh) is not installed or not on PATH']);
  assert.equal(fail(Object.assign(new Error('x'), { status: 4, stderr: 'To get started with GitHub CLI, please run:  gh auth login\n' })).unavailable, true);
  assert.equal(fail(Object.assign(new Error('x'), { status: 1, stderr: 'HTTP 502: Bad Gateway\n' })).unavailable, undefined);
  // gh reports no such repository: nothing to wait for
  assert.equal(fail(Object.assign(new Error('x'), { status: 1, stderr: 'GraphQL: Could not resolve to a Repository with the name \'acme/app\'.\n' })).unavailable, true);
  assert.equal(fail(Object.assign(new Error('x'), { status: 1, stderr: 'HTTP 404: Not Found\n' })).unavailable, true);
  // a host gh cannot reach: no GitHub there when -R names another host; a network blip on github.com is waited out
  const connect = (repo) => {
    try {
      createGh('/p', { exec: () => { throw Object.assign(new Error('x'), { status: 1, stderr: 'error connecting to h\ncheck your internet connection\n' }); } })(['run', 'list', '-R', repo]);
    } catch (e) {
      return e.unavailable;
    }
    return null;
  };
  assert.equal(connect('git.example.test/acme/app'), true);
  assert.equal(connect('acme/app'), undefined);
});

test('gh auth status for a host carries no enterprise token from the environment unless GH_HOST names that host', () => {
  const seen = [];
  const env = { GH_ENTERPRISE_TOKEN: 'e1', GITHUB_ENTERPRISE_TOKEN: 'e2', GH_TOKEN: 'g1' };
  const gh = (e) => createGh('/p', { env: e, exec: (cmd, args, opts) => { seen.push(opts.env); return ''; } });
  gh(env)(['auth', 'status', '--hostname', 'git.example.test']);
  gh({ ...env, GH_HOST: 'git.example.test' })(['auth', 'status', '--hostname', 'git.example.test']);
  gh(env)(['run', 'list', '-R', 'git.example.test/acme/app']);
  assert.deepEqual(seen.map((e) => [e.GH_ENTERPRISE_TOKEN, e.GITHUB_ENTERPRISE_TOKEN, e.GH_TOKEN]), [[undefined, undefined, 'g1'], ['e1', 'e2', 'g1'], ['e1', 'e2', 'g1']]);
});
