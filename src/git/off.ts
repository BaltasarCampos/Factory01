// The two settings every git the factory runs carries, in its own clone or in any repository a
// session's work reaches (T061 (122)): a hook (`reference-transaction` fires on a plain fetch) or
// a `core.fsmonitor` command planted there would run with the Owner's credentials. A git spawn
// takes them as `[...GIT_OFF, ...args]`, the read-only ones too (`show`, `rev-parse`, `archive`),
// so the next command added next to them runs neither; tests/contract/git-spawns.test.ts fails on
// a spawn whose argv does not start with `...GIT_OFF`, the one element of it that the row reads.
// Both flags are needed: `core.hooksPath` alone leaves the fsmonitor.
export const GIT_OFF: readonly string[] = [
  ...['-c', 'core.hooksPath=/dev/null'],
  ...['-c', 'core.fsmonitor=false'],
];
