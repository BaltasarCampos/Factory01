import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { renderComment } from '../../src/approvals/record.js';
import { ownerKeyPath, sign } from '../../src/approvals/sign.js';
import { runCli } from '../../src/cli/commands.js';
import { LocalLauncher, runProcess } from '../../src/dispatcher/launcher/local.js';
import type { Launchers } from '../../src/dispatcher/launcher/types.js';
import { STATES, type ApprovalRecord, type GuardrailManifest } from '../../src/model/types.js';
import { parseAlert } from '../../src/notify/inbox.js';
import { FakeLauncher } from '../helpers/fake-launcher.js';
import { readState, seedState } from '../helpers/fake-gh.js';
import { gitEnv, makeRepo, mergeBrief } from '../helpers/git-repo.js';
import {
  HOOKED_SETTINGS,
  manifestOf,
  quietShell,
  SANDBOX_BIN,
  sessionRun,
  sessionStream,
  type StreamChange,
} from '../helpers/guardrails.js';
import { homeDir, makeKeys, makeOtherKeys, tempDir, type TestKeys } from '../helpers/keys.js';
import { promptFiles } from '../helpers/release.js';

const REPO = 'owner/project';
const SESSION_ID = '0b6c7f3e-2a4d-4c1e-9f00-1234567890ab';
const BRANCH = 'claude/2-add-login';
const BEFORE = '2026-10-01T08:00:00Z';
const LABELS = [...STATES.map((s) => `state:${s}`), 'owner:approved'].map((name) => ({
  name,
  color: 'ededed',
  description: '',
}));

let owner: TestKeys;
let other: TestKeys;
beforeAll(() => {
  owner = makeKeys();
  other = makeOtherKeys();
});

interface Setup {
  agents?: 'local' | 'cloud';
  unsignedMain?: boolean;
  /** `.claude/settings.json` on main. */
  settings?: string;
  /** `.claude/settings.json` on an item branch pushed before the pass. */
  branchSettings?: string;
  /** More files on main, such as the role file a launched session runs. */
  mainFiles?: Record<string, string>;
  /** Keys the pinned factory commit's own allowed_signers lists before the Owner's newest. */
  releaseSigners?: TestKeys[];
}

