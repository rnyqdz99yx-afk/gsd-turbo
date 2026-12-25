import './real-gsd.mjs'; // first: it looks for the installed GSD in the Claude home as it was, before the line below moves it (#66)
import os from 'node:os';
import path from 'node:path';
import { agreeHere, agreeToWork } from '../../lib/agreed.mjs';
import { tmpDir } from './tmp.mjs';

// The yes of a person on this computer to turbo's work in a made-up project (lib/agreed.mjs), kept in the Claude home the
// tested command gets: home, by default this process's own. That one is a throwaway for the whole test file: a developer's
// real home never holds a yes to a test's folder.
const temp = path.resolve(os.tmpdir());
if (!process.env.CLAUDE_CONFIG_DIR || path.relative(temp, path.resolve(process.env.CLAUDE_CONFIG_DIR)).startsWith('..') || path.isAbsolute(path.relative(temp, path.resolve(process.env.CLAUDE_CONFIG_DIR)))) process.env.CLAUDE_CONFIG_DIR = tmpDir('agree-home');

// lead: also to being led by Claude; deploy: and to its deploys. -> root
export function agree(root, { home = process.env.CLAUDE_CONFIG_DIR, lead = false, deploy = false } = {}) {
  const env = { CLAUDE_CONFIG_DIR: home };
  if (lead) agreeHere(root, { deploy, env });
  else agreeToWork(root, env);
  return root;
}
