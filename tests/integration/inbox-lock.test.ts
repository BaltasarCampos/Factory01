// The inbox's lock (T030, T084): a dispatcher pass locks an inbox found unlocked, with one alert
// per unlock posted before the re-lock, and only a re-lock that fails halts the line.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { dispatchOnce } from '../../src/dispatcher/dispatch.js';
import { INBOX, REPO, setup } from '../helpers/branch.js';
import { calls, readState, seedState, type FakeIssue, type FakeRepo } from '../helpers/fake-gh.js';

vi.setConfig({ testTimeout: 60_000 });
afterEach(() => {
  vi.unstubAllEnvs();
});

function edit(change: (repo: FakeRepo, inbox: FakeIssue) => void): void {
  const state = readState();
  const repo = state.repos[REPO];
  const inbox = repo?.issues.find((i) => i.number === INBOX);
  if (repo === undefined || inbox === undefined) throw new Error('no inbox');
  change(repo, inbox);
  seedState(state);
}

const event = (kind: 'locked' | 'unlocked', at: string, login: string | null = 'agent') => ({
  event: kind,
  actor: login === null ? null : { login },
  created_at: at,
});

type Events = NonNullable<FakeIssue['lockEvents']>;

/** The item ready for its next session, and the inbox unlocked with these lock events. */
function unlocked(...lockEvents: Events) {
  const t = setup({ states: ['state:triaged'] });
  edit((_repo, inbox) => Object.assign(inbox, { locked: false, lockEvents }));
  const inbox = () => readState().repos[REPO]?.issues.find((i) => i.number === INBOX);
  return {
    ...t,
    locked: () => inbox()?.locked,
    alerts: () => (inbox()?.comments ?? []).map((c) => c.body),
    launched: () => t.local.launches.length,
  };
}

const LOCKED = event('locked', '2026-10-01T07:00:00Z', 'owner');
const UNLOCKED = event('unlocked', '2026-10-01T08:00:00Z');
const locks = () => calls().filter((c) => c[0] === 'issue' && c[1] === 'lock').length;
const alert = (urgency: string, text: string) =>
  expect.stringContaining(`urgency=${urgency} kind=inbox-unlocked -->\n\n${text}`) as unknown;

