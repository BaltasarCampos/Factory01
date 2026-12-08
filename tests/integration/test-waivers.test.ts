// `factory approve <item> waiver test:<path>[#<title>]` (T151, AC-061): the laptop runs the
// weakened check itself, in the sandbox, at the one commit it resolved the item branch to; the
// waiver covers exactly the findings it names there, and re-signing shows what changed since the
// waived head. One project serves every case, so one weakened run per head serves them all; the
// cases at the end move the branch and main, so they run last and in order.
import { chmodSync, copyFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { NonceLedger, nonceLedgerPath } from '../../src/approvals/nonces.js';
import { extractFromComment, newNonce, parse, renderComment } from '../../src/approvals/record.js';
import { ownerKeyPath, sign } from '../../src/approvals/sign.js';
import { verifySignature } from '../../src/approvals/verify.js';
import { runCli } from '../../src/cli/commands.js';
import type { ApprovalRecord } from '../../src/model/types.js';
import { failWorkflows, readState, seedState } from '../helpers/fake-gh.js';
import { makeRepo, mergeBrief, signedReleaseTag, type TestRepo } from '../helpers/git-repo.js';
import { makeKeys, makeOtherKeys, tempDir, writeKeyFiles, type TestKeys } from '../helpers/keys.js';

vi.setConfig({ testTimeout: 240_000, hookTimeout: 60_000 });

const REPO = 'owner/project';
const ITEM = 7;
const BRANCH = 'claude/7-add-login';
const AT = '2026-10-01T08:00:00Z';
const SPEC = `# Add login

## Problem

Visitors cannot sign in.

## Affected areas

- \`src/calc.ts\`

1. **AC-001** — **Given** two numbers, **When** they are added, **Then** the sum is right.
`;
const ESC_TITLE = 'esc \u001b[2J and\nnewline';
const calcTests = (lines: string[]) =>
  [
    "import { expect, it } from 'vitest';",
    "import { add } from '../src/calc.js';",
    ...lines,
    '',
  ].join('\n');
const MAIN_CALC = calcTests([
  "it('adds', () => { expect(add(1, 2)).toBe(3); });",
  "it('adds zero', () => { expect(add(1, 0)).toBe(1); });",
  "it('a # title', () => { expect(add(2, 2)).toBe(4); });",
  `it(${JSON.stringify(ESC_TITLE)}, () => { expect(add(0, 0)).toBe(0); });`,
]);
// At the head: one test skipped, one removed, the escaped one skipped, one unchanged.
const ITEM_CALC = calcTests([
  "it.skip('adds', () => { expect(add(1, 2)).toBe(3); });",
  "it('adds zero', () => { expect(add(1, 0)).toBe(1); });",
  `it.skip(${JSON.stringify(ESC_TITLE)}, () => { expect(add(0, 0)).toBe(0); });`,
]);

let owner: TestKeys;
/** A key the release lists and revokes. */
let old: TestKeys;
let project: TestRepo;
let factory: TestRepo;
let home: string;
/** The item branch's head every case before the last three reads. */
let first: string;

beforeAll(() => {
  owner = makeKeys();
  old = makeOtherKeys();
  factory = makeRepo({
    files: {
      allowed_signers: `${old.allowedSignersLine}\n${owner.allowedSignersLine}\n`,
      revoked_keys: `${old.publicKey}\n`,
    },
  });
  signedReleaseTag(factory, owner);
  const config = `factory_release: v1.0.0@${factory.revParse('HEAD')}\nrepo: ${REPO}\ninbox_issue: 1\nagents: local\n`;
  project = makeRepo({
    files: {
      '.factory/config': config,
      '.gitignore': 'node_modules/\ncoverage/\n',
      'src/calc.ts': 'export const add = (a: number, b: number) => a + b;\n',
      'tests/calc.test.ts': MAIN_CALC,
      'tests/other.test.ts':
        "import { expect, it } from 'vitest';\nit('kept', () => { expect(1).toBe(1); });\n",
    },
    signWith: owner,
  });
  mergeBrief(project, { signWith: owner });
  project.checkout(BRANCH, { create: true });
  first = project.commit(
    {
      'specs/7-add-login/spec.md': SPEC,
      'tests/calc.test.ts': ITEM_CALC,
    },
    'build',
  );
  project.push(BRANCH);
  project.checkout('main');
  home = tempDir('factory-home-');
  mkdirSync(join(home, '.factory', 'keys'), { recursive: true });
  writeFileSync(join(home, '.factory', 'allowed_signers'), `${owner.allowedSignersLine}\n`);
  copyFileSync(owner.privateKey, ownerKeyPath(home));
  chmodSync(ownerKeyPath(home), 0o600);
  copyFileSync(owner.publicKeyPath, `${ownerKeyPath(home)}.pub`);
});

const comment = (id: number, record: ApprovalRecord) => ({
  id,
  author: 'owner',
  body: renderComment(record, sign(record, owner.privateKey, { stdinIsTTY: true })),
  createdAt: AT,
});

/**
 * A fresh GitHub: the approved item, its PR at `head`, and any earlier waiver records, an hour
 * apart, each in the nonce ledger of the laptop that signed it.
 */
function seed(head: string, ...earlier: { waives: string; head: string; at?: string }[]) {
  const approved: ApprovalRecord = {
    ...{ repo: REPO, issue: ITEM, gate: 'approved', tier: 2, branch: BRANCH },
    ...{ timestamp: AT, nonce: newNonce() },
  };
  const comments = [comment(900, approved)];
  // This GitHub's own ledger and alert record: an earlier row's lines would name comments that are
  // not on it, and its alerts would keep this row's quiet.
  rmSync(nonceLedgerPath(home), { force: true });
  rmSync(join(home, '.factory', 'alerts'), { recursive: true, force: true });
  earlier.forEach(({ at, ...waiver }, i) => {
    const nonce = newNonce();
    const timestamp = at ?? `2026-10-01T1${String(i)}:00:00Z`;
    const item = { repo: REPO, issue: ITEM, tier: 2, branch: BRANCH } as const;
    comments.push(comment(901 + i, { ...item, gate: 'waiver', ...waiver, timestamp, nonce }));
    new NonceLedger(nonceLedgerPath(home)).claim(
      nonce,
      `${REPO}#${String(ITEM)}/${String(901 + i)}`,
    );
  });
  const labels = ['owner:approved', 'owner:waiver', 'tier:2'].map((name) => ({
    name,
    color: 'ededed',
    description: '',
  }));
  seedState({
    repos: {
      [REPO]: {
        labels,
        issues: [
          { number: 1, title: 'Owner inbox' },
          {
            number: ITEM,
            title: 'Add login',
            labels: ['tier:2', 'owner:approved'],
            comments,
            events: [
              {
                event: 'labeled' as const,
                label: { name: 'owner:approved' },
                actor: { login: 'owner' },
                created_at: '2026-10-01T08:01:00Z',
              },
            ],
          },
        ],
        prs: [{ number: 8, headRefName: BRANCH, headRefOid: head, isDraft: true }],
      },
    },
  });
}

async function approve(waives: string, cwd = project.path) {
  const out: string[] = [];
  const err: string[] = [];
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, FACTORY_SOURCE: factory.path };
  delete env.CLAUDE_CODE_REMOTE;
  const code = await runCli(['approve', String(ITEM), 'waiver', waives], {
    stdout: { write: (s: string) => void out.push(s) },
    stderr: { write: (s: string) => void err.push(s) },
    ...{ env, stdinIsTTY: true, cwd },
    unreadAlerts: () => Promise.resolve([]),
    now: () => new Date('2026-10-02T09:00:00Z'),
  });
  return { code, stdout: out.join(''), stderr: err.join('') };
}