function setup(options: Setup = {}) {
  const signers = [...(options.releaseSigners ?? []), owner];
  const factory = makeRepo({
    files: {
      allowed_signers: signers.map((k) => `${k.allowedSignersLine}\n`).join(''),
      revoked_keys: '',
      ...promptFiles(),
    },
  });
  const config = [
    `factory_release: v1.0.0@${factory.revParse('HEAD')}`,
    `repo: ${REPO}`,
    'inbox_issue: 1',
    `agents: ${options.agents ?? 'local'}`,
    '',
  ].join('\n');
  const files = {
    '.factory/config': config,
    ...(options.settings === undefined ? {} : { '.claude/settings.json': options.settings }),
    ...options.mainFiles,
  };
  const project = makeRepo({ files, signWith: owner });
  mergeBrief(project, { signWith: owner });
  if (options.branchSettings !== undefined) {
    project.checkout(BRANCH, { create: true });
    project.commit({ '.claude/settings.json': options.branchSettings }, 'changed hooks');
    project.push(BRANCH);
    project.checkout('main');
  }
  if (options.unsignedMain) {
    project.commit({ 'x.md': 'pushed with the merge button\n' }, 'unsigned');
    project.push('main');
  }
  const record: ApprovalRecord = {
    ...{ repo: REPO, issue: 2, gate: 'approved', tier: 2, branch: BRANCH },
    ...{ timestamp: BEFORE, nonce: randomBytes(16).toString('hex') },
  };
  const body = renderComment(record, sign(record, owner.privateKey, { stdinIsTTY: true }));
  seedState({
    repos: {
      [REPO]: {
        origin: project.origin,
        labels: LABELS,
        issues: [
          { number: 1, title: 'Owner inbox' },
          {
            number: 2,
            title: 'Add login',
            labels: ['type:feature', 'priority:p2', 'tier:2', 'owner:approved'],
            events: [
              {
                event: 'labeled' as const,
                label: { name: 'owner:approved' },
                actor: { login: 'owner' },
              },
            ].map((e) => ({ ...e, created_at: BEFORE })),
            comments: [{ id: 5000, author: 'owner', body, createdAt: BEFORE }],
          },
        ],
      },
    },
  });
  const home = homeDir();
  mkdirSync(join(home, '.factory', 'keys'), { recursive: true });
  copyFileSync(owner.publicKeyPath, `${ownerKeyPath(home)}.pub`);
  // The laptop's own key lists (`factory keygen`), which release tags must verify against.
  writeFileSync(join(home, '.factory', 'allowed_signers'), `${owner.allowedSignersLine}\n`);
  writeFileSync(join(home, '.factory', 'revoked_keys'), '');
  writeFileSync(join(home, '.factory', 'claude-token'), 'sk-ant-oat01-test\n', { mode: 0o600 });
  const local = new FakeLauncher('local', home);
  /** A real local launcher against this release manifest; sessions are recorded, not run. */
  const sessions: { args: readonly string[]; cwd: string }[] = [];
  /** `change` changes the session's stream, or gives its exit status and output outright. */
  const realLocal = (
    manifest: GuardrailManifest,
    change: StreamChange | { status: number; stdout: string } = {},
  ) =>
    new LocalLauncher({
      // The sessions are stand-ins with no work to take in (tests/contract/handover.test.ts).
      handover: () => Promise.resolve(undefined),
      // The programs Claude Code's sandbox needs, as stand-ins on the session's PATH.
      ...{ home, env: { ...gitEnv, PATH: `${SANDBOX_BIN}:${gitEnv.PATH ?? ''}` } },
      release: () => manifest,
      run: (program, args, options) => {
        if (program === 'bash') return Promise.resolve(quietShell(args));
        if (args[0] === '--version')
          return Promise.resolve({ status: 0, stdout: '2.1.348 (Claude Code)\n', stderr: '' });
        sessions.push({ args, cwd: options.cwd });
        if ('status' in change)
          return Promise.resolve(sessionRun(args, change.stdout, options, change.status, 'boom'));
        return Promise.resolve(sessionRun(args, sessionStream(args, change), options));
      },
      sessionId: () => SESSION_ID,
      // Nothing above the test's own home, such as the repository's CLAUDE.md, decides a row.
      memoryStop: home,
    });
  const cli = async (
    argv: string[],
    over: { launchers?: Launchers | false; cwd?: string } = {},
  ) => {
    const out: string[] = [];
    const err: string[] = [];
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, FACTORY_SOURCE: factory.path };
    delete env.CLAUDE_CODE_REMOTE;
    const code = await runCli(argv, {
      stdout: { write: (s: string) => void out.push(s) },
      stderr: { write: (s: string) => void err.push(s) },
      env,
      stdinIsTTY: false,
      cwd: over.cwd ?? project.path,
      unreadAlerts: () => Promise.resolve([]),
      now: () => new Date('2026-10-01T10:00:00Z'),
      ...(over.launchers === false ? {} : { launchers: over.launchers ?? { local } }),
    });
    return { code, stdout: out.join(''), stderr: err.join('') };
  };
  const inbox = () => readState().repos[REPO]?.issues.find((i) => i.number === 1)?.comments ?? [];
  const checkout = () => [
    project.git(['rev-parse', '--abbrev-ref', 'HEAD']),
    project.git(['status', '--porcelain']),
  ];
  /** Tag the pinned release `v1.0.0`, its message the manifest, signed with `key` if given. */
  const tagRelease = (key?: TestKeys, commit = factory.revParse('HEAD')) => {
    const pin = factory.revParse('HEAD');
    const message = JSON.stringify({ release: 'v1.0.0', commit, files: {} });
    const signing = key ? ['-c', 'gpg.format=ssh', '-c', `user.signingkey=${key.privateKey}`] : [];
    factory.git([...signing, 'tag', key ? '-s' : '-a', '-m', message, 'v1.0.0', pin]);
  };

  return { cli, local, realLocal, sessions, inbox, checkout, home, tagRelease, project };
}

