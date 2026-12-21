// The factory's clone in the session's box (T086, T061, slice 28-5c-7c-2): only its git folder and
// the object folders its alternates name, followed as git does, are shown, read-only. The rest of
// that clone is the Owner's working tree, untracked files included.
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { boxArgs, gitFolders } from '../../src/dispatcher/launcher/box.js';
import { testBox } from '../helpers/box.js';

/** A box whose factory clone has a `.git/objects`, and the folders its alternates name. */
function clone() {
  const t = testBox();
  const git = join(t.project, '.git');
  mkdirSync(join(git, 'objects', 'info'), { recursive: true });
  const objects = join(git, 'objects');
  const folder = (...parts: string[]) => {
    mkdirSync(join(t.home, ...parts, 'info'), { recursive: true });
    return join(t.home, ...parts);
  };
  const alternates = (at: string, ...lines: string[]) => {
    writeFileSync(join(at, 'info', 'alternates'), `${lines.join('\n')}\n`);
  };
  return { ...t, git, objects, folder, alternates };
}
const shown = (args: string[]) =>
  args.flatMap((arg, i) => (arg === '--ro-bind' ? [args[i + 2] ?? ''] : []));

describe("the factory's clone in the box (28-5c-7c-2)", () => {
  it('shows its git folder alone, read-only, never its working tree', () => {
    const t = clone();
    const args = boxArgs(t);
    expect(shown(args)).toContain(t.git);
    expect(shown(args)).not.toContain(t.project);
    expect(args.join(' ')).toContain(`--ro-bind ${t.git} ${t.git}`);
    expect(gitFolders(t.project)).toEqual([t.git]);
  });

  it('follows alternates as git does: relative to the objects folder, and theirs in turn', () => {
    const t = clone();
    const first = t.folder('shared', 'one');
    const second = t.folder('shared', 'two');
    t.alternates(t.objects, '# a comment', '', '../../../shared/one');
    t.alternates(first, second);
    expect(gitFolders(t.project)).toEqual([t.git, first, second]);
    expect(shown(boxArgs(t))).toEqual(expect.arrayContaining([first, second]));
  });

  it('binds an alternate once, whatever the loop between them', () => {
    const t = clone();
    const a = t.folder('a');
    const b = t.folder('b');
    t.alternates(t.objects, a);
    t.alternates(a, b);
    t.alternates(b, a, t.objects);
    expect(gitFolders(t.project)).toEqual([t.git, a, b]);
  });

  it('follows a link to an alternate as git does, and binds what it names', () => {
    const t = clone();
    const real = t.folder('real');
    symlinkSync(real, join(t.home, 'link'));
    t.alternates(t.objects, join(t.home, 'link'));
    expect(gitFolders(t.project)).toEqual([t.git, real]);
  });

  it('refuses a git folder that is a file, a link or missing, with the way out', () => {
    const t = testBox();
    rmSync(join(t.project, '.git'), { recursive: true });
    expect(() => gitFolders(t.project)).toThrow(/cannot read .*\.git \(ENOENT\); give the factory/);
    writeFileSync(join(t.project, '.git'), 'gitdir: elsewhere\n');
    expect(() => gitFolders(t.project)).toThrow(/is not a folder of its own.*give the factory/);
    const u = testBox();
    rmSync(join(u.project, '.git'), { recursive: true });
    mkdirSync(join(u.home, 'elsewhere'));
    symlinkSync(join(u.home, 'elsewhere'), join(u.project, '.git'));
    expect(() => gitFolders(u.project)).toThrow(/is not a folder of its own/);
  });

  it('refuses an alternate that does not exist, naming the file that names it', () => {
    const t = clone();
    t.alternates(t.objects, join(t.home, 'gone'));
    expect(() => gitFolders(t.project)).toThrow(/gone, named in .*objects, does not exist/);
  });

  it.each([
    [
      'a link',
      (file: string, home: string) => {
        symlinkSync(join(home, 'x'), file);
      },
    ],
    [
      'a folder',
      (file: string) => {
        mkdirSync(file);
      },
    ],
    [
      'a FIFO',
      (file: string) => {
        execFileSync('mkfifo', [file]);
      },
    ],
  ])('refuses an alternates file that is %s, and is not read as none', (_, make) => {
    const t = clone();
    make(join(t.objects, 'info', 'alternates'), t.home);
    expect(() => gitFolders(t.project)).toThrow(/cannot read|not a regular file/);
  });

  it('refuses a large alternates file and a quoted path', () => {
    const t = clone();
    writeFileSync(join(t.objects, 'info', 'alternates'), `${'#'.repeat(70_000)}\n`);
    expect(() => gitFolders(t.project)).toThrow(/not a regular file of at most 65536 bytes/);
    t.alternates(t.objects, '"/with space"');
    expect(() => gitFolders(t.project)).toThrow(/quotes a path/);
  });

  it('refuses a chain deeper than git follows, and one of too many', () => {
    const t = clone();
    let at = t.objects;
    for (let i = 0; i < 6; i += 1) {
      const next = t.folder('chain', String(i));
      t.alternates(at, next);
      at = next;
    }
    expect(() => gitFolders(t.project)).toThrow(/more than 5 folders deep/);
    const wide = clone();
    wide.alternates(
      wide.objects,
      ...Array.from({ length: 33 }, (_, i) => wide.folder('w', String(i))),
    );
    expect(() => gitFolders(wide.project)).toThrow(/or from more than 32/);
  });

  it.each([
    ['~/.factory', '.factory/objects'],
    ['~/factory-work', 'factory-work/objects'],
    ['a denied path', '.ssh/objects'],
  ])("refuses an alternate under %s, as it refuses a tool's folder", (_, path) => {
    const t = clone();
    t.alternates(t.objects, t.folder(...path.split('/')));
    expect(() => boxArgs({ ...t, denied: ['~/.ssh/**'] })).toThrow(/holds or is a folder/);
  });

  it('refuses a factory clone outside every folder the box hides', () => {
    const t = clone();
    expect(() => boxArgs({ ...t, project: '/usr' })).toThrow(/outside every folder/);
  });
});
