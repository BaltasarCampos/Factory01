// The laptop sandbox (T164, design v1.8, Owner decisions 2026-10-09): pull request code (the
// `npm ci --ignore-scripts` install and every Vitest run) runs outside GitHub Actions only inside
// bubblewrap, with no home folder, no agent sockets, an empty environment, no network for the
// tests, network for the install only through pasta (slice 23b-1), and only the run's temp folder
// writable. Without a working bubblewrap the run is refused;
// there is no unsandboxed fallback. CI needs none: its runner is thrown away after the job.
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bound } from '../cli/deadline.js';
import { RefusedError } from '../cli/env.js';
import { attached } from './network.js';

/** Runs `argv` with `cwd` as its working folder; the network is only ever on for the install. */
export type Runner = (
  argv: readonly string[],
  cwd: string,
  network?: boolean,
) => SpawnSyncReturns<string>;

export const SPAWN = {
  encoding: 'utf8',
  maxBuffer: 256 * 1024 * 1024,
  timeout: 30 * 60 * 1000,
} as const;

/** `factory ci <check>` runs pull request code unsandboxed only on GitHub's runner. */
export const inGithubActions = (env: NodeJS.ProcessEnv) => env.GITHUB_ACTIONS === 'true';

/**
 * The factory's own folder: its built CLI (`dist/`), its dependencies (Vitest, tsc and ESLint
 * among them) and the release's configs (`factory/`).
 */
export const factoryRoot = () =>
  fileURLToPath(new URL('../..', import.meta.url)).replace(/\/$/, '');

/** The npm package that `npm` beside Node resolves to, as nvm or a system install lays it out. */
export function npmCli(): string {
  const link = join(dirname(process.execPath), 'npm');
  if (!existsSync(link)) throw new RefusedError(`no npm beside ${process.execPath}`);
  const cli = realpathSync(link);
  if (!cli.endsWith('/bin/npm-cli.js')) throw new RefusedError(`${link} is not npm's CLI: ${cli}`);
  return cli;
}

const ro = (path: string) => ['--ro-bind', path, path];

/** The folder of the Node binary every sandbox runs, by its real path (nvm's lives under home). */
export const nodeBin = () => dirname(realpathSync(process.execPath));

/**
 * Read-only binds every sandbox gets: the system folders, then the Node install: its binary's
 * folder and the npm package `npm` beside it resolves to. A run with network gets its own
 * resolv.conf from the attach helper.
 */
export function baseBinds(): string[] {
  const system = [
    '/usr',
    '/bin',
    ...readdirSync('/').flatMap((n) => (/^lib/.test(n) ? [`/${n}`] : [])),
    '/etc',
  ];
  return [...system.flatMap(ro), ...ro(nodeBin()), ...ro(dirname(dirname(npmCli())))];
}

/**
 * /dev in every sandbox: five devices, the fd links and a private /dev/shm; no tty, pts or ptmx.
 * Not `--dev /dev`, whose devpts makes bwrap nest a second user namespace that pasta cannot enter.
 */
export const DEV = [
  ...['null', 'zero', 'full', 'random', 'urandom'].flatMap((d) => [
    '--dev-bind',
    `/dev/${d}`,
    `/dev/${d}`,
  ]),
  ...['--symlink', '/proc/self/fd', '/dev/fd'],
  ...['stdin', 'stdout', 'stderr'].flatMap((name, fd) => [
    '--symlink',
    `/proc/self/fd/${String(fd)}`,
    `/dev/${name}`,
  ]),
  ...['--tmpfs', '/dev/shm'],
];

/**
 * Runs bubblewrap's own probe (`bwrap <args> true`) and refuses, with `what` and bwrap's own
 * error, if it fails; never an unsandboxed fallback. Returns the outer environment: `bwrap` is
 * found on the caller's PATH, and nothing else of the environment reaches it.
 */
