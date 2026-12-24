import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpDir } from './helpers/tmp.mjs';
import { effortHome } from './helpers/effort-gsd.mjs';
import { LEAN_EFFORT, agentEffort, effortApply, effortOffHint, effortPaths, leanLines } from '../lib/lean.mjs';

const THREE = [
  { agent: 'gsd-assumptions-analyzer', from: 'xhigh', to: 'high' },
  { agent: 'gsd-phase-researcher', from: 'high', to: 'medium' },
  { agent: 'gsd-planner', from: 'xhigh', to: 'high' },
];

test('effort apply writes the three overrides into defaults.json, keeps its other keys, and runs GSD\'s effort sync as a dry run, then with --apply', () => {
  const h = effortHome({ defaults: { model_profile: 'adaptive' } });
  const root = tmpDir('effort-root');
  const r = effortApply({ root, env: h.env, home: h.home });
  const defaults = JSON.parse(fs.readFileSync(path.join(h.home, '.gsd', 'defaults.json'), 'utf8'));
  assert.equal(defaults.model_profile, 'adaptive');
  assert.deepEqual(defaults.effort.agent_overrides, LEAN_EFFORT);
  assert.deepEqual(h.argv(), [
    ['effort', 'sync', '--config-dir', h.claudeDir, '--cwd', root],
    ['effort', 'sync', '--apply', '--config-dir', h.claudeDir, '--cwd', root],
  ]);
  const agents = path.join(h.claudeDir, 'agents');
  assert.deepEqual(['gsd-planner', 'gsd-assumptions-analyzer', 'gsd-phase-researcher'].map((a) => agentEffort(agents, a)), ['high', 'high', 'medium']);
  assert.equal(agentEffort(agents, 'gsd-executor'), 'high');
  assert.equal(r.defaultsChanged, true);
  assert.deepEqual(r.changes, THREE);
});

test('a second effort apply writes nothing and runs only the dry run', () => {
  const h = effortHome({ defaults: { model_profile: 'adaptive' } });
  const root = tmpDir('effort-root');
  effortApply({ root, env: h.env, home: h.home });
  const file = path.join(h.home, '.gsd', 'defaults.json');
  const bytes = fs.readFileSync(file, 'utf8');
  const r = effortApply({ root, env: h.env, home: h.home });
  assert.equal(fs.readFileSync(file, 'utf8'), bytes);
  assert.equal(h.argv().length, 3);
  assert.deepEqual(h.argv()[2], ['effort', 'sync', '--config-dir', h.claudeDir, '--cwd', root]);
  assert.deepEqual(r, { defaultsChanged: false, changes: [] });
});

test('no GSD agents in the Claude config directory: skipped, defaults.json never created, GSD never run', () => {
  const h = effortHome({ efforts: {}, tool: false });
  const root = tmpDir('effort-root');
  const r = effortApply({ root, env: h.env, home: h.home });
  assert.deepEqual(r, { skipped: `GSD agents not found in ${path.join(h.claudeDir, 'agents')}; agent effort left as it is` });
  assert.equal(fs.existsSync(path.join(h.home, '.gsd')), false);
  assert.deepEqual(h.argv(), []);
  // the agents without the tool: skipped as well
  const noTool = effortHome({ tool: false });
  assert.match(effortApply({ root, env: noTool.env, home: noTool.home }).skipped, /^GSD agents not found in /);
  assert.equal(fs.existsSync(path.join(noTool.home, '.gsd')), false);
});

test('an unparsable defaults.json is left as it is', () => {
  const h = effortHome({ defaults: '{ "model_profile": ' });
  const file = path.join(h.home, '.gsd', 'defaults.json');
  const r = effortApply({ root: tmpDir('effort-root'), env: h.env, home: h.home });
  assert.deepEqual(r, { skipped: `${file} cannot be parsed; agent effort left as it is` });
  assert.equal(fs.readFileSync(file, 'utf8'), '{ "model_profile": ');
  assert.deepEqual(h.argv(), []);
});

test('effort apply as a dry run lists the agents that would change and writes nothing', () => {
  const h = effortHome();
  const r = effortApply({ root: tmpDir('effort-root'), env: h.env, home: h.home, dryRun: true });
  assert.deepEqual(r, { defaultsChanged: true, changes: [THREE[2], THREE[0], THREE[1]], dryRun: true });
  assert.equal(fs.existsSync(path.join(h.home, '.gsd')), false);
  assert.deepEqual(h.argv(), []);
});

