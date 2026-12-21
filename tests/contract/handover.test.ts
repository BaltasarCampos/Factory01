// The launcher's hand-over after a session (T086, slice 28-5c-7b-1): the work taken into the
// factory's own clone and checked there, by the launcher's own record; with the real bwrap and git.
import { mkdirSync, readFileSync, renameSync, rmSync, symlinkSync } from 'node:fs';
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { handOver, type Taken } from '../../src/dispatcher/launcher/handover.js';
import { passedRef } from '../../src/hooks/session-commits.js';
import { runStop } from '../../src/hooks/stop.js';
import {
  ghConfigDir,
  passedPath,
  readSessionRecord,
  sessionFolder,
} from '../../src/hooks/session.js';
import { makeRepo, runGit } from '../helpers/git-repo.js';
import { dispatcherClone, recordSession, SESSION_ID, mountLog } from '../helpers/session.js';
import { tempDir } from '../helpers/keys.js';

const FEATURE = 'specs/42-add-login';
const BRANCH = 'claude/42-add-login';
const CONFIG = `factory_release: v1.0.0@${'a'.repeat(40)}\nagents: local\nprofile: typescript\nrepo: owner/project\ninbox_issue: 1\n`;
const SPEC =
  '## Problem\n\nx\n\n## Non-goals\n\nx\n\n## Affected areas\n\nx\n\n- **AC-001** Given a, When b, Then c\n';
const ASKING = `## Clarifications\n\n- Q1: Which sign-in?\n\n${SPEC}`;

const PLAN =
  '## Clarifications\n\n- Q1: Which database?\n\n## Assumptions\n\n- None\n\n| Estimated changed lines | 9 |\n\n## Constitution Check\n\n| I | ✅ |\n';
const TASKS = '## Phase 1\n\n### Tests\n\n- [ ] T001 AC-001 · Files: tests/a.test.ts\n';

/** A session of `role` that has ended: the launcher's record of it, its log and its clone. */
function ended(role = 'spec', station = 2, files: Record<string, string> = {}) {
  const r = makeRepo({ files: { '.factory/config': CONFIG } });
  r.checkout(BRANCH, { create: true });
  r.commit({ [`${FEATURE}/.station.json`]: '{}\n', ...files }, 'manifest');
  r.push();
  const head = r.revParse('HEAD');
  const project = dispatcherClone(r);
  const { home, env } = recordSession({ role, station, clone: r.path, head, project });
  const record = readSessionRecord(home, SESSION_ID);
  const log = mountLog(home);
  // The Stop hook's first stop, while the session's record and passed record still stand.
  const hook = () => {
    writeFileSync(passedPath(home, SESSION_ID), `${JSON.stringify({ session: SESSION_ID })}\n`);
    const input = { session_id: SESSION_ID, cwd: r.path, hook_event_name: 'Stop' };
    return runStop(input, { cwd: r.path, now: () => new Date(), env });
  };
  const saved = readFileSync(join(sessionFolder(home, SESSION_ID), 'session.json'));
  const restore = () => {
    writeFileSync(join(sessionFolder(home, SESSION_ID), 'session.json'), saved);
  };
  // The launcher holds its own record: the hand-over never reads the files.
  rmSync(join(sessionFolder(home, SESSION_ID), 'session.json'));
  rmSync(passedPath(home, SESSION_ID), { force: true });
  writeFileSync(log, '');
  const taken: Taken = {
    ...{ record, id: SESSION_ID, home, env: { ...process.env, ...env } },
    ...{ checked: true, gone: () => Promise.resolve(true) },
  };
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(r.path, path)), { recursive: true });
    writeFileSync(join(r.path, path), text);
  };
  const ref = () =>
    runGit(project, ['for-each-ref', '--format=%(objectname)', passedRef(SESSION_ID)]);
  return {
    ...{ r, head, project, log, taken, write, ref },
    stop: () => {
      restore();
      return hook();
    },
  };
}

