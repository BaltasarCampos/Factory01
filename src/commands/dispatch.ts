// `factory dispatch` (contracts/cli.md, FR-016, FR-016f): one dispatcher pass over the project
// clone the command runs in. Main is fetched first; records are checked against the key lists
// of the release pinned on main, and main's history against the same lists. Sessions start
// through the command's launchers, by default the local and cloud ones (T159).
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { factorySource, releaseKeysFor, secondCopy } from '../approvals/keys.js';
import type { CommandContext } from '../cli/commands.js';
import { ExitCode, RefusedError, UsageError } from '../cli/env.js';
import { dispatchOnce, type DispatchContext, type PassResult } from '../dispatcher/dispatch.js';
import { gatherEvidence } from '../dispatcher/evidence.js';
import { auditMain } from '../dispatcher/history-audit.js';
import { installedHash, snapshotFactory } from '../dispatcher/launcher/local.js';
import { pinnedRelease, stationPrompt } from '../dispatcher/prompts.js';
import type { AlertTarget } from '../notify/inbox.js';
import { projectHere } from './pause.js';
import { GIT_OFF } from '../git/off.js';

/** The pass's first fetch, in the project clone, with the Owner's credentials and no hook. */
export function fetchMain(cwd: string, env: NodeJS.ProcessEnv): void {
  const fetched = spawnSync('git', [...GIT_OFF, '-C', cwd, 'fetch', '-q', 'origin', 'main'], {
    env,
    encoding: 'utf8',
  });
  if (fetched.error !== undefined || fetched.status !== 0)
    throw new RefusedError(`cannot fetch main: ${fetched.stderr.trim() || 'git fetch failed'}`);
}

/**
 * The dispatcher's inputs for the project clone in `ctx.cwd`, and `close` to remove the
 * temporary key lists once the passes are done.
 */
export async function projectDispatch(
  ctx: CommandContext,
): Promise<{ context: DispatchContext; close: () => void; inbox: AlertTarget }> {
  // The installed factory read once, at the start of `factory dispatch` or `factory run` (T061).
  snapshotFactory();
  const project = await projectHere(ctx);
  fetchMain(ctx.cwd, ctx.env);
  const dir = mkdtempSync(join(tmpdir(), 'factory-keys-'));
  const keysFor = releaseKeysFor(ctx.env, dir);
  const out = ctx.io.stdout;
  // The records are where the local launcher keeps its sessions, so the evidence, the dispatcher
  // and the launcher read one home; without a local launcher no local session starts at all.
  const failures = { home: ctx.launchers.local?.home ?? project.home, factory: installedHash };
  const context: DispatchContext = {
    projectDir: ctx.cwd,
    keysFor,
    secondCopy: () => secondCopy(ctx.env, project.home),
    auditHistory: (_config, history) =>
      Promise.resolve(auditMain(ctx.cwd, 'origin/main', history, ctx.env)),
    gatherEvidence: gatherEvidence({
      ...{ projectDir: ctx.cwd, gh: { env: ctx.env } },
      factory: factorySource(ctx.env),
      failures,
    }),
    launchers: ctx.launchers,
    stationPrompt: (pin, facts) =>
      stationPrompt(pinnedRelease(factorySource(ctx.env), pin, ctx.env), facts),
    logEvent: (issue, event) => {
      out.write(`event #${String(issue)}: ${JSON.stringify(event)}\n`);
      return Promise.resolve();
    },
    now: ctx.now,
    failures,
    gh: { env: ctx.env },
  };
  const close = () => {
    rmSync(dir, { recursive: true, force: true });
  };
  return { context, close, inbox: { ...project, home: failures.home } };
}

/** What one pass did, for the Owner or the routine log. */
export function passLines(r: PassResult): string {
  const lines = [
    ...(r.halted === undefined ? [] : [`halted: ${r.halted}`]),
    ...r.moves.map((m) => `#${String(m.issue)} ${m.from} → ${m.to}: ${m.reason}`),
    ...r.skipped.map((s) => `#${String(s.issue)} not admitted: ${s.reason}`),
    ...(r.launched === undefined
      ? []
      : [
          `started ${r.launched.role} (station ${String(r.launched.station)}) for #${String(r.launched.issue)} on ${r.launched.branch}: ${r.launched.mode} session ${r.launched.sessionId}`,
        ]),
    ...(r.held ?? []).map((h) => `#${String(h.issue)} holds: ${h.reason}`),
    ...(r.refused === undefined ? [] : [`no session started: ${r.refused}`]),
    ...(r.failed === undefined ? [] : [r.failed]),
  ];
  return lines.map((l) => `${l}\n`).join('');
}

export async function dispatch(ctx: CommandContext): Promise<number> {
  if (ctx.options['attack-suite'] === true)
    throw new UsageError('--attack-suite is not in this build (slice 29c)');
  const { context, close } = await projectDispatch(ctx);
  try {
    const result = await dispatchOnce(context);
    ctx.io.stdout.write(passLines(result) || 'nothing to do\n');
  } finally {
    close();
  }
  return ExitCode.Ok;
}