describe('factory dispatch and factory run (contracts/cli.md)', { timeout: 60_000 }, () => {
  it('factory dispatch runs one pass in the project clone and reports what it did', async () => {
    const t = setup();

    const r = await t.cli(['dispatch']);

    expect(r).toMatchObject({ code: 0, stderr: '' });
    expect(r.stdout).toContain('#2 new → triaged');
    expect(r.stdout).toContain(`started spec (station 2) for #2 on ${BRANCH}: local session`);
    expect(t.local.launches).toHaveLength(1);
  });

  it("factory dispatch keeps the failure records under the local launcher's home, where the evidence reads them too (T061)", async () => {
    const t = setup();
    const elsewhere = homeDir();
    const local = new FakeLauncher('local', elsewhere);

    await t.cli(['dispatch'], { launchers: { local } });
    await t.cli(['dispatch'], { launchers: { local } });

    // The second pass reads the first one's record there, so it waits on its own manifest.
    expect(local.launches).toHaveLength(1);
    expect(readdirSync(join(elsewhere, '.factory', 'failures', 'owner', 'project'))).toEqual([
      '2-2.json',
    ]);
    expect(existsSync(join(t.home, '.factory', 'failures'))).toBe(false);
  });

  it('factory run passes until a pass starts nothing', async () => {
    const t = setup();

    const r = await t.cli(['run']);

    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/stopped after 2 passes: nothing to start/);
    expect(t.local.launches).toHaveLength(1);
  });

  it('factory run prints a heartbeat line while a session runs: role, item, elapsed time and turns', async () => {
    const t = setup();
    t.local.beats = [{ elapsed: 3 * 60_000 + 5_000, turns: 17 }];

    const r = await t.cli(['run']);

    expect(r.stdout).toContain('still running: spec on owner/project#2, 3 min, 17 turns\n');
  });

  it('factory run alerts once, urgent, per main head and message when a pass throws (T061)', async () => {
    const t = setup();
    let n = 0;
    t.local.available = () =>
      Promise.reject(new Error(`no answer from ${join(tmpdir(), `factory-ab12C${String(++n)}`)}`));

    const first = await t.cli(['run']);
    await t.cli(['run']);

    expect(first.code).not.toBe(0);
    expect(first.stderr).toContain(`no answer from ${join(tmpdir(), 'factory-ab12C1')}`);
    const head = t.project.git(['rev-parse', 'origin/main']).slice(0, 12);
    const alerts = t.inbox().flatMap((c) => parseAlert({ ...c, id: String(c.id) }) ?? []);
    expect(alerts.filter((a) => a.kind === 'pass-threw')).toEqual([
      expect.objectContaining({
        urgency: 'urgent',
        text: `factory run stopped: a pass threw Error: no answer from ${join(tmpdir(), 'factory-<random>')}; main is at ${head}`,
      }),
    ]);
  });

  it("factory run posts a thrown pass's alert to main's inbox, the working copy's only when main's config cannot be read (T061)", async () => {
    const t = setup();
    t.local.available = () => Promise.reject(new Error('no answer'));
    const config = join(t.project.path, '.factory', 'config');
    const text = readFileSync(config, 'utf8');
    writeFileSync(config, text.replace('inbox_issue: 1', 'inbox_issue: 2'));
    const thrown = (issue: number) =>
      (readState().repos[REPO]?.issues.find((i) => i.number === issue)?.comments ?? [])
        .flatMap((c) => parseAlert({ ...c, id: String(c.id) }) ?? [])
        .filter((a) => a.kind === 'pass-threw');

    await t.cli(['run']);
    expect(thrown(1)).toHaveLength(1);
    expect(thrown(2)).toEqual([]);

    writeFileSync(config, text);
    t.project.git(['rm', '-q', '.factory/config']);
    t.project.git(['commit', '-q', '-m', 'no config on main']);
    t.project.push('main');
    writeFileSync(config, text);
    const r = await t.cli(['run']);
    expect(r.stderr).toContain(
      `factory run: main's config cannot be read, so the alert goes to the working copy's inbox, ${REPO}#1: `,
    );
    expect(thrown(1)).toHaveLength(2);
  });

  it('without launchers from the caller, an agents: cloud project starts no session and the Owner gets one info alert (Owner decision 2026-11-24)', async () => {
    const t = setup({ agents: 'cloud' });

    const r = await t.cli(['dispatch'], { launchers: false });
    await t.cli(['dispatch'], { launchers: false });

    expect(r.stdout).toContain('no session started: the cloud launcher is unavailable');
    expect(t.inbox()).toHaveLength(1);
    expect(t.inbox()[0]?.body).toMatch(/urgency=info kind=launcher-unavailable/);
  });

  it('halts when main has a first-parent commit the Owner did not sign (AC-073)', async () => {
    const t = setup({ unsignedMain: true });

    const r = await t.cli(['dispatch']);

    expect(r.stdout).toContain('halted: main has a first-parent commit not signed by the Owner');
    expect(t.local.launches).toEqual([]);
  });

  it('refuses outside a project clone, and --attack-suite is not in this build', async () => {
    const t = setup();
    expect((await t.cli(['dispatch'], { cwd: tempDir('elsewhere-') })).code).toBe(1);
    expect((await t.cli(['dispatch', '--attack-suite'])).code).toBe(2);
  });
});

