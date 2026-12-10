// `factory hook post-edit` (PostToolUse Write|Edit, FR-021): format the touched TypeScript file
// with the project's Prettier and type-check it with the project's tsc. Problems go back to the
// session (exit 2 on PostToolUse shows the reason to the model; the edit itself stands).
//
// Both tools are the clone's own code: a binary in `node_modules/.bin`, a Prettier config or a
// plugin it names, all of which a session can write. So they run only inside bubblewrap (T061
// (122)), with no network, no home folder, and no host folder writable: bubblewrap binds by path
// and follows a link it finds there, which a session's background task can put at the edited file
// after any check, as it could at a folder the hook made in the session's TMPDIR, so the hook makes
// none. It opens the file once and never names it to bubblewrap: Prettier gets its text on stdin
// and the hook writes the output back through the same descriptor, and the box's HOME is a tmpfs
// of its own. One
// limit covers both tools, under the hook's 120 s. Without bubblewrap the hook blocks; it never
// runs them outside.
import { spawnSync } from 'node:child_process';
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  ftruncateSync,
  openSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  writeSync,
} from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { sandboxArgs } from '../ci/sandbox.js';
import type { HookContext, HookInput, HookResult } from './log.js';
import { HookError } from './session.js';

/** One limit for Prettier and tsc together, in ms: under the hook's own 120 s (HOOK_TIMEOUTS). */
export const POST_EDIT_LIMIT = 100_000;

const TS_FILE = /\.(ts|tsx|mts|cts)$/;

function tool(cwd: string, name: string): string {
  const path = join(cwd, 'node_modules', '.bin', name);
  if (!existsSync(path)) throw new HookError(`${name} is not installed in ${cwd}; run npm ci`);
  return path;
}

/** tsc diagnostics for one file, with their continuation lines. */
function diagnosticsFor(output: string, cwd: string, file: string): string[] {
  const lines: string[] = [];
  let keep = false;
  for (const line of output.split('\n')) {
    const head = /^(.+?)\(\d+,\d+\): error TS\d+/.exec(line);
    // Errors in configuration (tsconfig.json, or none located) would otherwise pass every edit.
    if (head) keep = resolve(cwd, head[1] ?? '') === file || !TS_FILE.test(head[1] ?? '');
    else if (/^error TS\d+/.test(line)) keep = true;
    else if (!line.startsWith(' ')) keep = false;
    if (keep) lines.push(line);
  }
  return lines;
}

/**
 * The edited file, opened once and checked through its descriptor: a regular file with one link,
 * at its plain path inside the clone, which `/proc/self/fd` gives as the kernel resolved it. A
 * link, a FIFO (opened without waiting) or a second name for the file is refused here.
 */
function openEdited(cwd: string, target: string): { clone: string; file: string; fd: number } {
  const clone = realpathSync(cwd);
  const file = join(clone, relative(resolve(cwd), resolve(cwd, target)));
  const refuse = (why: string) => new HookError(`${target} is ${why}; post-edit does not check it`);
  if (!file.startsWith(clone + sep)) throw refuse('outside the clone');
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw refuse(code === 'ELOOP' ? 'a link' : `not readable and writable (${code ?? 'error'})`);
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw refuse('not a regular file');
    if (stat.nlink !== 1) throw refuse('a file with another name');
    if (readlinkSync(`/proc/self/fd/${String(fd)}`) !== file) throw refuse('not at its plain path');
  } catch (error) {
    closeSync(fd);
    throw error;
  }
  return { clone, file, fd };
}

/** The first lines of a tool's own words, for the session. */
const firstLines = (text: Buffer | string | null | undefined) =>
  String(text ?? '')
    .split('\n')
    .slice(0, 8)
    .join('\n');

/** The box's own scratch folder: a tmpfs at this path, its HOME, which exists only inside it. */
const SCRATCH = '/scratch';

/**
 * `argv` in bubblewrap with the clone read-only and no host folder writable, for at most `left`
 * ms. A tool that did not finish, or ended any way but an exit status, is a result of its own:
 * `exited` is false and `how` says why, and the caller blocks on it, never reading it as a pass.
 */
