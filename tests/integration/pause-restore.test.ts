// A removed pause label (T095, T098, AC-076): a `pause:` label removed without a signed resume is
// put back by the next dispatcher pass, with one urgent alert per removal, and a signed resume,
// even one landing mid-pass, keeps it off.
import { chmodSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { newNonce, renderComment } from '../../src/approvals/record.js';
import { sign } from '../../src/approvals/sign.js';
import { dispatchOnce } from '../../src/dispatcher/dispatch.js';
import type { ApprovalRecord } from '../../src/model/types.js';
import { INBOX, owner, REPO, setup } from '../helpers/branch.js';
import { readState, seedState, type FakeRepo } from '../helpers/fake-gh.js';
import { tempDir } from '../helpers/keys.js';

vi.setConfig({ testTimeout: 60_000 });
afterEach(() => {
  vi.unstubAllEnvs();
});

function edit(change: (repo: FakeRepo) => void): void {
  const state = readState();
  const repo = state.repos[REPO];
  if (repo === undefined) throw new Error('no repo');
  change(repo);
  seedState(state);
}

const event = (kind: 'labeled' | 'unlabeled', name: string, at: string) => ({
  event: kind,
  label: { name },
  actor: { login: 'agent' },
  created_at: at,
});

/** The item ready for its next session, and `pause:<scope>` added at 08:00, removed at 08:30. */
function removed(scope = 'line') {
  const t = setup({ states: ['state:triaged'] });
  edit((repo) => {
    const inbox = repo.issues.find((i) => i.number === INBOX);
    inbox?.events.push(
      event('labeled', `pause:${scope}`, '2026-10-01T08:00:00Z'),
      event('unlabeled', `pause:${scope}`, '2026-10-01T08:30:00Z'),
    );
  });
  const inbox = () => readState().repos[REPO]?.issues.find((i) => i.number === INBOX);
  return {
    ...t,
    paused: () => inbox()?.labels ?? [],
    launched: () => t.local.launches.length,
  };
}

/** A comment holding the Owner's resume of the line, signed at 08:15. */
function resumed() {
  const record: ApprovalRecord = {
    ...{ repo: REPO, issue: INBOX, gate: 'resume', scope: 'line' },
    ...{ timestamp: '2026-10-01T08:15:00Z', nonce: newNonce() },
  };
  const body = renderComment(record, sign(record, owner.privateKey, { stdinIsTTY: true }));
  return { id: 7000, author: 'owner', body, createdAt: '2026-10-01T08:15:00Z' };
}

describe('a removed pause label (AC-076)', () => {
  it('stays off when the Owner’s resume lands between the pass reading the comments and the timeline', async () => {
    const t = removed();
    const comment = resumed();
    edit((repo) => (repo.landsAfterTimeline = { issue: INBOX, comment }));

    const result = await dispatchOnce(t.ctx);

    expect(result.halted).toBeUndefined();
    expect(t.paused()).toEqual([]);
    expect(t.inbox()).toEqual([comment]);
    expect(t.launched()).toBe(1);
  });

  it('AC-076: is put back with one urgent alert naming the removal and the way out', async () => {
    const t = removed();

    const result = await dispatchOnce(t.ctx);

    expect(result.halted).toBe('pause:line in effect');
    expect(t.paused()).toEqual(['pause:line']);
    expect(t.launched()).toBe(0);
    expect(t.inbox().map((c) => c.body)).toEqual([
      expect.stringMatching(
        /urgency=urgent kind=pause-removed -->\n\npause:line was removed from the inbox #1 at 2026-10-01T08:30:00Z by agent without a signed resume, so the factory puts it back; only `factory resume` lifts the pause/,
      ),
    ]);
  });

  it('stays quiet while the label is back, and alerts again for a second removal', async () => {
    const t = removed();
    await dispatchOnce(t.ctx);
    await dispatchOnce(t.ctx);
    expect(t.inbox()).toHaveLength(1);
    edit((repo) => {
      const inbox = repo.issues.find((i) => i.number === INBOX);
      if (inbox === undefined) return;
      inbox.labels = [];
      inbox.events.push(event('unlabeled', 'pause:line', '2026-10-01T09:30:00Z'));
    });

    await dispatchOnce(t.ctx);

    expect(t.paused()).toEqual(['pause:line']);
    expect(t.inbox()).toHaveLength(2);
    expect(t.inbox()[1]?.body).toContain('at 2026-10-01T09:30:00Z');
  });

  it('of one station is put back, naming its resume, and the rest of the line goes on', async () => {
    const t = removed('release');

    const result = await dispatchOnce(t.ctx);

    expect(result.halted).toBeUndefined();
    expect(t.paused()).toEqual(['pause:release']);
    expect(t.launched()).toBe(1);
    expect(t.inbox()[0]?.body).toContain('only `factory resume release` lifts the pause');
  });

  it('is left off after a signed resume', async () => {
    const t = removed();
    const comment = resumed();
    edit((repo) => repo.issues.find((i) => i.number === INBOX)?.comments.push(comment));

    await dispatchOnce(t.ctx);

    expect(t.paused()).toEqual([]);
    expect(t.inbox()).toEqual([comment]);
  });

  it('that cannot be added stops the pass, and the next one adds it without a second alert', async () => {
    const t = removed();
    const labels = readState().repos[REPO]?.labels ?? [];
    edit((repo) => (repo.labels = repo.labels.filter((l) => l.name !== 'pause:line')));

    await expect(dispatchOnce(t.ctx)).rejects.toThrow(/pause:line/);
    expect(t.paused()).toEqual([]);
    // The alert names the way to keep the pause and let the passes go on (T061 (148)).
    expect(t.inbox()[0]?.body).toContain(
      `If the label is gone from the repository itself, every pass stops here until it is created again, which keeps the pause: \`gh label create pause:line --repo ${REPO}\``,
    );
    expect(t.launched()).toBe(0);
    edit((repo) => (repo.labels = labels));
    await dispatchOnce(t.ctx);

    expect(t.paused()).toEqual(['pause:line']);
    expect(t.inbox()).toHaveLength(1);
  });

  it('is not put back, and nothing launches, when ssh-keygen is killed on the resume', async () => {
    const t = removed();
    const comment = resumed();
    edit((repo) => repo.issues.find((i) => i.number === INBOX)?.comments.push(comment));
    // Only record verification dies; git's own signature checks reach the real tool.
    const real = execFileSync('/bin/sh', ['-c', 'command -v ssh-keygen']).toString().trim();
    const bin = tempDir('factory-fake-bin-');
    const script = join(bin, 'ssh-keygen');
    writeFileSync(
      script,
      // It reads the record first: killed unread, the write can fail with EPIPE before the signal.
      `#!/bin/sh\ncase "$*" in *factory-approve*) while read -r _; do :; done; kill -9 $$ ;; esac\nexec ${real} "$@"\n`,
    );
    chmodSync(script, 0o755);
    vi.stubEnv('PATH', `${bin}${delimiter}${process.env.PATH ?? ''}`);

    await expect(dispatchOnce(t.ctx)).rejects.toThrow(/cannot run ssh-keygen: killed/);

    expect(t.paused()).toEqual([]);
    expect(t.inbox()).toEqual([comment]);
    expect(t.launched()).toBe(0);
  });
});
