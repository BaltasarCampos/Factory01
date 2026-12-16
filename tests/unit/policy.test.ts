// The role permission table (T074, T081): `factory/policy/roles.yaml` transcribes the design's
// Tools and permissions table, the `branch` column of data-model.md § Role and the common
// denials, and `loadPolicy` reads it into typed rows, refusing anything it does not expect. The
// generated settings' copy of the critical denials is tested with the generator (25a-2).
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { deniedWrites, loadPolicy, matchesPath, type Policy } from '../../src/guard/policy.js';
import { ROLES, type RoleName } from '../../src/model/types.js';

const TABLE = fileURLToPath(new URL('../../factory/policy/roles.yaml', import.meta.url));
const text = readFileSync(TABLE, 'utf8');
const policy: Policy = loadPolicy(text);
const row = (role: RoleName) => policy.roles[role];
const F = '{feature}';

/**
 * The Claude Code tools on the `tools` line of the shipped role file; its factory MCP tools are
 * the role file's own, checked against contracts/mcp-tools.md (tests/contract/role-files.test.ts).
 */
const roleFileTools = (role: RoleName) => {
  const file = readFileSync(new URL(`../../factory/roles/${role}.md`, import.meta.url), 'utf8');
  const tools = (/^tools: (.*)$/m.exec(file)?.[1] ?? '').split(', ');
  return tools.filter((tool) => !tool.startsWith('mcp__'));
};

