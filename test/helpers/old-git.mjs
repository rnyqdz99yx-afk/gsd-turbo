import fs from 'node:fs';
import path from 'node:path';

// git 2.39 (Debian 12) as it was seen at a merge while the index.lock is held: the merge's own files are written, nothing else is, and
// what it says does not name the lock; with a changed file in the folder it ends before that, on the stash it makes first. Every
// other command is the git of this machine, which refuses under a held lock as the old one does.
export function oldGit(git, { stash = false } = {}) {
  return (dir, args, o) => {
    if (args[0] !== 'merge' || !args.includes('--no-ff')) return git(dir, args, o);
    const at = (name) => path.resolve(dir, git(dir, ['rev-parse', '--git-path', name]));
    if (!fs.existsSync(at('index.lock'))) return git(dir, args, o);
    if (fs.existsSync(at('MERGE_HEAD'))) throw Object.assign(new Error(`git merge in ${dir} failed: Please, commit your changes before you merge.`), { stderr: 'fatal: You have not concluded your merge (MERGE_HEAD exists).\nPlease, commit your changes before you merge.\n', stdout: '', status: 128 });
    if (stash) throw Object.assign(new Error(`git merge in ${dir} failed: fatal: stash failed`), { stderr: 'fatal: stash failed\n', stdout: '', status: 128 });
    fs.writeFileSync(at('MERGE_HEAD'), `${git(dir, ['rev-parse', args.at(-1)])}\n`);
    fs.writeFileSync(at('MERGE_MODE'), 'no-ff');
    fs.writeFileSync(at('MERGE_MSG'), 'a merge\n');
    throw Object.assign(new Error(`git merge in ${dir} failed: error: Unable to write index.`), { stderr: 'error: Unable to write index.\n', stdout: 'Automatic merge failed; fix conflicts and then commit the result.\n', status: 1 });
  };
}
