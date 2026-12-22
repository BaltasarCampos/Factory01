// The box a session's claude runs in (T061 (122), T086, slice 28-5c-7c-1): the host read-only,
// with home, the shared temporary folders, `/mnt` and all of `/run` empty, a `/dev` of its own and
// a PID namespace of its own. Only what a session needs is bound back: its clone, its temporary
// folder and its own folder's `box/`, writable; the tools, and of the factory's clone only its git
// folder with the object folders its alternates name, read-only: the rest of that clone is the
// Owner's own working tree, untracked files included. Its network is its own, a namespace
// that pasta gives the internet and the host's resolver alone (net.ts, slice 28-5c-7d-1).
//
// The session's folder: `box/` is mounted over it, with the launcher's files the session reads
// bound read-only into it, so the box can neither write nor create a file of the launcher's. What
// the box writes there, its log and its passed record, code outside the box reads in `box/`.
//
// No `--new-session` (Owner decision 2026-12-20): claude is spawned detached with stdin ignored,
// so nothing in the box has a controlling terminal, and it stays in the box's process group,
// which the launcher signals and watches.
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { DEV } from '../../ci/sandbox.js';
import { RefusedError } from '../../cli/env.js';
import { under } from '../../install/sandbox.js';
import { visible } from '../../notify/summary.js';

/** Folders the box shows empty, besides home. */
const HIDDEN = ['/home', '/root', '/mnt', '/media', '/srv', '/run', '/tmp', '/var/tmp'];

export interface Layout {
  /** The Owner's home, the session's folder and the clones, each by its real path. */
  home: string;
  session: string;
  clone: string;
  project: string;
  tmp: string;
  /** The session folder's files the session reads, by name. */
  files: readonly string[];
  /** Folders and files the session's programs need. */
  tools: readonly string[];
  /** The home paths the policy denies reading, none of which a tool's folder may show. */
  denied: readonly string[];
  /** Where the host's resolver file lies, for a test's own; default `/etc/resolv.conf`. */
  resolv?: string;
  /** The box's own resolver file, naming pasta's DNS forwarder; bound over the host's. */
  dns?: string;
}

interface Mount {
  path: string;
  args: string[];
}

const hide = (path: string): Mount => ({ path, args: ['--tmpfs', path] });
const bind = (flag: string, path: string, from = path): Mount => ({
  path,
  args: [flag, from, path],
});
const depth = (mount: Mount) => mount.path.split('/').length;

/** The most an alternates file may hold, and how deep and how many alternates are followed. */
const ALTERNATES = { bytes: 64 * 1024, depth: 5, count: 32 } as const;

/**
 * `<objects>/info/alternates` as git reads it: one folder a line, a relative one from the objects
 * folder, `#` lines and blank ones skipped. Only a missing file is "none"; a link, anything but a
 * regular file, a large one or any other failure refuses, never reads as none.
 */
function alternatesOf(objects: string): string[] {
  const file = join(objects, 'info', 'alternates');
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = constants;
  let fd: number;
  try {
    fd = openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new RefusedError(
      `the session's box cannot read ${visible(file)} (${visible((error as NodeJS.ErrnoException).code ?? String(error))}); it must be a regular file, or absent`,
    );
  }
  try {
    const { size } = fstatSync(fd);
    if (!fstatSync(fd).isFile() || size > ALTERNATES.bytes)
      throw new RefusedError(
        `${visible(file)} is not a regular file of at most ${String(ALTERNATES.bytes)} bytes; the box cannot tell which objects the factory's clone borrows`,
      );
    const bytes = Buffer.alloc(size);
    for (let got = 0, n = 1; n > 0 && got < size; got += n)
      n = readSync(fd, bytes, got, size - got, got);
    return bytes
      .toString('utf8')
      .split('\n')
      .filter((line) => line.trim() !== '' && !line.startsWith('#'))
      .map((line) => {
        if (line.startsWith('"'))
          throw new RefusedError(
            `${visible(file)} quotes a path, which the box does not read; write the folder plainly`,
          );
        return resolve(objects, line);
      });
  } finally {
    closeSync(fd);
  }
}

/**
 * The factory clone's git folder, which must be a real folder of its own, and every object folder
 * its alternates name, followed as git does: each alternate's own alternates too. One that is
 * missing, or a loop of too many, is refused, with the way out.
 */
