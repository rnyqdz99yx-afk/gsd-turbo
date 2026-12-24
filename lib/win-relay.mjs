import { spawn } from 'node:child_process';

// The process that starts a test run's commands inside its Windows job object (lib/win-job.mjs joinRun, which says why it is one of
// its own): one command at a time, as lib/test-changed.mjs asks for it, the run's own output and input; its end goes back as a
// message, never as this process's exit code. It ends with whoever asked.
process.on('disconnect', () => process.exit());
process.on('message', ({ cmd, args, opts }) => {
  let said = false; // (a command that cannot start fires both events)
  const say = (r) => {
    if (!said) process.send(r, () => {});
    said = true;
  };
  const o = { ...opts, stdio: 'inherit', windowsHide: true };
  const child = args ? spawn(cmd, args, o) : spawn(cmd, o);
  child.on('error', (err) => say({ error: { code: err.code, message: err.message } }));
  child.on('close', (code) => say({ code: code ?? 1 }));
});
