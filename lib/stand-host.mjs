// The root process of a UAT stand on Windows (lib/uat-stand.mjs startStand). turbo starts this host detached, so the
// stand outlives the command that started it; a detached process has no console, and a console program it started
// through the shell would get a console window of its own, visible on the owner's desktop. So the host runs the
// command through the shell with windowsHide and piped output (CREATE_NO_WINDOW: the shell and the app share one
// console that has no window), copies that output to its own (the stand's log) and exits with the command's code.
// The stand's PID is the host's: taskkill /T from it ends the shell and the app.
import { spawn } from 'node:child_process';

const command = process.argv[2];
if (!command || !command.trim()) {
  process.stderr.write('stand host: no command\n');
  process.exit(2);
}
const child = spawn(command, { shell: true, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
child.stdout.pipe(process.stdout);
child.stderr.pipe(process.stderr);
child.on('error', (err) => {
  process.stderr.write(`stand host: ${err?.code || err?.message || 'spawn failed'}\n`);
  process.exit(1);
});
child.on('close', (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