export function probeBwrap(args: readonly string[], env: NodeJS.ProcessEnv, what: string) {
  const outer = { PATH: env.PATH ?? '' };
  const limit = bound();
  const probe = spawnSync('bwrap', [...args, 'true'], {
    ...{ env: outer, encoding: 'utf8', timeout: limit.timeout, killSignal: 'SIGKILL' },
  });
  const over = limit.ended(
    (probe.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT',
  );
  if (over !== undefined) throw over;
  if (probe.error !== undefined || probe.status !== 0)
    throw new RefusedError(`${what}: ${probe.error?.message ?? probe.stderr.trim()}`);
  return outer;
}

/**
 * The bubblewrap arguments for a run in `work` (made by `mkdtemp`), starting in `cwd`, with the
 * folders in `readOnly`, inside `work`, bound read-only over its writable bind, and those in
 * `writable` bound writable after them, such as a read-only clone's `node_modules` for its install.
 * With `scratch`, `work` is a tmpfs of the box's own, a path that exists only inside it, and no
 * host folder is bound writable: bwrap binds by path and follows a link put there since.
 */
export function sandboxArgs(
  work: string,
  cwd: string,
  readOnly: readonly string[] = [],
  writable: readonly string[] = [],
  scratch = false,
): string[] {
  const root = factoryRoot();
  return [
    '--unshare-all',
    // Its own PID namespace, which --unshare-all includes too: nothing a run leaves behind keeps
    // writing into `work` afterwards.
    '--unshare-pid',
    '--die-with-parent',
    // Its own session: sandboxed code cannot type into the Owner's terminal through TIOCSTI.
    '--new-session',
    '--clearenv',
    ...['--setenv', 'PATH', `${nodeBin()}:/usr/bin:/bin`],
    ...['--setenv', 'HOME', join(work, 'home')],
    ...['--setenv', 'npm_config_cache', join(work, 'npm-cache')],
    ...baseBinds(),
    ...['--ro-bind-try', join(root, 'dist'), join(root, 'dist')],
    ...ro(join(root, 'factory')),
    ...ro(join(root, 'node_modules')),
    ...['--proc', '/proc', ...DEV, '--tmpfs', '/tmp'],
    ...(scratch ? ['--tmpfs', work] : ['--bind', work, work]),
    ...readOnly.flatMap((dir) => ['--ro-bind', dir, dir]),
    // After the read-only binds, so a writable folder inside one stays writable.
    ...writable.flatMap((dir) => ['--bind', dir, dir]),
    ...['--chdir', cwd],
  ];
}

/**
 * The one runner for pull request code outside CI. `work` is the run's temp folder, the only one
 * writable inside. Probes bubblewrap first and refuses, with bwrap's own error, if it fails.
 */
export function sandboxed(work: string, env: NodeJS.ProcessEnv): Runner {
  for (const dir of ['home', 'npm-cache']) mkdirSync(join(work, dir), { recursive: true });
  const outer = probeBwrap(
    sandboxArgs(work, work),
    env,
    'pull request code runs on this machine only inside bubblewrap, which failed (install it with: sudo apt install bubblewrap)',
  );
  attached(sandboxArgs(work, work), ['true'], undefined, outer, NO_PASTA);
  return (argv, cwd, network = false) =>
    network
      ? attached(sandboxArgs(work, cwd), argv, undefined, outer, NO_PASTA)
      : spawnSync('bwrap', [...sandboxArgs(work, cwd, installed(work)), ...argv], {
          env: outer,
          ...SPAWN,
        });
}

const NO_PASTA =
  'the install gets network only through pasta, which failed (install it with: sudo apt install passt)';

/**
 * After the install, its folder, bound read-only into every later run as the factory's own tools
 * are, so one run cannot change the packages the next one loads. It must still be the real
 * folder the install wrote: bwrap would follow a link put in its place.
 */
function installed(work: string): string[] {
  const install = join(work, 'install');
  const stat = lstatSync(install, { throwIfNoEntry: false });
  if (stat === undefined) return [];
  if (!stat.isDirectory() || realpathSync(install) !== install)
    throw new RefusedError(`${install} is not a folder: refusing to bind it into a run`);
  return [install];
}

/** The runner in GitHub Actions: the job's environment, less Vitest's and Node's own options. */
export function unsandboxed(env: NodeJS.ProcessEnv): Runner {
  const clean = Object.fromEntries(
    Object.entries(env).filter(([name]) => !name.startsWith('VITEST') && name !== 'NODE_OPTIONS'),
  );
  return ([command = '', ...args], cwd) => spawnSync(command, args, { cwd, env: clean, ...SPAWN });
}
