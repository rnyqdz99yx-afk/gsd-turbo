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
// <name>.exe. null when none has it.
export function whichAbsolute(name, { env = process.env, platform = process.platform, exclude = [], exists = isFile } = {}) {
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
    const file = p.join(dir, win ? `${name}.exe` : name);
    if (exists(file)) return file;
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
