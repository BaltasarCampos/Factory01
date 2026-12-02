// Contract tests for the safe diff library (T133, AC-082, data-model.md § Pull request merge
// checks): nothing the compared commits or the repository's config hold can change what it
// reports, renames are a deletion plus an addition, and every file type is named as it is.
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  appendOnly,
  blobDiff,
  inHistory,
  resignView,
  safeDiff,
  type FileChange,
} from '../../src/git/diff.js';
import { gitEnv, makeRepo, runGit, type TestRepo } from '../helpers/git-repo.js';
import { tempDir } from '../helpers/keys.js';

const SOURCE = 'export const a = 1;\nexport const b = 2;\n';
const CHANGED = 'export const a = 1;\nexport const b = 3;\nexport const c = 4;\n';

/** A repository whose main holds `files`; returns it with main's commit. */
function repoWith(files: Record<string, string>) {
  const repo = makeRepo({ files });
  return { repo, base: repo.revParse('HEAD') };
}

const byPath = (changes: FileChange[], path: string) => changes.find((c) => c.path === path);

/** The plain diff of `src/a.ts` from SOURCE to CHANGED. */
function expectSourceChange(change: FileChange | undefined) {
  expect(change).toMatchObject({
    path: 'src/a.ts',
    status: 'modified',
    type: 'regular',
    removed: [{ line: 2, text: 'export const b = 2;' }],
    added: [
      { line: 2, text: 'export const b = 3;' },
      { line: 3, text: 'export const c = 4;' },
    ],
  });
}

