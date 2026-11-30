// v0.10.2: a crash or a power cut can leave a checkout's .git/index as zeros, and then every git command turbo runs
// fails with «index file corrupt». A refusal that carries git's damaged-index text says how to repair it; the repair
// rebuilds the index from HEAD and leaves the working files alone.
const DAMAGED_INDEX = /index file corrupt|index file smaller than expected|bad index file|bad signature 0x00000000/i;

export function indexRepairHint(text) {
  if (!DAMAGED_INDEX.test(String(text ?? ''))) return '';
  return " The checkout's git index is damaged (a crash or a power cut can leave it empty): in that checkout run `mv .git/index .git/index.bad && git reset -q` (your files stay as they are; git rebuilds the index from the last commit), then run the command again.";
}
