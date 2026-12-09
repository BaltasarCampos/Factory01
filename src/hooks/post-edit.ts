// `factory hook post-edit` (PostToolUse Write|Edit, FR-021): format the touched TypeScript file
// with the project's Prettier and type-check it with the project's tsc. Problems go back to the
// session (exit 2 on PostToolUse shows the reason to the model; the edit itself stands).
//
// Both tools are the clone's own code: a binary in `node_modules/.bin`, a Prettier config or a
// plugin it names, all of which a session can write. So they run only inside bubblewrap (T061
// (122)), with no network, no home folder, and nothing of the clone writable: bubblewrap binds by
// path and follows a link it finds there, which a session's background task can put at the edited
// file after any check. So the hook opens the file once and never names it to bubblewrap: Prettier
// gets its text on stdin and the hook writes the output back through the same descriptor. One
// limit covers both tools, under the hook's 120 s. Without bubblewrap the hook blocks; it never
// runs them outside.
import { spawnSync } from 'node:child_process';
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  ftruncateSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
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

/**
 * `argv` in bubblewrap with the clone read-only and a fresh empty folder as its only writable one,
 * for at most `left` ms. A tool that did not finish, or ended any way but an exit status, is a
 * result of its own: `failed` says why, and the caller blocks on it, never reading it as a pass.
 */
function inBox(
  ctx: HookContext,
  where: { clone: string; work: string },
  argv: string[],
  left: number,
  input?: Buffer,
) {
  const args = sandboxArgs(where.work, where.clone, [where.clone]);
  // After the arguments above, so this wins: a home that is the empty folder.
  args.push('--setenv', 'HOME', where.work, ...argv);
  const env = { PATH: ctx.env?.PATH ?? process.env.PATH ?? '' };
  const result = spawnSync('bwrap', args, {
    ...{ env, maxBuffer: 8 * 1024 * 1024, ...(input === undefined ? {} : { input }) },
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
  const how =
    error !== undefined
      ? `could not run: ${error.message}`
      : result.signal !== null
        ? `was stopped by ${result.signal}`
        : result.status === 0
          ? undefined
          : `exited with status ${String(result.status)}`;
  return {
    stdout,
    stderr,
    ok: how === undefined,
    timedOut: error?.code === 'ETIMEDOUT',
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
  const work = mkdtempSync(join(tmpdir(), 'post-edit-'));
  const where = { clone, work };
  try {
    const end = Date.now() + limit;
    const text = readFileSync(fd);
    const prettier = tool(clone, 'prettier');
    const format = inBox(ctx, where, [prettier, '--stdin-filepath', file], end - Date.now(), text);
    if (format.timedOut) return Promise.resolve(unfinished('prettier', target, limit));
    if (!format.ok || format.stdout === null) {
      const why = `prettier ${format.how}\n${firstLines(format.stderr)}`;
      return Promise.resolve({ block: true, reason: `prettier failed on ${target}: ${why}` });
    }
    // The same descriptor, so a link put at the path since is never followed.
    if (!format.stdout.equals(text)) {
      ftruncateSync(fd, 0);
      for (let done = 0; done < format.stdout.length;)
        done += writeSync(fd, format.stdout, done, format.stdout.length - done, done);
    }

    // The profile always ships one; without it tsc would load every @types package (minutes).
    const tsconfig = join(clone, 'tsconfig.json');
    if (!existsSync(tsconfig))
      throw new HookError(`no tsconfig.json in ${clone}; cannot type-check`);
    const left = end - Date.now();
    if (left <= 0) return Promise.resolve(unfinished('tsc', target, limit));
    const args = ['--noEmit', '--pretty', 'false', '-p', tsconfig];
    const check = inBox(ctx, where, [tool(clone, 'tsc'), ...args], left);
    if (check.timedOut) return Promise.resolve(unfinished('tsc', target, limit));
    const output = `${String(check.stdout ?? '')}${check.stderr}`;
    // A tsc that failed with no diagnostics checked nothing: never read as "no type errors".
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
    rmSync(work, { recursive: true, force: true });
  }
}