// #56: a planner set to max was high again before the next phase
test('a level the user set for one of these agents stays, higher or lower, and is named; lean writes the others', () => {
  const h = effortHome({ defaults: { effort: { agent_overrides: { 'gsd-planner': 'max', 'gsd-executor': 'low', 'gsd-phase-researcher': 'low' } } } });
  const file = path.join(h.home, '.gsd', 'defaults.json');
  const levels = () => JSON.parse(fs.readFileSync(file, 'utf8')).effort.agent_overrides;
  const apply = () => effortApply({ root: tmpDir('effort-root'), env: h.env, home: h.home });
  const kept = { file, agents: [{ agent: 'gsd-planner', level: 'max', lean: 'high' }, { agent: 'gsd-phase-researcher', level: 'low', lean: 'medium' }] };
  const r = apply();
  assert.deepEqual(r.kept, kept);
  assert.deepEqual(levels(), { 'gsd-planner': 'max', 'gsd-executor': 'low', 'gsd-phase-researcher': 'low', 'gsd-assumptions-analyzer': 'high' });
  assert.ok(leanLines({ changed: [], effort: r }).includes(`lean: effort.agent_overrides in ${file}: your gsd-planner max stays (lean mode's own is high)`));
  assert.equal(agentEffort(path.join(h.claudeDir, 'agents'), 'gsd-planner'), 'max', 'GSD\'s sync gives the agent the user\'s level');
  // again: nothing changes, the same two are named
  assert.deepEqual(apply(), { defaultsChanged: false, changes: [], kept });
  // a level set after lean wrote its own is the user's too
  fs.writeFileSync(file, JSON.stringify({ effort: { agent_overrides: { ...levels(), 'gsd-assumptions-analyzer': 'xhigh' } } }));
  assert.equal(apply().kept.agents.length, 3);
  assert.equal(levels()['gsd-assumptions-analyzer'], 'xhigh');
  assert.equal(effortOffHint({ env: h.env, home: h.home }), 'effort: the levels of GSD\'s agents on this machine are your own; lean mode wrote none');
});

test('what lean wrote is remembered, for each defaults.json: its own earlier level follows lean, the same level without the mark is left alone', () => {
  const h = effortHome();
  const file = path.join(h.home, '.gsd', 'defaults.json');
  const mark = path.join(h.claudeDir, 'turbo', 'lean-effort.json');
  const levels = () => JSON.parse(fs.readFileSync(file, 'utf8')).effort.agent_overrides;
  const apply = () => effortApply({ root: tmpDir('effort-root'), env: h.env, home: h.home });
  apply();
  const m = JSON.parse(fs.readFileSync(mark, 'utf8'));
  assert.deepEqual(Object.values(m.files), [LEAN_EFFORT]);
  // as an earlier turbo with another level of its own would have left the two files
  const [key] = Object.keys(m.files);
  fs.writeFileSync(mark, JSON.stringify({ v: 1, files: { ...m.files, [key]: { ...LEAN_EFFORT, 'gsd-planner': 'medium' } } }));
  fs.writeFileSync(file, JSON.stringify({ effort: { agent_overrides: { ...levels(), 'gsd-planner': 'medium' } } }));
  assert.equal(apply().kept, undefined);
  assert.equal(levels()['gsd-planner'], 'high');
  // the same file without the mark: nobody can tell whose it is, so it stays
  fs.rmSync(mark);
  fs.writeFileSync(file, JSON.stringify({ effort: { agent_overrides: { ...levels(), 'gsd-planner': 'medium' } } }));
  assert.deepEqual(apply().kept.agents.map((a) => a.agent), ['gsd-planner']);
  assert.equal(levels()['gsd-planner'], 'medium');
});

test('agentEffort: the frontmatter effort line, inherit without one, null without the file', () => {
  const h = effortHome({ efforts: { 'gsd-planner': 'xhigh', 'gsd-verifier': 'inherit' } });
  const agents = path.join(h.claudeDir, 'agents');
  assert.equal(agentEffort(agents, 'gsd-planner'), 'xhigh');
  assert.equal(agentEffort(agents, 'gsd-verifier'), 'inherit');
  assert.equal(agentEffort(agents, 'gsd-nobody'), null);
});

test('effortOffHint names the defaults file and GSD\'s sync command', () => {
  const h = effortHome();
  const hint = effortOffHint({ env: h.env, home: h.home });
  assert.match(hint, /effort\.agent_overrides.*defaults\.json.*gsd-tools\.cjs" effort sync --apply --config-dir/);
  const p = effortPaths({ env: h.env, home: h.home });
  assert.deepEqual(p, {
    claudeDir: h.claudeDir,
    agentsDir: path.join(h.claudeDir, 'agents'),
    tool: path.join(h.claudeDir, 'gsd-core', 'bin', 'gsd-tools.cjs'),
    defaultsFile: path.join(h.home, '.gsd', 'defaults.json'),
  });
  assert.ok(hint.includes(p.defaultsFile) && hint.includes(p.tool) && hint.includes(p.claudeDir), hint);
  // without CLAUDE_CONFIG_DIR: <home>/.claude
  assert.equal(effortPaths({ env: {}, home: h.home }).claudeDir, path.join(h.home, '.claude'));
});