export function gitFolders(project: string): string[] {
  const git = join(project, '.git');
  const way = 'give the factory a clone with its own .git folder, with alternates that exist';
  let stat;
  try {
    stat = lstatSync(git);
  } catch (error) {
    throw new RefusedError(
      `the session's box cannot read ${visible(git)} (${visible((error as NodeJS.ErrnoException).code ?? String(error))}); ${way}`,
    );
  }
  if (!stat.isDirectory())
    throw new RefusedError(`${visible(git)} is not a folder of its own (a file or a link); ${way}`);
  const folders = [git];
  const seen = new Set<string>();
  const queue: [string, number][] = [[join(git, 'objects'), 1]];
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    const [objects, level] = next;
    for (const alternate of alternatesOf(objects)) {
      if (!existsSync(alternate))
        throw new RefusedError(
          `the alternate ${visible(alternate)}, named in ${visible(objects)}, does not exist; ${way}`,
        );
      const real = realpathSync(alternate);
      if (seen.has(real)) continue;
      seen.add(real);
      if (level >= ALTERNATES.depth || seen.size > ALTERNATES.count)
        throw new RefusedError(
          `the factory's clone borrows objects more than ${String(ALTERNATES.depth)} folders deep or from more than ${String(ALTERNATES.count)}; ${way}`,
        );
      if (!under(real, git)) folders.push(real);
      queue.push([real, level + 1]);
    }
  }
  return folders;
}

/** Bubblewrap's arguments for the box, ending in `--`. */
export function boxArgs(layout: Layout): string[] {
  const { home, session, clone, project, tmp } = layout;
  const hidden = [...new Set([...HIDDEN, home])].filter(
    (dir) => existsSync(dir) && realpathSync(dir) === dir,
  );
  const denied = [
    ...layout.denied.map((path) => join(home, path.replace(/^~\//, '').replace(/\/\*\*$/, ''))),
    join(home, 'factory-work'),
    join(home, '.factory'),
  ];
  // Reopened read-only: never a hidden folder itself, never a key folder or a part of one, and
  // nothing that holds one, unless it holds home too, which is hidden again inside it.
  const open = (path: string) => {
    const bad =
      hidden.includes(path) ||
      denied.some((no) => under(path, no) || (under(no, path) && !under(home, path)));
    if (bad)
      throw new RefusedError(
        `the session's box would have to show ${visible(path)}, which holds or is a folder it hides; move it elsewhere`,
      );
    return bind('--ro-bind', path);
  };
  const needed = (path: string) => hidden.some((dir) => under(path, dir));
  // A clone outside every hidden folder would stay visible whole, its untracked files with it.
  if (!needed(project))
    throw new RefusedError(
      `the factory's clone ${visible(project)} lies outside every folder the session's box hides, so the box would show its working tree; keep it under home or a shared temporary folder`,
    );
  const tools = [...new Set(layout.tools)].filter((path) => existsSync(path) && needed(path));
  const resolv = layout.resolv ?? '/etc/resolv.conf';
  // The host's resolver may be systemd-resolved's stub on 127.0.0.53, which in the box's own
  // network is the box itself: the box's file names pasta's forwarder where that file lies.
  const dns =
    layout.dns !== undefined && existsSync(resolv)
      ? [bind('--ro-bind', realpathSync(resolv), layout.dns)]
      : [];
  // Parents first, so a hidden folder stays hidden inside a folder reopened above it.
  const mounts = [
    ...hidden.map(hide),
    ...[...tools, ...gitFolders(project)].map(open),
    ...dns,
    bind('--bind', clone),
    bind('--bind', tmp),
    bind('--bind', session, join(session, 'box')),
    ...layout.files.map((name) => bind('--ro-bind', join(session, name))),
    bind('--bind', join(session, 'config')),
  ].sort((a, b) => depth(a) - depth(b));
  return [
    ...['--ro-bind', '/', '/'],
    // Claude Code's own sandbox binds /dev/tty from its parent. It gives a session nothing, since
    // no process in the box has a controlling terminal (Owner decisions 2026-12-16 and -20).
    ...['--tmpfs', '/dev', ...DEV, '--dev-bind', '/dev/tty', '/dev/tty'],
    ...mounts.flatMap((mount) => mount.args),
    // What the box shows empty stays empty: its memory has no other limit (Owner decision
    // 2026-12-20). Folders bound into it above stay as they were bound.
    ...hidden.flatMap((dir) => ['--remount-ro', dir]),
    ...['--proc', '/proc', '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--unshare-net'],
    ...['--die-with-parent', '--'],
  ];
}
