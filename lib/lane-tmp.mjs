import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { projectHash } from './claude.mjs';
import { turboHome } from './paths.mjs';

// A lane's own temp directory: the TMP, TEMP and TMPDIR of its session. It lives under turbo's own directory
// (<Claude config dir>/turbo/tmp, then the project's key: two GSD projects never share it), outside the checkout
// and its git directory: linters and type checkers that glob the tree never see it, nothing in it can be committed,
// and a project test that checks that os.tmpdir() lies outside its checkout passes inside a lane too.
// The key is 16 hex (all projects share the directory: a short key could meet another project's by collision).
// A config directory inside the project would put it back in the tree: then it goes to <system temp>/gsd-turbo/tmp,
// and moved names the directory it avoided.
// anchor: the directory the base is built under (turbo's own directory, or the system temp directory).
const inside = (root, p) => {
  const rel = path.relative(root, p);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};
function tmpBase(root) {
  const abs = path.resolve(root);
  const key = projectHash(abs, 16);
  const home = turboHome();
  if (!inside(abs, home)) return { base: path.join(home, 'tmp', key), anchor: home, moved: null };
  const anchor = os.tmpdir();
  return { base: path.join(anchor, 'gsd-turbo', 'tmp', key), anchor, moved: home };
}

export const laneTmpBase = (root) => tmpBase(root).base;
export const laneTmpDir = (root, phase) => path.join(laneTmpBase(root), `p${phase}`);

const key = (p) => {
  const k = p.replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? k.toLowerCase() : k;
};

// The base must resolve to itself below its anchor: a link anywhere between them (the base, or turbo/tmp) would
// put p<N> somewhere else. The anchor itself may be reached through a link (a config directory behind one).
function checkBase({ base, anchor }) {
  let p = base;
  while (key(p) !== key(anchor) && !fs.existsSync(p) && path.dirname(p) !== p) p = path.dirname(p);
  const expected = path.join(fs.realpathSync(anchor), path.relative(anchor, p));
  if (key(fs.realpathSync(p)) !== key(expected)) throw new Error(`${base} is a link or lies under one; its lane directories are not touched`);
}

// Removes p<phase> under the base and nothing else: a p<phase> that is a link, or that resolves anywhere but
// directly inside the base, is refused, and so is a base that is a link. Returns the removed directory, null
// when there was none; throws on a refusal.
export function removeLaneTmp(root, phase) {
  const t = tmpBase(root);
  const dir = path.join(t.base, `p${phase}`);
  if (path.dirname(dir) !== t.base) throw new Error(`${dir} not removed: it is not directly inside ${t.base}`);
  let link;
  try {
    link = fs.lstatSync(dir).isSymbolicLink(); // a junction too
  } catch {
    return null; // nothing there
  }
  checkBase(t);
  let inside = false;
  try {
    inside = !link && key(path.dirname(fs.realpathSync(dir))) === key(fs.realpathSync(t.base));
  } catch { /* unresolvable: refused below */ }
  if (!inside) throw new Error(`${dir} not removed: it resolves outside ${t.base}`);
  // Renamed away as a whole first: Windows refuses to delete a directory a process (a stand an earlier session
  // left running) has as its cwd or holds open, and a plain recursive delete would remove the files around it
  // first. While anything holds it, the rename fails and nothing is deleted.
  const gone = path.join(t.base, `p${phase}.removing-${process.pid}-${Date.now()}`);
  try {
    fs.renameSync(dir, gone);
  } catch (err) {
    throw new Error(`${dir} not removed: ${err.code || err.message} (in use?)`);
  }
  fs.rmSync(gone, { recursive: true, force: true });
  return dir;
}

// The keys a lane has (lanes-state.mjs laneKey: <phase>, prep-<phase>, annotate); a build role's headless session
// (lib/headless.mjs: <phase>-<slice> and the like) never has one, and its directory and settings file stay out of the
// sweep below.
export const LANE_TMP_KEY = /^(?:annotate|prep-.*|\d[\dA-Za-z.]*)$/;

// v0.11.5 (seen live 2026-12-03, Windows): an ended lane's session may still hold its directory when the lane is
// dropped, so the removal fails (EPERM) and the directory stays for good. At a daemon's start: every p<key> of this
// project whose key is a lane's and not in inUse goes through removeLaneTmp (its checks; a directory something holds
// is refused there and kept), and so does what an earlier removal renamed away and could not delete
// (p<key>.removing-<pid>-<ms>). Only this project's base; nothing is created. -> { removed: [name], kept: [line] }
export function sweepLaneTmp(root, inUse, { remove = removeLaneTmp } = {}) {
  const t = tmpBase(root);
  const out = { removed: [], kept: [] };
  let names;
  try {
    names = fs.readdirSync(t.base);
  } catch {
    return out; // no lane ran here yet
  }
  checkBase(t);
  for (const name of names.sort()) {
    const lane = /^p(.+)$/.exec(name)?.[1];
    const renamed = /^(.+)\.removing-\d+-\d+$/.exec(lane ?? '')?.[1];
    const key = renamed ?? lane;
    if (!key || !LANE_TMP_KEY.test(key) || (!renamed && inUse.has(key))) continue;
    const dir = path.join(t.base, name);
    try {
      if (!renamed) {
        if (remove(root, key)) out.removed.push(name);
        continue;
      }
      if (fs.lstatSync(dir).isSymbolicLink()) throw new Error(`${dir} is a link: not removed`);
      fs.rmSync(dir, { recursive: true, force: true });
      out.removed.push(name);
    } catch (err) {
      out.kept.push(`${name} (${String(err?.message ?? err).split(/\r?\n/)[0]})`);
    }
  }
  return out;
}

// Before a launch: what an earlier session of the phase left is removed, then the directory is created.
// Best effort about the old directory: a removal that fails or is refused is logged, and the lane gets the
// directory as it is (a failed removal is never a launch failure). A base that is a link still throws.
export function prepareLaneTmp(root, phase, log = () => {}) {
  const t = tmpBase(root);
  // turbo's directory may not exist yet (a fresh config directory): the checks resolve it
  fs.mkdirSync(t.anchor, { recursive: true });
  checkBase(t);
  const dir = path.join(t.base, `p${phase}`);
  if (t.moved) log(`turbo's directory ${t.moved} lies inside the project ${path.resolve(root)}; the lane temp directory is ${dir}`);
  try {
    removeLaneTmp(root, phase);
  } catch (err) {
    log(`lane temp directory ${dir} kept: ${err.message}`);
  }
  fs.mkdirSync(dir, { recursive: true });
  checkBase(t);
  return dir;
}