describe('safeDiff (T138)', () => {
  it('reports status, modes, type and the added and removed lines of each file', () => {
    const { repo, base } = repoWith({ 'src/a.ts': SOURCE, 'old.md': 'gone\n' });
    const head = repo.commit({ 'src/a.ts': CHANGED, 'old.md': null, 'new.md': 'one\ntwo\n' }, 'c');

    const changes = safeDiff(repo.path, base, head);

    expect(changes.map((c) => [c.path, c.status]).sort()).toEqual([
      ['new.md', 'added'],
      ['old.md', 'deleted'],
      ['src/a.ts', 'modified'],
    ]);
    expectSourceChange(byPath(changes, 'src/a.ts'));
    expect(byPath(changes, 'new.md')).toMatchObject({
      newMode: '100644',
      added: [
        { line: 1, text: 'one' },
        { line: 2, text: 'two' },
      ],
      removed: [],
    });
    expect(byPath(changes, 'old.md')).toMatchObject({
      oldMode: '100644',
      added: [],
      removed: [{ line: 1, text: 'gone' }],
    });
  });

  it.each<[string, Record<string, string>]>([
    ['a .gitattributes marking sources -diff', { '.gitattributes': '*.ts -diff\n' }],
    ['a .gitattributes marking sources binary', { '.gitattributes': '* binary\n' }],
    [
      'a textconv filter in .gitattributes',
      { '.gitattributes': '*.ts diff=hide\n', '.git-hide.sh': '#!/bin/sh\necho hidden\n' },
    ],
  ])('%s changes nothing in the output', (_name, attributes) => {
    const { repo, base } = repoWith({ 'src/a.ts': SOURCE, ...attributes });
    repo.git(['config', 'diff.hide.textconv', `sh ${join(repo.path, '.git-hide.sh')}`]);
    const head = repo.commit({ 'src/a.ts': CHANGED }, 'c');

    expectSourceChange(byPath(safeDiff(repo.path, base, head), 'src/a.ts'));
  });

  it('an external diff command or driver in the repository config changes nothing', () => {
    const { repo, base } = repoWith({ 'src/a.ts': SOURCE, '.gitattributes': '*.ts diff=ext\n' });
    repo.git(['config', 'diff.external', 'true']);
    repo.git(['config', 'diff.ext.command', 'true']);
    repo.git(['config', 'diff.noprefix', 'true']);
    repo.git(['config', 'color.diff', 'always']);
    const head = repo.commit({ 'src/a.ts': CHANGED }, 'c');

    expectSourceChange(byPath(safeDiff(repo.path, base, head), 'src/a.ts'));
  });

  it('the user’s global git config changes nothing: colour, prefixes, algorithm, heuristics', () => {
    // Myers and histogram remove different lines here, and colour codes hide every `-` line.
    const { repo, base } = repoWith({ 'f.txt': 'c\nc\nd\nd\n' });
    const head = repo.commit({ 'f.txt': 'd\nc\nd\n' }, 'c');
    const global = join(tempDir(), 'gitconfig');
    writeFileSync(
      global,
      '[color]\n\tdiff = always\n[diff]\n\tnoprefix = true\n\talgorithm = histogram\n\tindentHeuristic = true\n',
    );
    const withGlobal = { ...gitEnv, GIT_CONFIG_GLOBAL: global };
    const plain = (env: NodeJS.ProcessEnv) =>
      execFileSync('git', ['diff', '-U0', base, head], { cwd: repo.path, env, encoding: 'utf8' });
    expect(plain(withGlobal)).not.toBe(plain(gitEnv));

    expect(safeDiff(repo.path, base, head, withGlobal)).toEqual(safeDiff(repo.path, base, head));
    expect(byPath(safeDiff(repo.path, base, head, withGlobal), 'f.txt')).toMatchObject({
      removed: [
        { line: 1, text: 'c' },
        { line: 2, text: 'c' },
      ],
      added: [{ line: 2, text: 'c' }],
    });
  });

  it('inherited GIT_* variables change nothing: config by environment, GIT_DIFF_OPTS', () => {
    // GIT_DIFF_OPTS overrides -U0, and with diff.suppressBlankEmpty a blank context line loses
    // its leading space, so the line numbers after it would be wrong.
    const { repo, base } = repoWith({ 'f.txt': 'a\n\nc\nd\ne\nf\ng\n' });
    const head = repo.commit({ 'f.txt': 'a\n\nc\nD\ne\nf\ng\n' }, 'c');
    const inherited = {
      ...gitEnv,
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: 'color.diff',
      GIT_CONFIG_VALUE_0: 'always',
      GIT_CONFIG_KEY_1: 'diff.suppressBlankEmpty',
      GIT_CONFIG_VALUE_1: 'true',
      GIT_DIFF_OPTS: '-u3',
    };
    const plain = (env: NodeJS.ProcessEnv) =>
      execFileSync('git', ['diff', '-U0', base, head], { cwd: repo.path, env, encoding: 'utf8' });
    expect(plain(inherited)).not.toBe(plain(gitEnv));

    expect(safeDiff(repo.path, base, head, inherited)).toEqual(safeDiff(repo.path, base, head));
    expect(byPath(safeDiff(repo.path, base, head, inherited), 'f.txt')).toMatchObject({
      removed: [{ line: 4, text: 'd' }],
      added: [{ line: 4, text: 'D' }],
    });
  });

  it('a rename is a deletion plus an addition', () => {
    const { repo, base } = repoWith({ 'src/a.ts': SOURCE });
    repo.git(['mv', 'src/a.ts', 'src/b.ts']);
    const head = repo.commit({}, 'rename');

    expect(
      safeDiff(repo.path, base, head)
        .map((c) => [c.path, c.status])
        .sort(),
    ).toEqual([
      ['src/a.ts', 'deleted'],
      ['src/b.ts', 'added'],
    ]);
  });

  it('reports binary files, symlinks, executable bits, gitlinks and .git* files as such', () => {
    const { repo, base } = repoWith({ 'run.sh': 'echo hi\n' });
    repo.commit({ 'blob.bin': 'a\0b\n', '.factory/ops/.gitattributes': '* -diff\n' }, 'files');
    chmodSync(join(repo.path, 'run.sh'), 0o755);
    symlinkSync('../run.sh', join(repo.path, 'link'));
    repo.git(['add', '-A']);
    repo.git(['update-index', '--add', '--cacheinfo', `160000,${base},vendor/lib`]);
    repo.git(['commit', '-q', '--no-gpg-sign', '-m', 'types']);
    const head = repo.revParse('HEAD');

    const changes = safeDiff(repo.path, base, head);

    expect(byPath(changes, 'blob.bin')).toMatchObject({ type: 'binary', added: [] });
    expect(byPath(changes, 'link')).toMatchObject({ type: 'symlink', newMode: '120000' });
    expect(byPath(changes, 'vendor/lib')).toMatchObject({ type: 'gitlink', newMode: '160000' });
    expect(byPath(changes, 'run.sh')).toMatchObject({
      status: 'modified',
      type: 'regular',
      oldMode: '100644',
      newMode: '100755',
      added: [],
      removed: [],
    });
    expect(byPath(changes, '.factory/ops/.gitattributes')).toMatchObject({
      type: 'regular',
      gitFile: true,
    });
    expect(byPath(changes, 'run.sh')?.gitFile).toBe(false);
  });

  it('reads paths with spaces, quotes and non-ASCII letters exactly', () => {
    const { repo, base } = repoWith({ 'a.md': 'x\n' });
    const head = repo.commit({ 'notes/ä "b" c.md': 'y\n' }, 'c');
    expect(safeDiff(repo.path, base, head).map((c) => c.path)).toEqual(['notes/ä "b" c.md']);
  });

  it('refuses a ref that is not a commit', () => {
    const { repo } = repoWith({ 'a.md': 'x\n' });
    expect(() => safeDiff(repo.path, 'HEAD', '--output=/tmp/x')).toThrow();
    expect(() => safeDiff(repo.path, 'HEAD', 'no-such-ref')).toThrow(/no-such-ref/);
  });
});