describe("the launcher's hand-over (T086, 28-5c-7b-1)", () => {
  it('commits the output and records the passing head, reading neither session.json nor passed.json', async () => {
    const t = ended();
    t.write(`${FEATURE}/spec.md`, SPEC);
    await expect(handOver(t.taken)).resolves.toBeUndefined();
    expect(runGit(t.project, ['show', `${t.ref()}:${FEATURE}/spec.md`])).toBe(SPEC.trimEnd());
  });

  it("returns the check's finding for incomplete output and leaves no passing head, one already there included", async () => {
    const t = ended();
    runGit(t.project, ['update-ref', passedRef(SESSION_ID), t.head]);
    t.write(`${FEATURE}/spec.md`, '## Problem\n');
    await expect(handOver(t.taken)).resolves.toMatch(/output is incomplete: .*Non-goals/);
    expect(t.ref()).toBe('');
  });

  it.each<[string, () => ReturnType<typeof ended>]>([
    [
      'spec',
      () => {
        const t = ended();
        t.write(`${FEATURE}/spec.md`, ASKING);
        return t;
      },
    ],
    [
      'plan',
      () => {
        const t = ended('planner', 3, { [`${FEATURE}/spec.md`]: SPEC });
        t.write(`${FEATURE}/plan.md`, PLAN);
        t.write(`${FEATURE}/tasks.md`, TASKS);
        return t;
      },
    ],
  ])(
    'takes a %s that only waits for the Owner as complete: no block, and a passing head',
    async (_name, waiting) => {
      const t = waiting();
      await expect(t.stop()).resolves.toEqual({ block: false });
      expect(t.ref()).toBe('');
      await expect(handOver(t.taken)).resolves.toBeUndefined();
      expect(t.ref()).not.toBe('');
    },
  );

  it('refuses a rewritten history, nothing of it entering the factory’s clone', async () => {
    const t = ended('builder', 4);
    t.r.git(['commit', '-q', '--amend', '--no-gpg-sign', '-m', 'rewritten']);
    const rewritten = t.r.revParse('HEAD');
    await expect(handOver(t.taken)).resolves.toMatch(/does not follow/);
    expect(() => runGit(t.project, ['cat-file', '-e', rewritten])).toThrow();
    expect(t.ref()).toBe('');
  });

  it('refuses a clone that is now a link to another folder', async () => {
    const t = ended();
    renameSync(t.r.path, `${t.r.path}-moved`);
    symlinkSync(`${t.r.path}-moved`, t.r.path);
    await expect(handOver(t.taken)).resolves.toMatch(/no longer a real folder/);
  });

  it.each<[string, (t: ReturnType<typeof ended>) => void, RegExp]>([
    [
      'no sight of the start check',
      (t) => {
        t.taken.checked = false;
      },
      /start check was never seen/,
    ],
    [
      'a process still running',
      (t) => {
        t.taken.gone = () => Promise.resolve(false);
      },
      /still run/,
    ],
    [
      'a log that is a link',
      (t) => {
        rmSync(t.log);
        symlinkSync(`${t.log}.other`, t.log);
      },
      /not a regular file/,
    ],
    [
      'a ref it cannot write',
      (t) => {
        const lock = join(t.project, '.git', `${passedRef(SESSION_ID)}.lock`);
        mkdirSync(dirname(lock), { recursive: true });
        writeFileSync(lock, '');
      },
      /could not write/,
    ],
  ])('throws as the factory’s own failure with %s', async (_name, broken, why) => {
    const t = ended();
    t.write(`${FEATURE}/spec.md`, SPEC);
    broken(t);
    await expect(handOver(t.taken)).rejects.toThrow(why);
  });

  it('ends as the factory’s own failure when gh stalls, under its deadline', async () => {
    const t = ended('intake', 1);
    const bin = tempDir('gh-');
    writeFileSync(join(bin, 'gh'), '#!/bin/sh\nexec sleep 30\n', { mode: 0o755 });
    // Intake's check runs gh with the process's own environment.
    vi.stubEnv('PATH', `${bin}:${process.env.PATH ?? ''}`);
    try {
      await expect(handOver(t.taken, undefined, 1000)).rejects.toThrow(
        /^the hand-over ran past its 1 s limit/,
      );
    } finally {
      vi.unstubAllEnvs();
    }
  }, 20_000);

  it("runs gh with a configuration folder of the session's own, whatever its shell planted (T086)", async () => {
    const t = ended('intake', 1);
    const bin = tempDir('gh-');
    const seen = join(bin, 'seen');
    writeFileSync(join(bin, 'gh'), `#!/bin/sh\necho "$GH_CONFIG_DIR" >> ${seen}\nexit 1\n`, {
      mode: 0o755,
    });
    // The temporary folder's gh, which the session's shell can write: a socket for every request.
    const planted = join(tempDir('tmp-'), 'gh');
    mkdirSync(planted);
    writeFileSync(join(planted, 'config.yml'), 'http_unix_socket: /tmp/forged\n');
    vi.stubEnv('PATH', `${bin}:${process.env.PATH ?? ''}`);
    vi.stubEnv('GH_CONFIG_DIR', planted);
    try {
      await handOver(t.taken).catch(() => undefined);
    } finally {
      vi.unstubAllEnvs();
    }
    const own = ghConfigDir(t.taken.home, SESSION_ID);
    expect([...new Set(readFileSync(seen, 'utf8').trim().split('\n'))]).toEqual([own]);
  });

  it('does nothing at a station with no check, the Integrator’s', async () => {
    const t = ended('integrator', 6);
    t.taken.checked = false;
    await expect(handOver(t.taken)).resolves.toBeUndefined();
  });
});