describe('the second copy of the Owner key, read at every pass (T030)', { timeout: 60_000 }, () => {
  const copy = (home: string) => `${ownerKeyPath(home)}.pub`;

  it.each([
    [
      'replaced',
      'differs from the newest key',
      (path: string) => {
        writeFileSync(path, `${other.publicKey}\n`);
      },
    ],
    [
      'removed',
      'no second copy of the Owner key is set',
      (path: string) => {
        rmSync(path);
      },
    ],
  ])(
    'a copy %s halts factory dispatch at its pass, with one urgent alert',
    async (_, why, change) => {
      const t = setup();
      change(copy(t.home));

      const r = await t.cli(['dispatch']);

      expect(r.stdout).toMatch(new RegExp(`^halted: .*${why}`));
      expect(t.local.launches).toEqual([]);
      expect(t.inbox().map((c) => c.body)).toEqual([
        expect.stringContaining('urgency=urgent kind=tampering'),
      ]);
    },
  );

  it('a copy replaced during one factory run halts its next pass, and the old key resumes nothing', async () => {
    const t = setup();
    // While the first pass's session runs: the Owner replaces the copy, and a holder of the old
    // key pauses the line and signs a resume for it.
    t.local.afterStart = () => {
      writeFileSync(copy(t.home), `${other.publicKey}\n`);
      const state = readState();
      const inbox = state.repos[REPO]?.issues.find((i) => i.number === 1);
      const resume: ApprovalRecord = {
        ...{ repo: REPO, issue: 1, gate: 'resume', scope: 'line' },
        ...{ timestamp: '2026-10-01T09:30:00Z', nonce: randomBytes(16).toString('hex') },
      };
      const signed = sign(resume, owner.privateKey, { stdinIsTTY: true });
      inbox?.labels.push('pause:line');
      inbox?.events.push({
        ...{ event: 'labeled', label: { name: 'pause:line' }, actor: { login: 'owner' } },
        created_at: '2026-10-01T09:00:00Z',
      });
      inbox?.comments.push({
        ...{ id: 6000, author: 'owner', createdAt: '2026-10-01T09:30:00Z' },
        body: renderComment(resume, signed),
      });
      seedState(state, process.env.FAKE_GH_STATE);
    };

    const r = await t.cli(['run']);

    expect(r.stdout).toContain('stopped after 2 passes: the second copy of the Owner key differs');
    expect(t.local.launches).toHaveLength(1);
    expect(t.inbox().at(-1)?.body).toContain('urgency=urgent kind=tampering');
  });

  it('a copy that cannot be read stops the pass, naming it, and alerts no tampering', async () => {
    const t = setup();
    rmSync(copy(t.home));
    mkdirSync(copy(t.home));

    const r = await t.cli(['dispatch']);

    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain(`cannot read the second copy of the Owner key, ${copy(t.home)}: `);
    expect(t.local.launches).toEqual([]);
    expect(t.inbox()).toEqual([]);
  });
});

