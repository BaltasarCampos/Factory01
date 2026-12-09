// `factory hook post-edit` (PostToolUse Write|Edit, FR-021): format the touched TypeScript file
// with the project's Prettier and type-check it with the project's tsc. Problems go back to the
// session (exit 2 on PostToolUse shows the reason to the model; the edit itself stands).
//
// Both tools are the clone's own code: a binary in `node_modules/.bin`, a Prettier config or a
// plugin it names, all of which a session can write. So they run only inside bubblewrap (T061
// (122)), with no network, no home folder, the clone read-only but the edited file, and one limit
// for both under the hook's 120 s. Without bubblewrap the hook blocks; it never runs them outside.
import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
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
 * The edited file by its real path, which must be a plain path inside the clone: bubblewrap would
 * follow a link and bind whatever it names, writable.
 */
function editedFile(cwd: string, target: string): { clone: string; file: string } {
  const clone = realpathSync(cwd);
  const named = resolve(cwd, target);
  let file: string;
  try {
    file = realpathSync(named);
  } catch {
    throw new HookError(`${target} does not exist, so post-edit cannot check it`);
  }
  const plain = join(clone, relative(resolve(cwd), named));
  if (file !== plain || !file.startsWith(clone + sep))
    throw new HookError(`${target} is not a plain file inside the clone; post-edit checks no link`);
  return { clone, file };
}

/**
 * `argv` in bubblewrap with the clone read-only but `file`, so `.claude/`, `.git/`, `.mcp.json`
 * and every protected file stay as they are, however the tool's code behaves; at most `left` ms.
 */
function inBox(
  ctx: HookContext,
  where: { clone: string; file: string },
  argv: string[],
  left: number,
) {
  const args = [...sandboxArgs(where.clone, where.clone, [where.clone], [where.file])];
  // After the arguments above, so these win: a home that holds nothing.
  args.push('--setenv', 'HOME', '/tmp', ...argv);
  const env = { PATH: ctx.env?.PATH ?? process.env.PATH ?? '' };
  const result = spawnSync('bwrap', args, {
    ...{ env, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 },
    ...{ timeout: Math.max(1, left), killSignal: 'SIGKILL' },
  });
  const code = (result.error as NodeJS.ErrnoException | undefined)?.code;
  if (code === 'ENOENT')
    throw new HookError(
      'the project’s tools run only inside bubblewrap, which is not installed (sudo apt install bubblewrap)',
    );
  return { ...result, timedOut: code === 'ETIMEDOUT' };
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
  const where = editedFile(ctx.cwd, target);
  const { clone, file } = where;
  const end = Date.now() + limit;

  const format = inBox(ctx, where, [tool(clone, 'prettier'), '--write', file], end - Date.now());
  if (format.timedOut) return Promise.resolve(unfinished('prettier', target, limit));
  if (format.status !== 0) {
    return Promise.resolve({
      block: true,
      reason: `prettier failed on ${target}:\n${format.stderr}`,
    });
  }

  // The profile always ships one; without it tsc would load every @types package (minutes).
  const tsconfig = join(clone, 'tsconfig.json');
  if (!existsSync(tsconfig)) throw new HookError(`no tsconfig.json in ${clone}; cannot type-check`);
  const args = ['--noEmit', '--pretty', 'false', '-p', tsconfig];
  const left = end - Date.now();
  if (left <= 0) return Promise.resolve(unfinished('tsc', target, limit));
  const check = inBox(ctx, where, [tool(clone, 'tsc'), ...args], left);
  if (check.timedOut) return Promise.resolve(unfinished('tsc', target, limit));
  const errors = diagnosticsFor(`${check.stdout}${check.stderr}`, clone, file);
  if (errors.length > 0) {
    return Promise.resolve({
      block: true,
      reason: `type errors in ${target}:\n${errors.join('\n')}`,
    });
  }
  return Promise.resolve({ block: false });
}
