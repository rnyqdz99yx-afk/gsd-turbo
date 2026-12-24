import fs from 'node:fs';
import path from 'node:path';

const isFile = (f) => {
  try {
    return fs.statSync(f).isFile();
  } catch {
    return false;
  }
};

// The absolute path of a program in PATH, found the way it is safe to run it from a project. Windows looks for a bare
// program name in the child's working directory first (unless NoDefaultCurrentDirectoryInExePath is set), so a
// git.exe placed in a project would run; an empty or relative PATH entry names the working directory too. Only
// absolute PATH directories outside every `exclude` directory (the project) count, and on Windows the program is
// <name>.exe, or the first of <name><ending> a directory has (endings, for claude: lib/claude.mjs). null when none has it.
export function whichAbsolute(name, { env = process.env, platform = process.platform, exclude = [], exists = isFile, endings = ['.exe'] } = {}) {
  const win = platform === 'win32';
  const p = win ? path.win32 : path.posix;
  const key = Object.keys(env).find((k) => (win ? k.toUpperCase() === 'PATH' : k === 'PATH'));
  const absolute = (d) => (win ? /^[A-Za-z]:[\\/]|^[\\/]{2}[^\\/]/.test(d) : d.startsWith('/'));
  const inside = (dir, root) => {
    const rel = p.relative(p.resolve(root), p.resolve(dir));
    return rel === '' || (!rel.startsWith('..') && !p.isAbsolute(rel));
  };
  for (const entry of String(key ? env[key] : '').split(win ? ';' : ':')) {
    const dir = entry.trim().replace(/^"(.*)"$/, '$1');
    if (!absolute(dir) || exclude.some((root) => root && inside(dir, root))) continue;
    const file = (win ? endings : ['']).map((e) => p.join(dir, `${name}${e}`)).find(exists);
    if (file) return file;
  }
  return null;
}

// v0.13.3: every other program turbo starts goes by its bare name (git, gh, taskkill, powershell), most of them with the
// project as the working directory, where Windows looks first. This variable in turbo's own process ends that, for each
// program it starts; Windows asks only whether it is there, so its value tells who set it. A session of Claude Code has it
// already (its own value stays); a terminal and a start at logon do not. The bin sets it before anything is started.
const NO_CWD_LOOKUP = 'NoDefaultCurrentDirectoryInExePath';
const SET_BY_TURBO = 'gsd-turbo';
export function noCwdLookup({ env = process.env, platform = process.platform } = {}) {
  if (platform === 'win32' && env[NO_CWD_LOOKUP] === undefined) env[NO_CWD_LOOKUP] = SET_BY_TURBO;
}
// The environment of what is not turbo's own: the project's commands (tests, installs, a stand), where a script may start a
// program of its own folder by its bare name, and Claude Code's sessions, which set the variable for themselves. As it was
// before turbo set it.
export function outsideEnv(env = process.env) {
  return Object.fromEntries(Object.entries(env).filter(([k, v]) => !(v === SET_BY_TURBO && k.toUpperCase() === NO_CWD_LOOKUP.toUpperCase())));
}

// Node looks at that variable since 21.6.2 and 22 (its libuv 1.48; checked against nodejs.org/dist/index.json: every Node 20 has
// 1.46 or older). Under an older one a program of turbo's in one of dirs (the project, the working directory) would still
// run in place of the real one -> its path, or null: the bin stops then, before it starts anything.
const STARTED = ['claude', 'git', 'gh', 'node', 'powershell', 'taskkill', 'bash', 'reg']; // (claude: by its bare name when the PATH has none)
export function programInTheWay(dirs, { platform = process.platform, uv = process.versions.uv, exists = isFile } = {}) {
  const [major, minor] = String(uv).split('.').map(Number);
  if (platform !== 'win32' || major > 1 || minor >= 48) return null;
  for (const dir of new Set(dirs.filter(Boolean))) {
    for (const name of STARTED) for (const e of ['.com', '.exe']) if (exists(path.win32.join(dir, `${name}${e}`))) return path.win32.join(dir, `${name}${e}`);
  }
  return null;
}

// Windows' own bash.exe: WSL's launcher (System32, Sysnative for a 32-bit process) and the Store's alias (WindowsApps).
const WSL_LAUNCHER = /[\\/](?:system32|sysnative|WindowsApps)[\\/]bash\.exe$/i;

// What a command run through bash says on a machine whose bash is only WSL's launcher (lib/build.mjs reads it as a
// fault of this machine, ENV_SIGNS).
export const wslOnly = (launcher) => `${launcher} is WSL's launcher, and no Git Bash was found: turbo runs commands through Git Bash; install Git for Windows, or start turbo from Git Bash`;

// v0.11.7 (#27): the bash every `bash -c` of turbo runs through (test.full, targeted jest and vitest runs, installs).
// Elsewhere than Windows: bash from PATH, as always. On Windows Git Bash by its absolute path, never WSL's launcher: a
// supervisor autostart starts at logon has the logon PATH, where Git is only <Git>\cmd and bash is System32's. First
// <Git>\bin\bash.exe (it puts Git's usr\bin in the shell's PATH), then <Git>\usr\bin\bash.exe, of the Git whose git.exe
// is in PATH (<Git>\cmd, <Git>\bin or <Git>\mingw64\bin); else the first bash.exe in PATH that is no launcher. Looked up
// at each call, never kept. -> { bash: its path ('bash' elsewhere than Windows) | null, wsl: the launcher in PATH when
// it is the only bash found | null }
export function resolveBash({ env = process.env, platform = process.platform, exclude = [], exists = isFile } = {}) {
  if (platform !== 'win32') return { bash: 'bash', wsl: null };
  const p = path.win32;
  const git = whichAbsolute('git', { env, platform, exclude, exists });
  if (git) {
    const dir = p.dirname(git);
    for (const root of [p.dirname(dir), p.dirname(p.dirname(dir))]) {
      for (const bash of [p.join(root, 'bin', 'bash.exe'), p.join(root, 'usr', 'bin', 'bash.exe')]) if (exists(bash)) return { bash, wsl: null };
    }
  }
  const bash = whichAbsolute('bash', { env, platform, exclude, exists: (f) => !WSL_LAUNCHER.test(f) && exists(f) });
  return { bash, wsl: bash ? null : whichAbsolute('bash', { env, platform, exclude, exists }) };
}