describe('the role permission table (T074, T081)', () => {
  it('has the twelve roles exactly, each with the tools of its role file', () => {
    expect(Object.keys(policy.roles).sort()).toEqual([...ROLES].sort());
    for (const role of ROLES) expect(row(role).tools, role).toEqual(roleFileTools(role));
  });

  it('gives each role the branch data-model.md § Role names', () => {
    const branches = Object.fromEntries(ROLES.map((r) => [r, row(r).branch]));
    expect(branches).toEqual({
      ...{ define: 'claude/define', intake: 'none', spec: 'item', planner: 'item' },
      ...{ builder: 'item', test: 'item', reviewer: 'item', security: 'item' },
      ...{ integrator: 'item', release: 'claude/factory-log', ops: 'claude/factory-log' },
      coach: 'claude/factory-log',
    });
  });

  it('limits each writing role to its own files, and Intake to none', () => {
    expect(row('intake').write).toEqual([]);
    expect(row('spec').write).toEqual([`${F}/spec.md`, `${F}/checklists/requirements.md`]);
    expect(row('planner').write).toEqual(
      ['plan.md', 'research.md', 'data-model.md', 'quickstart.md', 'contracts/**', 'tasks.md'].map(
        (p) => `${F}/${p}`,
      ),
    );
    expect(row('builder').write).toEqual(['{task}']);
    expect(row('test').write).toEqual(['{tests}']);
    // Each Verify and Integrate role writes only its own report; no row has reports/ as a folder.
    expect(row('reviewer').write).toEqual([`${F}/reports/verify.md`]);
    expect(row('security').write).toEqual([`${F}/reports/security.md`]);
    expect(row('integrator').write).toEqual([`${F}/reports/integrate.md`]);
    expect(row('release').write).toEqual(['.factory/releases/**']);
    expect(row('ops').write).toEqual(['.factory/ops/**']);
    expect(row('coach').write).toEqual(['.factory/lessons/**']);
  });

  it('gives each role with a shell only its prefixes, and a role without Bash none', () => {
    const issue = (...names: string[]) => names.map((name) => `gh issue ${name}`);
    expect(row('intake').shell).toEqual(issue('view', 'list', 'comment', 'edit', 'create'));
    // No job step of theirs lists or views an issue (T084).
    expect(row('ops').shell).toEqual(issue('create', 'edit'));
    for (const role of ['spec', 'planner'] as const) expect(row(role).shell, role).toEqual([]);
    // Builder's and Define's git and npm as explicit subcommands (T084).
    const git = ['git status', 'git diff', 'git log', 'git show', 'git add', 'git commit'];
    const npm = ['npm test', 'npm run', 'npm ci', 'npm install'];
    expect(row('define').shell).toEqual(
      [...npm, ...git, 'git restore', 'git rm', 'git mv'].concat([
        'git ls-files',
        'git grep',
        ...issue('create', 'view', 'edit'),
      ]),
    );
    expect(row('builder').shell).toEqual(
      expect.arrayContaining([...npm, ...git, 'git merge origin/main', 'git merge --abort']),
    );
    // No bare vitest: it exists only in a clone's node_modules/.bin, never on a session's PATH.
    for (const role of ['define', 'builder', 'test'] as const)
      expect(
        row(role).shell.filter((p) => !p.includes(' ')),
        role,
      ).toEqual([]);
    expect(row('test').shell).toEqual(['npm test', 'npm run test', 'npx vitest']);
    expect(row('reviewer').shell).toEqual(['git diff', 'gh pr comment']);
    expect(row('security').shell).toEqual(['semgrep', 'gitleaks', 'npm audit']);
    expect(row('release').shell).toEqual(['git log', 'git show', 'git diff']);
    expect(row('coach').shell).toEqual(['gh pr view', 'gh pr list']);
    expect(row('integrator').shell).toEqual([
      ...['git merge origin/main', 'git merge --abort', 'git status', 'git diff --name-only'],
      ...['gh pr view', 'gh pr checks'],
    ]);
  });

  it("names a subcommand in every role's gh entry (T084)", () => {
    for (const role of ROLES)
      for (const prefix of row(role).shell.filter((p) => p.startsWith('gh ')))
        expect(prefix, role).toMatch(/^gh (issue|pr) [a-z]+$/);
  });

  it('leaves git network and pull request changes to the factory: no shell pushes, fetches or opens one (T183)', () => {
    for (const role of ROLES)
      for (const command of ['git push', 'git fetch', 'gh pr create', 'gh pr ready'])
        expect(
          row(role).shell.some((s) => s.startsWith(command)),
          `${role}: ${command}`,
        ).toBe(false);
    expect(policy.denyShell).toEqual(
      expect.arrayContaining(['git push', 'gh pr create', 'gh pr ready']),
    );
  });

  it('blocks what the design always blocks: merges, approvals, rewrites, deploys and tags', () => {
    for (const role of ['reviewer', 'integrator'] as const)
      expect(row(role).blocked, role).toEqual(expect.arrayContaining(['gh pr review']));
    expect(row('integrator').blocked).toEqual(expect.arrayContaining(['git commit', 'git rebase']));
    for (const role of ['define', 'builder', 'integrator'] as const)
      expect(row(role).blocked, role).toEqual(
        expect.arrayContaining(['git rebase', 'git reset', 'git commit --amend']),
      );
    expect(row('release').blocked).toEqual(expect.arrayContaining(['gh release', 'git tag']));
    for (const command of ['gh pr merge', 'factory approve', 'factory merge', 'factory deploy'])
      expect(policy.denyShell).toContain(command);
    expect(policy.denyShell).toEqual(
      expect.arrayContaining(['factory resume', 'ssh-keygen -Y sign']),
    );
    expect(policy.denyShell).toEqual(
      expect.arrayContaining(['gh issue lock', 'gh issue unlock', 'gh pr lock', 'gh pr unlock']),
    );
    expect(policy.denyShell).toEqual(
      expect.arrayContaining(['gh alias set', 'gh alias import', 'gh config set', 'gh extension']),
    );
    expect(policy.denyShell).toEqual(expect.arrayContaining(['gh auth', 'gh api']));
  });

  it('denies every role the guardrail paths, and only Define may write the brief', () => {
    const guardrails = [
      ...['.claude/**', '.mcp.json', '.github/workflows/**', '.factory/config', '.specify/**'],
      ...['.factory/lockfile-policy', '**/.gitattributes', '**/.gitmodules', '**/CLAUDE.md'],
      ...['**/CLAUDE.local.md', '**/.station.json', '**/events.jsonl', '.factory/events/**'],
      '**/AGENTS.md',
    ];
    for (const role of ROLES) {
      expect(deniedWrites(policy, role), role).toEqual(expect.arrayContaining(guardrails));
      expect(deniedWrites(policy, role).includes('.factory/brief.md'), role).toBe(
        role !== 'define',
      );
    }
  });

  it('denies every role reading the approval key, credentials, git config, sessions and .env files (T183)', () => {
    expect(policy.denyRead).toEqual([
      ...['~/.factory/**', '~/.ssh/**', '~/.config/gh/**', '~/.git-credentials', '~/.netrc'],
      ...['~/.npmrc', '~/.gnupg/**', '~/.claude/.credentials.json', '~/.claude.json'],
      ...['~/.claude/projects/**', '~/.gitconfig', '~/.config/git/**', '**/.env*'],
    ]);
  });

  it('keeps open only the tools it names, each with a reason, and none a role already has', () => {
    expect(Object.keys(policy.keepTools)).toEqual([
      'ToolSearch',
      'EndConversation',
      'WaitForMcpServers',
    ]);
    for (const [tool, reason] of Object.entries(policy.keepTools)) {
      expect(reason.length, tool).toBeGreaterThan(10);
      for (const role of ROLES) expect(row(role).tools, role).not.toContain(tool);
    }
  });

  it('allows only the leading assignments it names, each with a reason (T084)', () => {
    expect(Object.keys(policy.assignments)).toEqual(['CI', 'NO_COLOR']);
    for (const [name, reason] of Object.entries(policy.assignments))
      expect(reason.length, name).toBeGreaterThan(10);
  });

  it('denies every role writing anything under .git/, at any depth (T183)', () => {
    const denied = (path: string) =>
      deniedWrites(policy, 'builder').some((p) => matchesPath(p, path));
    for (const path of ['.git/config', '.git/commondir', 'sub/.git', 'sub/.git/refs/replace/x'])
      expect(denied(path), path).toBe(true);
    for (const path of ['src/git.ts', '.gitignore', 'docs/.github-notes.md'])
      expect(denied(path), path).toBe(false);
    // The brief stays open to Define alone.
    expect(deniedWrites(policy, 'define').some((p) => matchesPath(p, '.factory/brief.md'))).toBe(
      false,
    );
  });
});

