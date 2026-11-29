import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

test('turbo-uat agent: frontmatter, safety rules and the CLI it drives', () => {
  const s = fs.readFileSync('agents/turbo-uat.md', 'utf8');
  // the tools line makes the bans on MCP tools and on spawning agents a real restriction (M9)
  assert.match(s, /^---\nname: turbo-uat\ndescription: .+\ntools: Bash, Read, Write, Edit, Glob, Grep\n---\n/);
  const needles = [
    'node "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/turbo/bin/turbo-run.mjs"',
    'turbo-run uat plan N', 'turbo-run uat stand N prepare', 'turbo-run uat stand N cleanup', 'turbo-run uat net-check N', 'turbo-run uat record N',
    'loopback', 'forbidden_hosts', 'DATA_DIR', 'TURBO_UAT_CREDS', 'Never print', 'secret-scan', 'finalClass', 'never lower', 'Never commit', 'Never spawn',
  ];
  for (const n of needles) assert.ok(s.includes(n), n);
  assert.ok(!/gsd-turbo-/.test(s));
});

test('turbo-uat agent: owner-only list, refusal handling, isolation and record order', () => {
  const s = fs.readFileSync('agents/turbo-uat.md', 'utf8');
  const needles = [
    'D for real money, a signature or legal review, private/offline keys, 2FA, an owner\'s decision, and under `standard` autonomy any deploy or production write',
    'C for production reads, third-party platforms, the owner\'s accounts, devices or phones, desktop apps, and email/SMS delivery',
    '`uat.base_url` is one of `uat.forbidden_hosts`', '`stand.reason` exactly as printed', 'stop and reply with its error',
    'fresh, empty profile', 'no isolated browser', 'no isolated data dir', 'every A and B item but a static check needs a non-empty request log', 'no requests logged',
    'Never edit the UAT file', 'new record line', 'At most 3 record attempts', 'live part, split from test',
    'Record before cleanup', 'only after step 4', '.planning/turbo/run/uat-pN/',
    'the value never reaches command output, evidence or your reply', 'when unsure between C and D, D',
    'A proposal may raise A, B, `null` or C to D', 'only a Node Playwright script', '`chromium.launch({ headless: true })` and `browser.newContext()`',
    // v0.10.2: nothing the role starts opens a window on the owner's desktop
    'Never `headless: false`, `--headed`, `--ui` or `devtools`', 'turbo-run uat stand N start', 'turbo-run uat stand N start --command "<command>"',
    'Never start the stand or any other long-running process another way',
    'Never use a browser MCP tool for stand checks', 'B items checked over HTTP or sockets still run',
    'capture clean evidence again or record that item `deferred` C', 'A refusal is atomic', 'the whole results array',
    'an `owner` D entry stays `owner` D, never `deferred` C',
    // I2: nothing is installed; I5: the stand process is found by its pid file only; M3: popups and new pages too
    'Never install packages or browsers', '.planning/turbo/run/uat-pN/stand.pid', 'Never kill processes by name', 'taskkill',
    "context.on('request')",
    // a stale or bogus stand.pid kills nothing; the spawn never holds the Bash call open
    'a positive integer above 1', 'process.kill(pid, 0)', 'process.kill(pid,0)', 'delete `stand.pid` at once',
  ];
  for (const n of needles) assert.ok(s.includes(n), n);
  // the role's own detached shell gave the app a visible console window on Windows (v0.10.2)
  for (const gone of ['detached: true', 'child.unref()', 'shell: true']) assert.ok(!s.includes(gone), gone);
  assert.ok(!s.includes('playwright-mcp'), 'the agent never names the MCP harness');
  assert.ok(!/\bnpx\b/.test(s), 'no npx: it may download a package');
  assert.ok(!s.includes("page.on('request')"), 'a page listener misses popups and new pages');
});

// F1: GSD's review wording on a plan's prohibition is no owner decision; such items are static checks with evidence.
// A native window gets keys only through a window the agent holds: a global keystroke reaches the terminal that runs it.
test("turbo-uat agent: static code properties are checked with git grep and git diff, never stopped on GSD's review wording (F1); no global keystrokes", () => {
  const s = fs.readFileSync('agents/turbo-uat.md', 'utf8');
  const needles = [
    "An owner's decision is a call only the owner may make on their own rights", 'A review GSD asks for is none',
    '"judgment-tier"', '"unverified-prohibition"', '"human review recommended"', '"accept or reject"', 'never C or D for that wording alone',
    '`static code property`', '`git grep`', 'never a recursive grep of the working tree', '`git diff`', '`harness: static`',
    '`playwright-script`, `http`, `socket` or `static`', 'needs a person to read: <what>', 'never a stop',
    'Static checks need only `prepare`', 'a search never proves behaviour', 'keeps the rule `observable` and is checked on the stand',
    'Never send global keystrokes', 'set_foreground=True', '`Chrome_WidgetWin_1`', '`#32768`', 'strip()',
  ];
  for (const n of needles) assert.ok(s.includes(n), n);
  // the old D trigger stays, but never for GSD's wording on a code property
  assert.ok(!/Propose D for[^.]*human review/.test(s));
});
