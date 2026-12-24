import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { tmpDir, tmpGitRepo } from './helpers/tmp.mjs';
import { ISOLATED } from './helpers/slots.mjs';
import { headlessEnv } from '../lib/headless.mjs';
import { laneSettings, sessionFreeEnv } from '../lib/claude.mjs';
import { launchBuild } from '../lib/build-lane.mjs';
import { telegramSettings } from '../lib/telegram.mjs';
import { takeTelegramVars, telegramVars } from '../lib/telegram-env.mjs';

// v0.13.2 (live run 2026-12-05): a session printed the bot token of the owner's Telegram with `env | grep` into its
// transcript: every builder, fixer and test run had it in its environment, and whoever has it can answer turbo's questions
// in the owner's name. Only the processes that send have it now.
const CLI = fileURLToPath(new URL('../bin/turbo-run.mjs', import.meta.url));
const TOKEN = `${'123456789'}:${'A'.repeat(35)}`;
const BOT = { TURBO_TELEGRAM_TOKEN: TOKEN, TURBO_TELEGRAM_CHAT: '4242' };

test('the bot\'s variables leave a process\'s environment at its start and stay with the readers of that process', (t) => {
  const had = { ...process.env };
  t.after(() => { for (const k of Object.keys(BOT)) if (had[k] === undefined) delete process.env[k]; else process.env[k] = had[k]; });
  Object.assign(process.env, BOT);
  takeTelegramVars();
  assert.deepEqual(Object.keys(BOT).filter((k) => k in process.env), []);
  assert.deepEqual(telegramVars(), BOT);
  const on = { notify: { telegram: true }, answer: { telegram: true } };
  assert.deepEqual(telegramSettings(on), { token: TOKEN, chat: '4242' });
  // an environment handed in speaks for itself
  assert.deepEqual([telegramVars({ OTHER: '1' }), telegramSettings(on, {})], [{}, null]);
});

test('no Claude session gets the bot\'s variables: headless, lane, and one of a background service that has them itself', () => {
  const env = { ...BOT, turbo_telegram_token: TOKEN, OTHER: '1' };
  assert.deepEqual([headlessEnv(env), sessionFreeEnv(env)], [{ OTHER: '1' }, { OTHER: '1' }]);
  const lane = JSON.parse(laneSettings({ env: { DB: 'a' } })).env;
  assert.deepEqual([lane.TURBO_TELEGRAM_TOKEN, lane.TURBO_TELEGRAM_CHAT, lane.DB], ['', '', 'a']);
});

test('a test run has no bot token in its environment, whatever turbo-run was started with', () => {
  const root = tmpGitRepo();
  const seen = path.join(tmpDir('tg'), 'seen.json').replace(/\\/g, '/');
  const cmd = path.join(root, 'show.cjs');
  fs.writeFileSync(cmd, `require('fs').writeFileSync(${JSON.stringify(seen)}, JSON.stringify([process.env.TURBO_TELEGRAM_TOKEN ?? null, process.env.TURBO_TELEGRAM_CHAT ?? null]));\n`);
  fs.mkdirSync(path.join(root, '.planning', 'turbo'), { recursive: true });
  fs.writeFileSync(path.join(root, '.planning', 'turbo', 'config.json'), JSON.stringify({ test: { full: 'node show.cjs' } }));
  const r = spawnSync(process.execPath, [CLI, 'test-changed', '--full', '--project', root], { cwd: root, env: { ...ISOLATED, ...BOT }, encoding: 'utf8', windowsHide: true });
  assert.ok(fs.existsSync(seen), r.stdout + r.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(seen, 'utf8')), [null, null]);
});

test('a build is started with the bot\'s variables: it sends notices itself', async (t) => {
  const had = { ...process.env };
  t.after(() => { for (const k of Object.keys(BOT)) if (had[k] === undefined) delete process.env[k]; else process.env[k] = had[k]; });
  Object.assign(process.env, BOT);
  takeTelegramVars();
  const root = tmpDir('tg-build');
  const out = path.join(root, 'out.json');
  const script = path.join(root, 'build.mjs');
  fs.writeFileSync(script, `import fs from 'node:fs';\nfs.writeFileSync(${JSON.stringify(out)}, JSON.stringify(process.env.TURBO_TELEGRAM_TOKEN ?? null));\n`);
  launchBuild({ root, phase: '5', script });
  let got = null;
  for (let i = 0; i < 200 && got === null; i++) {
    await sleep(50);
    try {
      got = JSON.parse(fs.readFileSync(out, 'utf8'));
    } catch { /* not there yet */ }
  }
  assert.equal(got, TOKEN);
});