describe('loadPolicy refuses a table it does not expect (T082)', () => {
  const INTAKE_SHELL =
    'shell: [gh issue view, gh issue list, gh issue comment, gh issue edit, gh issue create]';
  const swap = (from: string, to: string) => {
    expect(text).toContain(from);
    return text.replace(from, to);
  };

  it.each([
    ['not YAML', ': [', /roles\.yaml: not YAML/],
    [
      'a role missing',
      swap('\n  coach:', '\n  coach-old:'),
      /roles\.yaml: roles: coach-old is not a role/,
    ],
    [
      'an unknown key',
      swap('    branch: none\n', '    branch: none\n    sudo: true\n'),
      /intake: unknown key sudo/,
    ],
    [
      'an unknown tool',
      swap('tools: [Read, Grep, Glob, Bash]', 'tools: [Read, Grep, Glob, Bash, WebFetch]'),
      /intake: unknown tool WebFetch/,
    ],
    [
      'a shell without Bash',
      swap('tools: [Read, Grep, Glob, Bash]', 'tools: [Read, Grep, Glob]'),
      /intake: a shell without Bash/,
    ],
    [
      'a write without Write or Edit',
      swap('    write: []\n', "    write: ['src/**']\n"),
      /intake: writes without Write or Edit/,
    ],
    [
      'an unknown branch',
      swap('    branch: none\n', '    branch: main\n'),
      /intake: branch main is not one of/,
    ],
    [
      'a kept tool with no reason',
      swap('  ToolSearch: ', "  ToolSearch: ''\n  WasToolSearch: "),
      /keep_tools: ToolSearch has no reason/,
    ],
    [
      'an assignment with no reason',
      swap('  CI: ', "  CI: ''\n  WasCI: "),
      /assignments: CI has no reason/,
    ],
    [
      'an assignment that is no variable name',
      swap('  CI: ', '  CI-X: '),
      /assignments: CI-X is not a variable name/,
    ],
    [
      'a shell naming a shell function of Claude Code (T081)',
      swap(INTAKE_SHELL, 'shell: [gh issue view, grep -r]'),
      /intake: shell names grep -r, a shell function of Claude Code's own/,
    ],
    [
      'a cap that is no whole number above 0',
      swap('caps: { turns: 30, minutes: 15 }', 'caps: { turns: 0, minutes: 15 }'),
      /intake: caps: turns is not a whole number above 0/,
    ],
    [
      'a wall-clock cap above a day',
      swap('caps: { turns: 30, minutes: 15 }', 'caps: { turns: 30, minutes: 1441 }'),
      /intake: caps: minutes is above 1440, one day/,
    ],
    ['a role with no caps', swap('\n    caps: { turns: 30, minutes: 15 }', ''), /intake: no caps/],
    [
      'a caps key of its own',
      swap('caps: { turns: 30, minutes: 15 }', 'caps: { turns: 30, minutes: 15, tokens: 9 }'),
      /intake: caps: unknown key tokens/,
    ],
    [
      'a blank entry',
      swap(INTAKE_SHELL, "shell: ['gh issue view', ' ']"),
      /intake: shell has a blank or padded entry/,
    ],
  ])('refuses %s', (_name, table, error) => {
    expect(() => loadPolicy(table)).toThrow(error);
  });

  it("gives each role the caps of the Owner's decision of 2026-10-30, turns and minutes (T061)", () => {
    const caps = Object.fromEntries(
      Object.entries(policy.roles).map(([role, row]) => [role, [row.caps.turns, row.caps.minutes]]),
    );
    expect(caps).toEqual({
      ...{ define: [150, 90], intake: [30, 15], spec: [80, 45], planner: [80, 45] },
      ...{ builder: [200, 120], test: [120, 60], reviewer: [80, 45], security: [80, 45] },
      ...{ integrator: [60, 30], release: [40, 20], ops: [40, 20], coach: [40, 20] },
    });
  });
});
