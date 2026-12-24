// The two variables of the owner's Telegram bot. v0.13.2 (live run 2026-12-05): they lie in the environment turbo was started
// with, and every process turbo starts inherited them: a session printed the token with `env | grep` into its transcript.
// Whoever has the token reads the owner's chat and can answer turbo's questions in the owner's name. So turbo-run takes them
// out of its own environment as it starts (bin/turbo-run.mjs), before it starts anything: no git, test run, install or
// Claude session has them, and no place that starts a process can forget it. Only a child that sends notices itself gets
// them back by name (telegramVars): the supervisor and a build.
export const TELEGRAM_VARS = Object.freeze(['TURBO_TELEGRAM_TOKEN', 'TURBO_TELEGRAM_CHAT']);
const taken = {};

export function takeTelegramVars(env = process.env) {
  for (const k of TELEGRAM_VARS) {
    if (typeof env[k] === 'string' && env[k].trim()) taken[k] = env[k];
    delete env[k];
  }
}

// The variables that are set, for a reader (config, notices, answers) or for a child that sends: env's own, and for this
// process's environment the ones taken out of it.
export function telegramVars(env = process.env) {
  const all = env === process.env ? { ...taken, ...env } : env;
  return Object.fromEntries(TELEGRAM_VARS.filter((k) => typeof all[k] === 'string' && all[k].trim()).map((k) => [k, all[k]]));
}