describe('appendOnly (T138, AC-082)', () => {
  function change(repo: TestRepo, before: string | null, after: string | null) {
    const base = repo.commit({ 'log.jsonl': before }, 'base', { allowEmpty: true });
    const head = repo.commit({ 'log.jsonl': after }, 'head', { allowEmpty: true });
    const found = byPath(safeDiff(repo.path, base, head), 'log.jsonl');
    if (found === undefined) throw new Error('log.jsonl did not change');
    return found;
  }

  it.each<[string, string | null, string | null, boolean]>([
    ['lines added at the end', 'a\nb\n', 'a\nb\nc\n', true],
    ['a new file', null, 'a\n', true],
    ['an edited line', 'a\nb\n', 'a\nB\nc\n', false],
    ['a deleted line', 'a\nb\n', 'a\n', false],
    ['a line inserted before existing lines', 'a\nb\n', 'z\na\nb\n', false],
    ['a deleted file', 'a\n', null, false],
    ['a last line cut short, continued on a new line', 'a\nb', 'a\nb\nc\n', true],
    ['a last line cut short, then extended', 'a\nb', 'a\nbc\n', false],
  ])('%s → %s', (_name, before, after, expected) => {
    const repo = makeRepo({ files: { 'README.md': 'r\n' } });
    expect(appendOnly(repo.path, change(repo, before, after))).toBe(expected);
  });

  it('compares bytes, not decoded text', () => {
    const repo = makeRepo({ files: { 'README.md': 'r\n' } });
    // The same characters in a different normal form are different bytes.
    const found = change(repo, 'café\n', 'café\nmore\n');
    expect(appendOnly(repo.path, found)).toBe(false);
    expect(runGit(repo.path, ['status', '--porcelain'])).toBe('');
  });
});