function inBox(ctx: HookContext, clone: string, argv: string[], left: number, input?: Buffer) {
  const args = sandboxArgs(SCRATCH, clone, [clone], [], true);
  // After the arguments above, so this wins: a home that is the box's own tmpfs.
  args.push('--setenv', 'HOME', SCRATCH, ...argv);
  const env = { PATH: ctx.env?.PATH ?? process.env.PATH ?? '' };
  // Prettier's output is about its input's size: no file is refused for its size alone.
  const maxBuffer = 8 * 1024 * 1024 + 4 * (input?.length ?? 0);
  const result = spawnSync('bwrap', args, {
    ...{ env, maxBuffer, ...(input === undefined ? {} : { input }) },
    ...{ timeout: Math.max(1, left), killSignal: 'SIGKILL' },
  });
  const error = result.error as NodeJS.ErrnoException | undefined;
  if (error?.code === 'ENOENT')
    throw new HookError(
      'the project’s tools run only inside bubblewrap, which is not installed (sudo apt install bubblewrap)',
    );
  const stdout = result.stdout as Buffer | null;
  const errors = result.stderr as Buffer | null;
  const stderr = errors === null ? '' : errors.toString();
  // bwrap reports a command that died of signal N as its own exit status 128 + N, so `signal` is
  // set only when bwrap itself is stopped; the tools' own statuses are 0 to 4 (tsc) and 0 to 2.
  const killed = result.status !== null && result.status >= 128;
  const how =
    error !== undefined
      ? `could not run: ${error.message}`
      : result.signal !== null
        ? `was stopped by ${result.signal}`
        : killed
          ? `was stopped by a signal (exit status ${String(result.status)})`
          : result.status === 0
            ? undefined
            : `exited with status ${String(result.status)}`;
  return {
    stdout,
    stderr,
    ok: how === undefined,
    exited: error === undefined && result.signal === null && !killed,
    timedOut: error?.code === 'ETIMEDOUT',
    tooMuch: error?.code === 'ENOBUFS',
    how: how ?? '',
    status: result.status,
  };
}

const unfinished = (name: string, target: string, limit: number): HookResult => ({
  block: true,
  reason: `${name} did not finish within ${String(limit / 1000)} s, so ${target} was not checked: the check did not finish; the edit stands`,
});

export function runPostEdit(
  input: HookInput,
  ctx: HookContext,
  limit = POST_EDIT_LIMIT,
): Promise<HookResult> {
  const toolInput = input.tool_input as Record<string, unknown> | undefined;
  const target = toolInput?.file_path;
  if (typeof target !== 'string' || !TS_FILE.test(target)) return Promise.resolve({ block: false });
  const opened = openEdited(ctx.cwd, target);
  const { clone, file, fd } = opened;
  try {
    const end = Date.now() + limit;
    const text = readFileSync(fd);
    const prettier = tool(clone, 'prettier');
    const format = inBox(ctx, clone, [prettier, '--stdin-filepath', file], end - Date.now(), text);
    if (format.timedOut) return Promise.resolve(unfinished('prettier', target, limit));
    if (!format.ok || format.stdout === null) {
      const how = format.tooMuch ? 'printed more than the hook reads' : format.how;
      const why = `prettier ${how}\n${firstLines(format.stderr)}`;
      return Promise.resolve({ block: true, reason: `prettier failed on ${target}: ${why}` });
    }
    // The same descriptor, so a link put at the path since is never followed. Written first, then
    // cut to length: a write that fails never leaves the file short.
    if (!format.stdout.equals(text)) {
      for (let done = 0; done < format.stdout.length;)
        done += writeSync(fd, format.stdout, done, format.stdout.length - done, done);
      ftruncateSync(fd, format.stdout.length);
    }

    // The profile always ships one; without it tsc would load every @types package (minutes).
    const tsconfig = join(clone, 'tsconfig.json');
    if (!existsSync(tsconfig))
      throw new HookError(`no tsconfig.json in ${clone}; cannot type-check`);
    const left = end - Date.now();
    if (left <= 0) return Promise.resolve(unfinished('tsc', target, limit));
    const args = ['--noEmit', '--pretty', 'false', '-p', tsconfig];
    const check = inBox(ctx, clone, [tool(clone, 'tsc'), ...args], left);
    if (check.timedOut) return Promise.resolve(unfinished('tsc', target, limit));
    const output = `${String(check.stdout ?? '')}${check.stderr}`;
    // Only an exit status carries diagnostics: output cut off by an error or a signal, 9 MiB of
    // another file's errors before this file's among them, says nothing of this file.
    if (!check.exited)
      return Promise.resolve({
        block: true,
        reason: `tsc ${check.tooMuch ? 'printed more than the hook reads' : check.how}, so ${target} was not checked: the check did not finish; the edit stands`,
      });
    // A tsc that failed with no diagnostics checked nothing either: never "no type errors".
    if (!check.ok && !/error TS\d+/.test(output))
      return Promise.resolve({
        block: true,
        reason: `tsc ${check.how} and printed no type error, so ${target} was not checked:\n${firstLines(output)}`,
      });
    const errors = diagnosticsFor(output, clone, file);
    if (errors.length > 0)
      return Promise.resolve({
        block: true,
        reason: `type errors in ${target}:\n${errors.join('\n')}`,
      });
    return Promise.resolve({ block: false });
  } finally {
    closeSync(fd);
  }
}