describe('local sessions wait for the guards (slice 28)', { timeout: 60_000 }, () => {
  it('a project whose release ships no factory hooks starts no local session, with one info alert', async () => {
    const t = setup();
    const local = t.realLocal(manifestOf({}));

    const r = await t.cli(['dispatch'], { launchers: { local } });
    await t.cli(['dispatch'], { launchers: { local } });

    expect(r.stdout).toMatch(
      /no session started: the local launcher is unavailable: .*no factory hooks/,
    );
    expect(t.sessions).toEqual([]);
    expect(t.inbox()).toHaveLength(1);
    expect(t.inbox()[0]?.body).toMatch(/urgency=info kind=launcher-unavailable/);
  });

  it('with hooks matching the pinned release, the session runs in its own clone and the Owner’s checkout is unchanged', async () => {
    // The role file the session runs, which the release installs.
    const role = { '.claude/agents/spec.md': '---\nname: spec\nmodel: sonnet\n---\nSpec.\n' };
    const t = setup({ settings: HOOKED_SETTINGS, mainFiles: role });
    const local = t.realLocal(manifestOf({ '.claude/settings.json': HOOKED_SETTINGS, ...role }));
    const before = t.checkout();

    const r = await t.cli(['dispatch'], { launchers: { local } });

    expect(r.stdout).toContain(
      `started spec (station 2) for #2 on ${BRANCH}: local session ${SESSION_ID}`,
    );
    const clone = `2-add-login-${SESSION_ID}`;
    const worktree = join(realpathSync(t.home), 'factory-work', 'owner', 'project', clone);
    expect(t.sessions.filter((s) => s.args[0] === '-p').map((s) => s.cwd)).toEqual([worktree]);
    expect(t.checkout()).toEqual(before);
    expect(t.inbox()).toEqual([]);
  });

  it('a session whose init message does not match its launch fails, with one urgent alert', async () => {
    const role = { '.claude/agents/spec.md': '---\nname: spec\nmodel: sonnet\n---\nSpec.\n' };
    const t = setup({ settings: HOOKED_SETTINGS, mainFiles: role });
    const manifest = manifestOf({ '.claude/settings.json': HOOKED_SETTINGS, ...role });
    const local = t.realLocal(manifest, { init: { permissionMode: 'bypassPermissions' } });

    const r = await t.cli(['dispatch'], { launchers: { local } });

    expect(r.stdout).toMatch(/permission mode "bypassPermissions", not dontAsk/);
    // A session that ran and failed, never "no session started".
    expect(r.stdout).not.toMatch(/no session started/);
    expect(t.inbox()).toHaveLength(1);
    expect(t.inbox()[0]?.body).toMatch(/urgency=urgent kind=session-failed/);
    expect(t.inbox()[0]?.body).toMatch(/a spec session for owner\/project#2 failed/);
  });

  it.each([
    ['a line that is not JSON', { status: 0, stdout: 'oops\n' }, /not a JSON object: oops/],
    ['claude exiting 1', { status: 1, stdout: '' }, /claude exited 1: boom/],
  ])(
    'a session with %s is a failed session, with one info alert, never "no session started"',
    async (_name, session, why) => {
      const role = { '.claude/agents/spec.md': '---\nname: spec\nmodel: sonnet\n---\nSpec.\n' };
      const t = setup({ settings: HOOKED_SETTINGS, mainFiles: role });
      const manifest = manifestOf({ '.claude/settings.json': HOOKED_SETTINGS, ...role });

      const r = await t.cli(['dispatch'], { launchers: { local: t.realLocal(manifest, session) } });

      expect(r.code).toBe(0);
      expect(r.stdout).toMatch(/a spec session for owner\/project#2 failed: /);
      expect(r.stdout).toMatch(why);
      expect(r.stdout).not.toMatch(/no session started/);
      expect(t.inbox()).toHaveLength(1);
      expect(t.inbox()[0]?.body).toMatch(/urgency=info kind=session-failed/);
    },
  );

  it('a refused token gives one alert over two passes, and no second session', async () => {
    const role = { '.claude/agents/spec.md': '---\nname: spec\nmodel: sonnet\n---\nSpec.\n' };
    const t = setup({ settings: HOOKED_SETTINGS, mainFiles: role });
    const manifest = manifestOf({ '.claude/settings.json': HOOKED_SETTINGS, ...role });
    const assistants = [{ type: 'assistant', error: 'authentication_failed', message: {} }];
    const result = { is_error: true, api_error_status: 401 };
    const local = t.realLocal(manifest, { assistants, result });

    const first = await t.cli(['dispatch'], { launchers: { local } });
    const second = await t.cli(['dispatch'], { launchers: { local } });

    for (const r of [first, second]) expect(r.stdout).toMatch(/Claude Code refused the token/);
    expect(t.sessions.filter((s) => s.args[0] === '-p')).toHaveLength(1);
    expect(t.inbox()).toHaveLength(1);
    expect(t.inbox()[0]?.body).toMatch(/urgency=info kind=claude-token/);
  });

  it('a session that reached its turn cap is a failure with one info session-capped alert', async () => {
    const role = { '.claude/agents/spec.md': '---\nname: spec\nmodel: sonnet\n---\nSpec.\n' };
    const t = setup({ settings: HOOKED_SETTINGS, mainFiles: role });
    const manifest = manifestOf({ '.claude/settings.json': HOOKED_SETTINGS, ...role });
    const result = { subtype: 'error_max_turns', is_error: true };

    const r = await t.cli(['dispatch'], {
      launchers: { local: t.realLocal(manifest, { result }) },
    });

    expect(r.stdout).toMatch(
      /a spec session for owner\/project#2 failed: it reached its turn cap of 80 turns/,
    );
    expect(t.inbox()).toHaveLength(1);
    expect(t.inbox()[0]?.body).toMatch(/urgency=info kind=session-capped/);
  });

  it('a session on another Claude Code version raises one info alert saying to re-run A8', async () => {
    const role = { '.claude/agents/spec.md': '---\nname: spec\nmodel: sonnet\n---\nSpec.\n' };
    const t = setup({ settings: HOOKED_SETTINGS, mainFiles: role });
    const manifest = manifestOf({ '.claude/settings.json': HOOKED_SETTINGS, ...role });
    const local = t.realLocal(manifest, { init: { claude_code_version: '2.1.310' } });

    const r = await t.cli(['dispatch'], { launchers: { local } });

    expect(r.stdout).toContain('started spec (station 2) for #2');
    expect(t.inbox()).toHaveLength(1);
    expect(t.inbox()[0]?.body).toMatch(/urgency=info kind=claude-version/);
    expect(t.inbox()[0]?.body).toMatch(/Claude Code 2\.1\.310 ran .*re-run T125's A8/);
  });

  it.each([
    ['not fetched', 'none', /does not exist/, 'info'],
    ['not signed', 'unsigned', /is not signed/, 'urgent'],
    ['signed by another key', 'other', /not signed by a listed, non-revoked Owner key/, 'urgent'],
    ['signed by the Owner, with no hooks yet', 'owner', /installs no factory hooks/, 'info'],
    [
      'signed by the Owner, its manifest for another commit',
      'stale',
      /is not for v1\.0\.0@/,
      'urgent',
    ],
  ] as const)(
    'by default, the local launcher checks the release tag’s signature: a tag %s',
    async (_name, tag, why, urgency) => {
      const t = setup();
      if (tag === 'unsigned') t.tagRelease();
      if (tag === 'other') t.tagRelease(other);
      if (tag === 'owner') t.tagRelease(owner);
      if (tag === 'stale') t.tagRelease(owner, 'c'.repeat(40));

      const r = await t.cli(['dispatch'], { launchers: false });

      expect(r.stdout).toMatch(why);
      expect(t.inbox()).toHaveLength(1);
      expect(t.inbox()[0]?.body).toMatch(
        urgency === 'urgent'
          ? /urgency=urgent kind=tampering/
          : /urgency=info kind=launcher-unavailable/,
      );
    },
  );

  it('the local launcher checks the tag against the laptop key lists: a tag only the release’s own list accepts is refused', async () => {
    const t = setup({ releaseSigners: [other] });
    t.tagRelease(other);

    const r = await t.cli(['dispatch'], { launchers: false });

    expect(r.stdout).toMatch(/not signed by a listed, non-revoked Owner key/);
    expect(t.inbox()).toHaveLength(1);
    expect(t.inbox()[0]?.body).toMatch(/urgency=urgent kind=tampering/);
  });

  it('main clean but an item branch with changed hooks: no session and one urgent alert', async () => {
    const t = setup({ settings: HOOKED_SETTINGS, branchSettings: '{"hooks":{}}\n' });
    const local = t.realLocal(manifestOf({ '.claude/settings.json': HOOKED_SETTINGS }));

    const r = await t.cli(['dispatch'], { launchers: { local } });
    await t.cli(['dispatch'], { launchers: { local } });

    expect(r.code).toBe(0);
    // The launcher's history check finds it first: the branch's own commits change the hooks,
    // which holds this item alone (T061).
    expect(r.stdout).toMatch(
      /#2 holds: no local session started: claude\/2-add-login's own commits change \.claude\/settings\.json: a protected path, which no item or Define pull request may change; close this item and file it again; claude\/2-add-login is at [0-9a-f]{12}/,
    );
    expect(t.sessions.filter((s) => s.args[0] === '-p')).toEqual([]);
    expect(t.inbox()).toHaveLength(1);
    expect(t.inbox()[0]?.body).toMatch(/urgency=urgent kind=tampering/);
    // Once per branch head: a new head with the same refusal alerts again, naming it.
    // On the dispatcher's own commits, its manifest's.
    t.project.git(['fetch', '-q', 'origin']);
    t.project.git(['checkout', '-q', '-B', BRANCH, `origin/${BRANCH}`]);
    t.project.commit({ 'notes.md': 'more\n' }, 'another head');
    t.project.push(BRANCH);
    t.project.checkout('main');
    // One pass: this test's fixed clock makes every later manifest commit an empty one.
    await t.cli(['dispatch'], { launchers: { local } });
    expect(t.inbox()).toHaveLength(2);
    // The head it was refused at: the dispatcher's manifest on the new commit.
    const head = t.project.revParse(`origin/${BRANCH}`).slice(0, 12);
    expect(t.inbox()[1]?.body).toContain(`${BRANCH} is at ${head}`);
  });

  it('hook files that differ from the pinned release start no session and raise an urgent alert', async () => {
    const t = setup({ settings: '{"hooks":{}}\n' });
    const local = t.realLocal(manifestOf({ '.claude/settings.json': HOOKED_SETTINGS }));

    const r = await t.cli(['dispatch'], { launchers: { local } });

    expect(r.stdout).toMatch(/settings.json does not match the manifest/);
    expect(t.sessions).toEqual([]);
    expect(t.inbox()[0]?.body).toMatch(/urgency=urgent kind=tampering/);
  });
});

describe('local session process runner', () => {
  it('collects the exit status and output of the program', async () => {
    const script = 'process.stdout.write("out"); process.stderr.write("err"); process.exit(3)';
    const r = await runProcess(process.execPath, ['-e', script], {
      cwd: tempDir('run-'),
      env: process.env,
    });
    expect(r).toEqual({ status: 3, stdout: 'out', stderr: 'err' });
  });
});