describe('resignView: what changed since a waived head (T151)', () => {
  const ITEM = 'claude/7-add-login';

  /** main with SOURCE, an item branch whose first commit is the waived head. */
  function waived(extra: Record<string, string> = {}) {
    const { repo } = repoWith({ 'src/a.ts': SOURCE });
    repo.checkout(ITEM, { create: true });
    const head = repo.commit({ 'src/a.ts': CHANGED, ...extra }, 'item change');
    return { repo, waivedHead: head };
  }

  it('the base did not move: the plain diff since the waived head shows a later commit in full', () => {
    const { repo, waivedHead } = waived();
    const head = repo.commit({ 'src/b.ts': 'export const later = true;\n' }, 'after the waiver');

    const view = resignView(repo.path, 'main', waivedHead, head);

    expect(view.kind).toBe('diff');
    expect(view.text).toContain('+export const later = true;');
    expect(view.text).not.toContain('export const c = 4;');
  });

  it('after main is merged in, the interdiff shows the item’s own changes, not main’s', () => {
    const { repo, waivedHead } = waived();
    repo.checkout('main');
    repo.commit({ 'src/main-only.ts': 'export const fromMain = 1;\n' }, 'main moves');
    repo.checkout(ITEM);
    repo.git(['merge', '-q', '--no-edit', 'main']);
    const head = repo.commit({ 'src/b.ts': 'export const later = true;\n' }, 'after the waiver');

    const view = resignView(repo.path, 'main', waivedHead, head);

    expect(view.kind).toBe('interdiff');
    expect(view.text).toContain('+export const later = true;');
    expect(view.text).not.toContain('fromMain');
  });

  it.each(['diff', 'interdiff'] as const)(
    'a -diff attribute in the pull request hides no line (%s)',
    (kind) => {
      const { repo, waivedHead } = waived({ '.gitattributes': '*.ts -diff\n*.patch -diff\n' });
      repo.git(['config', 'diff.external', 'true']);
      if (kind === 'interdiff') {
        repo.checkout('main');
        repo.commit({ 'src/main-only.ts': 'x\n' }, 'main moves');
        repo.checkout(ITEM);
        repo.git(['merge', '-q', '--no-edit', 'main']);
      }
      const head = repo.commit({ 'src/a.ts': `${CHANGED}export const hidden = 5;\n` }, 'more');

      const view = resignView(repo.path, 'main', waivedHead, head);

      expect(view.kind).toBe(kind);
      expect(view.text).toContain('export const hidden = 5;');
      expect(view.text).not.toMatch(/Binary files/);
    },
  );

  it('the default global attributes file cannot hide the comparison of the two patches', () => {
    // Two protections cover this: --text, and comparing with core.attributesFile=/dev/null
    // outside any repository. Either alone is enough; the test fails only when both are gone.
    const { repo, waivedHead } = waived();
    repo.checkout('main');
    repo.commit({ 'src/main-only.ts': 'x\n' }, 'main moves');
    repo.checkout(ITEM);
    repo.git(['merge', '-q', '--no-edit', 'main']);
    const head = repo.commit({ 'src/b.ts': 'export const later = true;\n' }, 'after the waiver');
    // Git reads $XDG_CONFIG_HOME/git/attributes whenever core.attributesFile is not set.
    const xdg = tempDir();
    mkdirSync(join(xdg, 'git'));
    writeFileSync(join(xdg, 'git', 'attributes'), '* -diff\n');

    const view = resignView(repo.path, 'main', waivedHead, head, {
      ...gitEnv,
      XDG_CONFIG_HOME: xdg,
    });

    expect(view.kind).toBe('interdiff');
    expect(view.text).toContain('+export const later = true;');
  });

  it('T178: a waived head that is gone, or not in the head’s history, refuses: the branch was rewritten', () => {
    const { repo, waivedHead } = waived();
    const head = repo.revParse('HEAD');
    expect(() => resignView(repo.path, 'main', 'f'.repeat(40), head)).toThrow(
      /the waived head ffffffffffff is not in the history of .*: the branch was rewritten/,
    );

    repo.checkout('main');
    repo.commit({ 'src/main-only.ts': 'x\n' }, 'main moves');
    repo.checkout(ITEM);
    repo.git(['rebase', '-q', 'main']);
    const rebased = repo.revParse('HEAD');

    expect(inHistory(repo.path, waivedHead, rebased)).toBe(false);
    expect(() => resignView(repo.path, 'main', waivedHead, rebased)).toThrow(
      /branch was rewritten/,
    );
  });

  it('T178 (24b-5): a shallow clone or a malformed waived head refuses with an error, never as a rewrite', () => {
    const { repo, waivedHead } = waived();
    repo.commit({ 'src/b.ts': 'export const later = true;\n' }, 'after the waiver');
    repo.push(ITEM);
    const shallow = tempDir();
    runGit(shallow, ['clone', '-q', '--depth=1', '--branch', ITEM, `file://${repo.origin}`, '.']);
    const head = runGit(shallow, ['rev-parse', 'HEAD']);

    expect(() => inHistory(shallow, waivedHead, head)).toThrow(
      /this clone is shallow, so its history cannot show whether the branch was rewritten/,
    );
    expect(() => inHistory(repo.path, 'HEAD~1', head)).toThrow(/is not a commit name/);
    expect(inHistory(repo.path, waivedHead, head)).toBe(true);
  });
});

describe('blobDiff: the diff from the last approved spec (T030)', () => {
  it('reads a missing blob as no diff, and refuses when git cannot say', () => {
    const { repo } = repoWith({ 'spec.md': SOURCE });
    const held = repo.revParse('HEAD:spec.md');

    expect(blobDiff(repo.path, 'f'.repeat(40), held)).toBeUndefined();
    expect(() => blobDiff(repo.path, held, 'f'.repeat(40))).toThrow(/git diff failed/);
    expect(() => blobDiff(tempDir(), held, held)).toThrow(/cannot tell whether the clone has/);
  });
});