describe('the inbox lock', () => {
  it('leaves a locked inbox alone', async () => {
    const t = setup({ states: ['state:triaged'] });

    const result = await dispatchOnce(t.ctx);

    expect(result.halted).toBeUndefined();
    expect(locks()).toBe(0);
    expect(t.inbox()).toEqual([]);
  });

  it.each([
    [
      'an unlock, naming who and when',
      [LOCKED, UNLOCKED],
      'urgent',
      'the inbox #1 was unlocked at 2026-10-01T08:00:00Z by agent; the factory locks it again.',
    ],
    [
      'an unlock by a deleted account',
      [event('unlocked', '2026-10-01T08:00:00Z', null)],
      'urgent',
      'the inbox #1 was unlocked at 2026-10-01T08:00:00Z by a deleted account;',
    ],
    [
      'a lock with no unlock after it, by someone unknown',
      [UNLOCKED, event('locked', '2026-10-01T09:00:00Z')],
      'urgent',
      'the inbox #1 reads unlocked, though its timeline shows a lock at 2026-10-01T09:00:00Z and no unlock since, so who unlocked it is unknown;',
    ],
    [
      'an inbox never locked',
      [],
      'info',
      'the inbox #1 was not locked, and its timeline shows no lock, so the factory locks it',
    ],
  ])('locks it again after %s, and the line goes on', async (_name, events, urgency, text) => {
    const t = unlocked(...events);

    const result = await dispatchOnce(t.ctx);

    expect(result.halted).toBeUndefined();
    expect(t.locked()).toBe(true);
    expect(t.alerts()).toEqual([alert(urgency, text)]);
    expect(t.launched()).toBe(1);
    const made = calls().map((c) => c.slice(0, 2).join(' '));
    expect(made.indexOf('issue comment')).toBeLessThan(made.indexOf('issue lock'));
  });

  it('halts on a re-lock that fails, alerting once for the unlock and once for the failure', async () => {
    const t = unlocked(LOCKED, UNLOCKED);
    edit((repo) => (repo.lockFailure = 'HTTP 403: nope‮'));

    const first = await dispatchOnce(t.ctx);
    edit((repo) => (repo.lockFailure = 'HTTP 500: other words'));
    const second = await dispatchOnce(t.ctx);

    expect(first.halted).toMatch(
      /^line stopped: the inbox #1 could not be locked after the unlocked event of 2026-10-01T08:00:00Z; lock it yourself \(`gh issue lock 1 --repo /,
    );
    expect(first.halted).toContain('nope\\u{202e}');
    expect(second.halted).toContain('other words');
    expect(t.alerts()).toEqual([
      alert('urgent', 'the inbox #1 was unlocked at'),
      expect.stringMatching(
        /urgency=urgent kind=inbox-lock-failed -->\n\nline stopped: [^\n]* `factory dispatch` prints why it failed\n$/,
      ),
    ]);
    expect(t.launched()).toBe(0);

    edit((repo) => delete repo.lockFailure);
    expect((await dispatchOnce(t.ctx)).halted).toBeUndefined();
    expect(t.locked()).toBe(true);
    expect(t.alerts()).toHaveLength(2);
  });

  it('goes on with no failure alert when the inbox is locked between its read and the lock (T061 (150))', async () => {
    const t = unlocked(LOCKED, UNLOCKED);
    edit((repo) => (repo.afterLockRead = 'locked'));

    const result = await dispatchOnce(t.ctx);

    expect(result.halted).toBeUndefined();
    expect(t.locked()).toBe(true);
    // The race's own lock is on the timeline the alert reads; no failure alert follows it.
    expect(t.alerts()).toEqual([expect.stringContaining('urgency=urgent kind=inbox-unlocked -->')]);
    expect(t.launched()).toBe(1);
  });

  it('halts naming both errors when the read after a failed lock fails too (T061 (150))', async () => {
    const t = unlocked(LOCKED, UNLOCKED);
    edit((repo) =>
      Object.assign(repo, { lockFailure: 'HTTP 403: nope', afterLockRead: 'unreadable' }),
    );

    const result = await dispatchOnce(t.ctx);

    expect(result.halted).toMatch(
      /could not be locked .*: HTTP 403: nope; reading the lock again then failed too: .*locked is not a boolean/,
    );
    expect(t.alerts()).toEqual([
      alert('urgent', 'the inbox #1 was unlocked at'),
      expect.stringContaining('kind=inbox-lock-failed -->'),
    ]);
    expect(t.launched()).toBe(0);
  });

  it('halts with the failure alert, naming what to fix, when a never-locked inbox cannot be locked (T061 (151))', async () => {
    const t = unlocked();
    edit((repo) => (repo.lockFailure = 'HTTP 401: Bad credentials'));

    const result = await dispatchOnce(t.ctx);

    expect(result.halted).toContain(
      `line stopped: the inbox #1 could not be locked; lock it yourself (\`gh issue lock 1 --repo ${REPO}\`), or fix what stops the factory's gh, its login or the network, and the next pass goes on;`,
    );
    expect(t.alerts()).toEqual([
      alert('info', 'the inbox #1 was not locked'),
      expect.stringContaining('kind=inbox-lock-failed -->'),
    ]);
    expect(t.launched()).toBe(0);
  });

  it('stops the pass, locking nothing, when the timeline cannot be read (T061 (151))', async () => {
    const t = unlocked(UNLOCKED);
    edit((repo) => (repo.timelineFailure = 'HTTP 502: timeline down'));

    await expect(dispatchOnce(t.ctx)).rejects.toThrow(/timeline down/);

    const made = calls().map((c) => c.slice(0, 2).join(' '));
    expect(made).toContain(`api repos/${REPO}/issues/${String(INBOX)}`);
    expect(locks()).toBe(0);
    expect(t.locked()).toBe(false);
    expect(t.alerts()).toEqual([]);
    expect(t.launched()).toBe(0);
  });

  it('alerts again for another unlock', async () => {
    const t = unlocked(LOCKED, UNLOCKED);
    await dispatchOnce(t.ctx);
    edit((_repo, inbox) => {
      inbox.locked = false;
      inbox.lockEvents?.push(event('unlocked', '2026-10-02T08:00:00Z'));
    });

    await dispatchOnce(t.ctx);

    expect(t.locked()).toBe(true);
    expect(t.alerts()).toHaveLength(2);
  });

  it('locks a paused line’s inbox too', async () => {
    const t = unlocked(UNLOCKED);
    edit((_repo, inbox) => {
      inbox.labels.push('pause:line');
      inbox.events.push({
        event: 'labeled',
        label: { name: 'pause:line' },
        actor: { login: 'owner' },
        created_at: '2026-10-01T08:30:00Z',
      });
    });

    const result = await dispatchOnce(t.ctx);

    expect(result.halted).toBe('pause:line in effect');
    expect(t.locked()).toBe(true);
  });

  it('stops the pass on a lock state it cannot read, taking it for neither', async () => {
    const t = unlocked(UNLOCKED);
    edit((repo) => (repo.api[`repos/${REPO}/issues/${String(INBOX)}`] = { number: INBOX }));

    await expect(dispatchOnce(t.ctx)).rejects.toThrow(/locked is not a boolean/);

    expect(locks()).toBe(0);
    expect(t.alerts()).toEqual([]);
    expect(t.launched()).toBe(0);
  });
});
