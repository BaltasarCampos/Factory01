// The dispatcher's git runs in a clone a session's work may have touched: no hook and no
// fsmonitor command planted there runs through it (T061 (122)).
import { readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { git } from '../../src/dispatcher/branch.js';
import { gitEnv, makeRepo } from '../helpers/git-repo.js';
import { tempDir } from '../helpers/keys.js';

describe('the dispatcher’s git', () => {
  it('runs no hook and no fsmonitor command the clone holds', () => {
    const repo = makeRepo({ files: { 'a.txt': 'a\n' } });
    const marks = tempDir('marks-');
    const planted = (name: string) => `#!/bin/sh\n: > ${join(marks, name)}\n`;
    writeFileSync(join(repo.path, '.git/hooks/pre-commit'), planted('hook'), { mode: 0o755 });
    writeFileSync(join(repo.path, 'fsmonitor.sh'), planted('fsmonitor'), { mode: 0o755 });
    repo.git(['config', 'core.fsmonitor', join(repo.path, 'fsmonitor.sh')]);
    const ctx = { projectDir: repo.path, now: () => new Date(), env: gitEnv };
    git(ctx, ['commit', '--allow-empty', '-qm', 'x', '--no-gpg-sign']);
    git(ctx, ['status']);
    expect(readdirSync(marks)).toEqual([]);
    // The same commands in the clone, without the dispatcher's, run both: the attack is real.
    repo.git(['commit', '--allow-empty', '-qm', 'y', '--no-gpg-sign']);
    repo.git(['status']);
    expect(readdirSync(marks).sort()).toEqual(['fsmonitor', 'hook']);
  });
});