const item = () => readState().repos[REPO]?.issues.find((i) => i.number === ITEM);
/** Comment bodies on the Owner inbox issue. */
const inbox = () =>
  (readState().repos[REPO]?.issues.find((i) => i.number === 1)?.comments ?? []).map((c) => c.body);
/** The record in the item's newest comment, after checking its signature. */
function posted(): ApprovalRecord {
  const signed = extractFromComment(item()?.comments.at(-1)?.body ?? '');
  expect(verifySignature(signed, writeKeyFiles([owner]))).toBe(true);
  return parse(signed.text);
}

describe('test: waivers (T151, AC-061)', () => {
  it('signs a titled waiver bound to the head the laptop ran the weakened check at', async () => {
    seed(first);

    const r = await approve('test:tests/calc.test.ts#adds');

    expect(r.stderr).toBe('');
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(
      `weakened tests at ${first.slice(0, 12)} this waiver covers (run on this laptop):`,
    );
    expect(r.stdout).toContain(
      'test:tests/calc.test.ts#adds: passed at the base, skipped at the head',
    );
    expect(posted()).toMatchObject({
      ...{ gate: 'waiver', waives: 'test:tests/calc.test.ts#adds', head: first },
      ...{ tier: 2, branch: BRANCH },
    });
    expect(item()?.labels).toContain('owner:waiver');
  });

  // A # in a path is covered in tests/unit/approvals.test.ts: Vitest does not run such a file,
  // so no fixture here could make it a finding.
  it('a # in a title is part of the exact target', async () => {
    seed(first);
    const r = await approve('test:tests/calc.test.ts#a # title');
    expect(r.stderr).toBe('');
    expect(r.code).toBe(0);
    expect(posted().waives).toBe('test:tests/calc.test.ts#a # title');
  });

  it('a file-wide waiver lists every finding of exactly that path, untrusted titles shown visibly', async () => {
    seed(first);

    const r = await approve('test:tests/calc.test.ts');

    expect(r.code).toBe(0);
    const listed = r.stdout.split('\n').filter((l) => l.includes(': passed at the base,'));
    expect(listed).toEqual([
      '  test:tests/calc.test.ts#adds: passed at the base, skipped at the head',
      '  test:tests/calc.test.ts#a # title: passed at the base, missing at the head',
      '  test:tests/calc.test.ts#esc \\u{1b}[2J and\\nnewline: passed at the base, skipped at the head',
    ]);
    expect(r.stdout).not.toContain('\u001b');
    expect(r.stdout).toContain('What it lets through: 3 weakened tests, listed above');
  });

  it.each([
    'test:tests/other.test.ts',
    'test:tests/calc.test.ts#adds zero',
    'test:tests/calc.test.ts#add',
    'test:tests/calc',
  ])('refuses %s, which covers no finding at that head', async (waives) => {
    seed(first);

    const r = await approve(waives);

    expect(r.code).toBe(1);
    expect(r.stderr).toContain(`nothing to waive: ${waives} covers no weakened test at`);
    expect(item()?.comments).toHaveLength(1);
  });

  it.each([
    ['a bidi override in a title', 'test:tests/calc.test.ts#safe‮txt.exe'],
    ['a zero-width character in a path', 'test:tests/ca​lc.test.ts'],
    ['an escaped title the summary would have to clean', `test:tests/calc.test.ts#${ESC_TITLE}`],
  ])('refuses a target with %s: rename the test', async (_name, waives) => {
    seed(first);

    const r = await approve(waives);

    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/would have to clean.*rename the test/s);
    expect(item()?.comments).toHaveLength(1);
  });

  it('T178: when the waived head is gone, refuses, alerts the Owner and signs nothing', async () => {
    const gone = 'e'.repeat(40);
    seed(first, { waives: 'test:tests/calc.test.ts#adds', head: gone });

    const r = await approve('test:tests/calc.test.ts#adds');

    expect(r.code).toBe(1);
    expect(r.stderr).toContain(
      `#${String(ITEM)}: the head eeeeeeeeeeee that test:tests/calc.test.ts#adds was waived at is not in the history of the PR head ${first.slice(0, 12)}: the branch was rewritten; nothing was signed`,
    );
    expect(item()?.comments).toHaveLength(2);
    expect(inbox()).toEqual([
      expect.stringMatching(
        /^<!-- factory-alert id=\w+ urgency=urgent kind=tampering -->\n\n#7: the waived head eeeeeeeeeeee/,
      ),
    ]);
  });

  it('T178: two attempts on a rewritten branch alert once, naming the way out', async () => {
    seed(first, { waives: 'test:tests/calc.test.ts#adds', head: 'e'.repeat(40) });

    const once = await approve('test:tests/calc.test.ts#adds');
    const again = await approve('test:tests/calc.test.ts#adds');

    expect(again).toEqual(once);
    expect(once.stderr).toContain('close the item and file it again');
    expect(inbox()).toHaveLength(1);
    expect(inbox()[0]).toContain(
      `the PR head ${first.slice(0, 12)}: the branch was rewritten; close the item and file it again`,
    );
    expect(inbox()[0]).not.toContain('calc.test.ts');
  });

  it('T030: an email that cannot be triggered still refuses with the alert posted and pending', async () => {
    seed(first, { waives: 'test:tests/calc.test.ts#adds', head: 'e'.repeat(40) });
    failWorkflows(REPO, 'HTTP 502');

    const r = await approve('test:tests/calc.test.ts#adds');

    expect(r.code).toBe(1);
    expect(r.stderr).toContain('the Owner inbox has an alert');
    expect(inbox()).toEqual([
      expect.stringContaining('urgency=urgent kind=tampering'),
      expect.stringContaining('urgency=info kind=email-failing'),
    ]);
  });

  it('after a commit on the branch, shows the plain diff since the waived head', async () => {
    project.checkout(BRANCH);
    const second = project.commit({ 'src/extra.ts': 'export const extra = 1;\n' }, 'later');
    project.push(BRANCH);
    project.checkout('main');
    seed(second, { waives: 'test:tests/calc.test.ts#adds', head: first });

    const r = await approve('test:tests/calc.test.ts#adds');

    expect(r.code).toBe(0);
    expect(r.stdout).toContain(`diff since the waived head ${first}:`);
    expect(r.stdout).toContain('> +export const extra = 1;');
    expect(r.stdout).not.toContain("> +it.skip('adds'");
    expect(posted().head).toBe(second);
  });

  it('after main is merged in, shows the interdiff of the item’s own changes', async () => {
    project.checkout('main');
    project.commit({ 'src/main-only.ts': 'export const fromMain = 1;\n' }, 'main moves', {
      signWith: owner,
    });
    project.push('main');
    project.checkout(BRANCH);
    project.git(['merge', '-q', '--no-edit', 'main']);
    const third = project.revParse('HEAD');
    project.push(BRANCH);
    project.checkout('main');
    seed(third, { waives: 'test:tests/calc.test.ts#adds', head: first });

    const r = await approve('test:tests/calc.test.ts#adds');

    expect(r.code).toBe(0);
    expect(r.stdout).toContain(`interdiff since the waived head ${first}:`);
    expect(r.stdout).toContain('+export const extra = 1;');
    expect(r.stdout).not.toContain('fromMain');
    expect(posted().head).toBe(third);
  });

  it('T178: after a forced push drops the waived head, refuses and alerts the Owner', async () => {
    project.checkout(BRANCH);
    project.git(['reset', '-q', '--hard', first]);
    project.git(['rebase', '-q', 'main']);
    const rewritten = project.revParse('HEAD');
    project.push(BRANCH, { force: true });
    project.checkout('main');
    seed(rewritten, { waives: 'test:tests/calc.test.ts#adds', head: first });

    const r = await approve('test:tests/calc.test.ts#adds');

    expect(r.code).toBe(1);
    expect(r.stderr).toContain('the branch was rewritten; nothing was signed');
    expect(item()?.comments).toHaveLength(2);
    expect(inbox()).toHaveLength(1);
    expect(inbox()[0]).toContain('urgency=urgent kind=tampering');
  });

  it('T178 (24b-5): from a shallow clone, an ancestor waived head re-signs and nothing alerts', async () => {
    const head = project.revParse(`origin/${BRANCH}`);
    // Beyond a depth-2 history: read on the shallow clone alone, it would look like a rewrite.
    const ancestor = project.revParse(`${head}~2`);
    const shallow = tempDir('factory-shallow-');
    project.git([
      'clone',
      '-q',
      '--depth=2',
      '--no-single-branch',
      `file://${project.origin}`,
      shallow,
    ]);
    seed(head, { waives: 'test:tests/calc.test.ts#adds', head: ancestor });

    // approve walks main's signed history first, which unshallows a clone made by factory new; a
    // clone that stays shallow refuses with an error, never an alert (tests/contract/git-diff.test.ts).
    const r = await approve('test:tests/calc.test.ts#adds', shallow);

    expect(r.code).toBe(0);
    expect(inbox()).toEqual([]);
    expect(posted().head).toBe(head);
  });

  it.each<[string, 'unledgered' | 'tied' | 'gone', number]>([
    ['an empty ledger', 'unledgered', 1],
    ['two records signed at one time', 'tied', 1],
    ['the newest record gone, an older one left', 'gone', 2],
  ])('T178: a whole view on a rewritten branch, %s, refuses and alerts', async (_, how, alerts) => {
    const head = project.revParse(`origin/${BRANCH}`);
    const waives = 'test:tests/calc.test.ts#adds';
    const at = how === 'tied' ? { at: '2026-10-01T10:00:00Z' } : {};
    const rewritten = { waives, head: 'e'.repeat(40), ...at };
    const kept = { waives, head: project.revParse(`${head}~1`), ...at };
    // The rewritten record comes second in the tie, so one record in the history proves nothing.
    const earlier = { unledgered: [rewritten], tied: [kept, rewritten], gone: [rewritten, kept] };
    seed(head, ...earlier[how]);
    const state = readState();
    if (how === 'gone') state.repos[REPO]?.issues.find((i) => i.number === ITEM)?.comments.pop();
    if (how === 'unledgered') rmSync(nonceLedgerPath(home));
    seedState(state, process.env.FAKE_GH_STATE);
    const before = item()?.comments.length;

    const r = await approve(waives);

    expect(r.code).toBe(1);
    expect(r.stdout).not.toContain('whole change');
    expect(r.stderr).toContain(
      `the head eeeeeeeeeeee that ${waives} was waived at is not in the history of the PR head ${head.slice(0, 12)}: the branch was rewritten; nothing was signed`,
    );
    expect(item()?.comments).toHaveLength(before ?? 0);
    expect(inbox()).toHaveLength(alerts);
    expect(inbox().at(-1)).toContain('urgency=urgent kind=tampering');
    expect(inbox().at(-1)).toContain('the branch was rewritten');
  });

  it.each<[string, 'unsigned' | 'revoked']>([
    ['an unsigned record', 'unsigned'],
    ["a revoked key's record, the newest the laptop recorded", 'revoked'],
  ])('T178: a whole view passes over %s at a rewritten head, and signs', async (_, how) => {
    const head = project.revParse(`origin/${BRANCH}`);
    const waives = 'test:tests/calc.test.ts#adds';
    seed(head, { waives, head: project.revParse(`${head}~1`) });
    const record: ApprovalRecord = {
      ...{ repo: REPO, issue: ITEM, tier: 2, branch: BRANCH, gate: 'waiver', waives },
      ...{ head: 'e'.repeat(40), timestamp: '2026-10-01T12:00:00Z', nonce: newNonce() },
    };
    // Unsigned: a signature over another record; revoked: the release revokes its key. A revoked
    // key's record raises no alert yet: T061 (132), after Gate A, makes it alert.
    const signature =
      how === 'revoked'
        ? sign(record, old.privateKey, { stdinIsTTY: true })
        : sign({ ...record, head }, owner.privateKey, { stdinIsTTY: true });
    const state = readState();
    state.repos[REPO]?.issues
      .find((i) => i.number === ITEM)
      ?.comments.push({
        id: 950,
        author: 'owner',
        body: renderComment(record, signature),
        createdAt: AT,
      });
    seedState(state, process.env.FAKE_GH_STATE);
    if (how === 'revoked')
      new NonceLedger(nonceLedgerPath(home)).claim(record.nonce, `${REPO}#${String(ITEM)}/950`);
    else rmSync(nonceLedgerPath(home));

    const r = await approve(waives);

    expect(r.code).toBe(0);
    expect(r.stdout).toContain("showing the item's whole change from its merge base:");
    expect(inbox()).toEqual([]);
    expect(posted().head).toBe(head);
  });

  it('T178: a whole view refuses a waived head the clone has that is not an ancestor', async () => {
    const head = project.revParse(`origin/${BRANCH}`);
    const waives = 'test:tests/calc.test.ts#adds';
    // A commit beside the branch, in the clone, from the same parent.
    const aside = project
      .git(['commit-tree', `${head}^{tree}`, '-p', `${head}~1`, '-m', 'aside'])
      .trim();
    seed(head, { waives, head: aside }, { waives, head: project.revParse(`${head}~1`) });
    rmSync(nonceLedgerPath(home));
    const before = item()?.comments.length;

    const r = await approve(waives);

    expect(r.code).toBe(1);
    expect(r.stdout).not.toContain('whole change');
    expect(r.stderr).toContain(
      `the head ${aside.slice(0, 12)} that ${waives} was waived at is not in the history of the PR head ${head.slice(0, 12)}: the branch was rewritten; nothing was signed`,
    );
    expect(item()?.comments).toHaveLength(before ?? 0);
    expect(inbox()).toHaveLength(1);
    expect(inbox()[0]).toContain('urgency=urgent kind=tampering');
  });

  it("a whole view checks no other target's record", async () => {
    const head = project.revParse(`origin/${BRANCH}`);
    const waives = 'test:tests/calc.test.ts#adds';
    const other = { waives: 'test:tests/calc.test.ts', head: 'e'.repeat(40) };
    seed(head, other, { waives, head: project.revParse(`${head}~1`) });
    rmSync(nonceLedgerPath(home));

    const r = await approve(waives);

    expect(r.code).toBe(0);
    expect(r.stdout).toContain("showing the item's whole change from its merge base:");
    expect(inbox()).toEqual([]);
  });

  it.each([
    ['an older waiver reposted after a newer one changes nothing', 'reposted'],
    ["the newest waiver deleted: the item's whole change, one alert, and it signs", 'deleted'],
    ["signed waivers and an empty ledger: the item's whole change, with no alert", 'unledgered'],
  ])('T030: %s', async (_, change) => {
    project.checkout(BRANCH);
    const start = project.revParse('HEAD');
    const second = project.commit({ [`src/two-${change}.ts`]: `// two ${change}\n` }, 'two');
    const third = project.commit({ [`src/three-${change}.ts`]: `// three ${change}\n` }, 'three');
    project.push(BRANCH);
    project.checkout('main');
    const waives = 'test:tests/calc.test.ts#adds';
    seed(third, { waives, head: start }, { waives, head: second });
    const state = readState();
    const all = state.repos[REPO]?.issues.find((i) => i.number === ITEM)?.comments ?? [];
    const [, older] = all;
    if (older === undefined) throw new Error('no waiver');
    if (change === 'reposted') all.push({ ...older, id: 5000 });
    if (change === 'deleted') all.pop();
    if (change === 'unledgered') rmSync(nonceLedgerPath(home));
    seedState(state, process.env.FAKE_GH_STATE);

    const r = await approve(waives);

    expect(r.code).toBe(0);
    const whole = change !== 'reposted';
    const why = {
      deleted: 'the record in comment 902 is gone',
      unledgered: 'lacks the record in comment 901, signed no earlier than any it knows',
    }[change];
    expect(r.stdout).toContain(
      why === undefined
        ? `diff since the waived head ${second}:`
        : `${why}: showing the item's whole change from its merge base:`,
    );
    expect(r.stdout).toContain(`> +// three ${change}`);
    expect(r.stdout.includes(`> +// two ${change}`)).toBe(whole);
    expect(inbox()).toHaveLength(change === 'deleted' ? 1 : 0);
  });
});
