// The lines of supervisor.log a program reads back (lib/wait.mjs): each one's wording and the pattern that reads it, side
// by side, used by the code that writes it, so a changed wording never makes the reader deaf. Only what no record of
// turbo's keeps is read from the log: a phase done without a merge record (checkout mode, or closed outside turbo), a
// prep merged (its record is overwritten when the phase's own lane starts, in the same tick at the earliest), and why the
// merge of a job waits for the owner.
export const LOG_LINES = Object.freeze({
  phaseDone: { line: (phase) => `phase ${phase} done`, re: /^phase (\S+) done$/ },
  jobMerged: { line: (key) => `lane ${key} merged`, re: /^lane (\S+) merged$/ },
  jobWaits: { line: (key, why) => `lane ${key} waits for the owner: ${why}`, re: /^lane (\S+) waits for the owner: (.*)$/ },
});

const STAMPED = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z) (.*)$/;

// One line of supervisor.log -> { at, text }, or null for a line without a time of its own (a stack, a child's output).
export function stampedLine(line) {
  const m = STAMPED.exec(line);
  return m ? { at: m[1], text: m[2] } : null;
}
