import { spawn } from 'node:child_process';

// The process that starts a test run's commands inside its Windows job object (lib/win-job.mjs joinRun, which says why it is one of
// its own): one command at a time, as lib/test-changed.mjs asks for it, the run's own output and input; its end goes back as a
// message, never as this process's exit code. It ends with whoever asked. named
// (holdSession, one command): its pid goes back first, and the relay goes when it ends.
process.on('disconnect', () => process.exit());
process.on('message', ({ cmd, args, opts, named }) => {
  let said = false; // (a command that cannot start fires both events)
  const say = (r) => {
    if (!said) process.send(r, () => named && process.exit());
    said = true;
  };
  const o = { ...opts, stdio: 'inherit', windowsHide: true };
  let child;
  try {
    child = args ? spawn(cmd, args, o) : spawn(cmd, o);
  } catch (err) { // (Node throws what is no plain «not found»: a program file half written by an update)
    say({ error: { code: err.code, message: err.message } });
    return;
  }
  if (named) child.on('spawn', () => process.send({ pid: child.pid }, () => {}));
  child.on('error', (err) => say({ error: { code: err.code, message: err.message } }));
  child.on('close', (code) => say({ code: code ?? 1 }));
});
