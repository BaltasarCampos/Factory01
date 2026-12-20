// The box a session's claude runs in (T061 (122), T086, slice 28-5c-7c-1): the host read-only,
// with home, the shared temporary folders, `/mnt` and all of `/run` empty, a `/dev` of its own and
// a PID namespace of its own. Only what a session needs is bound back: its clone, its temporary
// folder and its own folder's `box/`, writable; the factory's clone and the tools, read-only. The
// network is still the host's, until 28-5c-7d.
//
// The session's folder: `box/` is mounted over it, with the launcher's files the session reads
// bound read-only into it, so the box can neither write nor create a file of the launcher's. What
// the box writes there, its log and its passed record, code outside the box reads in `box/`.
//
// No `--new-session` (Owner decision 2026-12-20): claude is spawned detached with stdin ignored,
// so nothing in the box has a controlling terminal, and it stays in the box's process group,
// which the launcher signals and watches.
import { existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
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
  /** The resolver's file; tests name their own. */
  resolv?: string;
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
  const tools = [...new Set(layout.tools)].filter((path) => existsSync(path) && needed(path));
  const resolv = layout.resolv ?? '/etc/resolv.conf';
  const dns = existsSync(resolv) ? [realpathSync(resolv)].filter(needed) : [];
  // Parents first, so a hidden folder stays hidden inside a folder reopened above it.
  const mounts = [
    ...hidden.map(hide),
    ...[...tools, project].map(open),
    ...dns.map((path) => bind('--ro-bind', path)),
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
    ...['--proc', '/proc', '--unshare-pid', '--unshare-ipc', '--unshare-uts'],
    ...['--die-with-parent', '--'],
  ];
}
