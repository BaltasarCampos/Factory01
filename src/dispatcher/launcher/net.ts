// The box's own network (T061 (122), slice 28-5c-7d-1; Owner decision 2026-12-21): the box is
// started in a network namespace of its own, its command waiting behind a gate on fd 4, and the
// launcher then attaches pasta to the namespace of the child bwrap reports on fd 3, with the CI
// sandbox's own `pastaArgs`: no port forwarded either way, `--no-map-gw`, and DNS only through
// `DNS_FORWARD`. Only once pasta is ready does the gate open. bwrap stays the leader of the box's
// process group, so `group.json` and the signal rules are as they were; pasta is the launcher's
// own child, dies with it (`setpriv --pdeathsig`), and is stopped, with its folder, by `stop`.
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { GATE, pastaArgs } from '../../ci/network.js';

/** How long pasta has to set up the box's network before the session is refused. */
const READY_MS = 10_000;

/** bwrap's info fd and the gate, which end the box's arguments before the command. */
export const GATED = ['--info-fd', '3', '--', ...GATE];

export interface Attached {
  /** Settles once pasta is ready and the gate is open; rejects, never opening it, when it fails. */
  ready: Promise<void>;
  /** Stops pasta and removes its folder: every path the session ends by calls it. */
  stop: () => void;
}

/** The sandbox's PID from bwrap's info fd, or why there is none. */
async function childPid(bwrap: ChildProcess): Promise<number> {
  const fd = bwrap.stdio[3] as Readable;
  let info = '';
  for await (const chunk of fd) {
    info += String(chunk);
    if (info.includes('}')) break;
  }
  const pid = (JSON.parse(info || 'null') as { 'child-pid'?: unknown } | null)?.['child-pid'];
  if (typeof pid !== 'number') throw new Error('bwrap ended before its network could be attached');
  return pid;
}

/** Attaches pasta to `bwrap`'s sandbox, then opens the gate. */
export function attachPasta(bwrap: ChildProcess, readyMs = READY_MS): Attached {
  const dir = mkdtempSync(join(tmpdir(), 'factory-pasta-'));
  let pasta: ChildProcess | undefined;
  const stop = () => {
    // In the foreground pasta does not stop on SIGTERM.
    pasta?.kill('SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  };
  const ready = (async () => {
    const pid = await childPid(bwrap);
    const pidFile = join(dir, 'pasta.pid');
    const args = ['--pdeathsig', 'KILL', '--', 'pasta', ...pastaArgs(undefined, pidFile)];
    pasta = spawn('setpriv', [...args, String(pid)], { stdio: ['ignore', 'ignore', 'pipe'] });
    let said = '';
    pasta.stderr?.on('data', (d: Buffer) => (said += d.toString()));
    const own = pasta;
    own.on('error', (err) => (said += err.message));
    for (let waited = 0; waited < readyMs; waited += 20) {
      try {
        if (readFileSync(pidFile, 'utf8').trim() === String(own.pid)) {
          (bwrap.stdio[4] as Writable).end('go\n');
          return;
        }
      } catch {
        // Not written yet.
      }
      if (own.exitCode !== null || own.signalCode !== null) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error(
      `pasta did not give the box its network: ${said.trim() || 'not ready in time'}`,
    );
  })();
  return { ready, stop };
}
