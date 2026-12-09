// Every git the factory runs carries `GIT_OFF`, `core.hooksPath=/dev/null` and
// `core.fsmonitor=false`, in its own clone or any repository a session's work reaches: a plain
// fetch fires a planted `reference-transaction` hook and a `core.fsmonitor` command, with the
// Owner's credentials (T061 (122)). The read-only commands carry them too, for the next command
// added beside them.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { GIT_OFF } from '../../src/git/off.js';

const SRC = fileURLToPath(new URL('../../src', import.meta.url));

/** A call that starts git: a spawn, an exec or a runner given 'git', or an argv beginning with it and its options. */
const SPAWN =
  /(?:spawnSync|spawn|execFileSync|execFile|execSync|run)\(\s*'git'|\[\s*'git'\s*,\s*(?:\.\.\.|'-)/g;

/** The git spawns in `text` whose next 700 characters do not name GIT_OFF. */
function unflagged(text: string): string[] {
  return [...text.matchAll(SPAWN)]
    .filter((m) => !text.slice(m.index, m.index + 700).includes('GIT_OFF'))
    .map((m) => text.slice(0, m.index).split('\n').length.toString());
}

const files = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? files(join(dir, entry.name))
      : entry.name.endsWith('.ts')
        ? [join(dir, entry.name)]
        : [],
  );

// The one file that names git without starting it: the command guard reads a command's words.
const READS_ONLY = new Set(['guard/command-guard.ts']);

describe('every git spawn in src/ turns hooks and fsmonitor off', () => {
  it('names both flags', () => {
    expect(GIT_OFF).toEqual(['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false']);
  });

  it('finds the spawns that lack them, and none in src/', () => {
    expect(unflagged("spawnSync('git', ['show', sha], { cwd })")).toEqual(['1']);
    expect(unflagged("const a = 1;\nrun('git', ['fetch'])")).toEqual(['2']);
    expect(unflagged("const argv = ['git', '-c', 'x', ...args];")).toEqual(['1']);
    expect(unflagged("spawnSync('git', [...GIT_OFF, 'show', sha])")).toEqual([]);
    const sites = files(SRC).flatMap((file) => {
      const path = file.slice(SRC.length + 1);
      const text = readFileSync(file, 'utf8');
      if (READS_ONLY.has(path)) return [];
      return unflagged(text).map((line) => `${path}:${line}`);
    });
    expect(sites).toEqual([]);
  });

  it('looks at enough spawns for the scan to mean something', () => {
    const all = files(SRC).flatMap((file) => [...readFileSync(file, 'utf8').matchAll(SPAWN)]);
    expect(all.length).toBeGreaterThanOrEqual(25);
  });
});
