// The guards over a table of cases (T075). The command guard (T084): each role's shell runs only
// its own commands, and the guard fails closed on whatever it cannot check, with a reason that
// says what to do instead; the deny rules come first. The path and read guards (T085): writes only
// to the role's own files inside the clone, never a protected one, and no read of a secret, by the
// path named or the file it resolves to.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { checkBash, GH_OPTIONS, NPM_PINNED, WRAPPERS } from '../../src/guard/command-guard.js';
import { checkWrite } from '../../src/guard/path-guard.js';
import { checkRead, type ReadInput } from '../../src/guard/read-guard.js';
import { loadPolicy } from '../../src/guard/policy.js';
import { ROLES } from '../../src/model/types.js';

const policy = loadPolicy(
  readFileSync(new URL('../../factory/policy/roles.yaml', import.meta.url), 'utf8'),
);
const PLACES = { cwd: '/w/clone', clone: '/w/clone', home: '/home/o' };
const check = (role: string, command: string) => checkBash(policy, { role, command, ...PLACES });
const EXCLUDE = "-- ':(exclude)*events.jsonl' ':(exclude).factory/events'";
const refusal = (role: string, command: string) => {
  const decision = check(role, command);
  return decision.allowed ? 'allowed' : `${decision.rule}: ${decision.reason}`;
};

describe('the command guard: each role runs its own commands (T084, T075)', () => {
  it.each([
    ['builder', 'npm test'],
    ['builder', 'npm run lint && npm run typecheck'],
    ['builder', 'git status; git add src/a.ts && git commit -m "Add a"'],
    ['builder', 'npx vitest run tests/a.test.ts 2>&1'],
    ['builder', 'git --no-pager log --oneline -5'],
    ['builder', 'npm test >/dev/null 2>/dev/null'],
    ['builder', 'CI=1 npm test'],
    ['builder', 'env CI=1 NO_COLOR=1 npm test'],
    ['builder', 'timeout 300 npm test'],
    ['builder', 'npm test | npx vitest --help'],
    ['test', 'npm run test -- --reporter=dot'],
    ['reviewer', `git diff origin/main ${EXCLUDE}`],
    ['reviewer', 'gh pr comment 7 --body-file reports/verify.md'],
    ['integrator', 'git merge origin/main'],
    ['integrator', 'git merge --abort'],
    ['integrator', 'git diff --name-only'],
    ['intake', 'gh issue view 12 >&2'],
    ['intake', 'gh issue list --search login'],
    ['intake', 'gh issue comment 12 --body x'],
    ['intake', 'gh issue edit 12 --add-label tier:2'],
    ['intake', 'gh issue create --title x --body y --label security'],
    ['define', 'gh issue view 3'],
    ['define', 'gh issue edit 3 --remove-label tier:1'],
    ['ops', 'gh issue edit 3 --add-label pause:build'],
    ['ops', 'gh issue create --title x --body y'],
    ['define', 'gh issue create --title x --body y'],
    ['release', 'git log --oneline origin/main'],
    ['security', 'gitleaks detect --no-git'],
    ['coach', 'gh pr list --state merged'],
  ])('allows %s: %j', (role, command) => {
    expect(check(role, command)).toEqual({ allowed: true });
  });

  it.each([
    ['intake', 'cat .env', /read: refused: \.env, a path no session may read \(\*\*\/\.env\*\)/],
    [
      'intake',
      'cat notes.md',
      /allowlist: refused: cat notes\.md: not a command the intake role's shell runs; it runs gh issue/,
    ],
    ['builder', 'cat notes.md', /allowlist: .*it runs npm test, npm run, npm ci, npm install, npx/],
    ['builder', 'ls', /allowlist/],
    [
      'reviewer',
      'gh pr merge 7',
      /deny-shell: .*no session runs gh pr merge; only the Owner runs it/,
    ],
    [
      'reviewer',
      'gh pr review 7 --approve',
      /blocked: .*the reviewer role may not run gh pr review/,
    ],
    ['reviewer', 'git log', /allowlist: .*it runs git diff, gh pr comment/],
    ['integrator', 'git merge origin/other', /allowlist/],
    ['integrator', 'git commit -m x', /blocked/],
    ['test', 'npm install left-pad', /allowlist/],
    ['coach', 'gh pr view 1 && gh issue edit 1', /allowlist: refused: gh issue edit 1/],
    ['release', 'git tag v1', /blocked: .*the release role may not run git tag$/],
  ])('refuses %s: %j', (role, command, reason) => {
    expect(refusal(role, command)).toMatch(reason);
  });

  it("refuses every role the pushes and the Owner's commands of deny_shell, saying who runs them", () => {
    for (const role of ROLES.filter((r) => policy.roles[r].shell.length > 0)) {
      expect(refusal(role, 'git push origin HEAD'), role).toMatch(
        /deny-shell: .*commit your work, and the factory pushes it/,
      );
      expect(refusal(role, 'gh pr create --draft'), role).toMatch(/deny-shell/);
      expect(refusal(role, 'factory approve 12'), role).toMatch(/owner-only: .*only the Owner/);
      expect(refusal(role, 'ssh-keygen -Y sign -f k -n file x'), role).toMatch(/owner-only/);
    }
  });

  it('gives a role with no shell, and an unknown role, no shell at all', () => {
    for (const role of ['spec', 'planner', 'nobody', ''] as string[])
      expect(refusal(role, 'git status'), role).toMatch(/^no-shell: .*has no shell; use the Read/);
  });

  it('refuses a rewrite with what to do instead', () => {
    expect(refusal('builder', 'git reset --hard HEAD~1')).toMatch(
      /rewrite: .*no role rewrites a branch; make a new commit instead/,
    );
    expect(refusal('define', 'git rebase origin/main')).toMatch(/^rewrite: /);
  });
});

describe('the command guard: what it refuses before the allowlist (T084, T075)', () => {
  it.each([
    // What the tokenizer cannot analyse, each with what to do instead.
    ['git $(echo push)', /unanalysable: .*cannot check; write the value out/],
    [
      'ls *.ts',
      /unanalysable: refused: a glob character \*, .*quote the pattern, or use the Glob tool/,
    ],
    ['git commit -F- <<EOF', /unanalysable: .*write the text to a file with the Write tool/],
    ['(npm test)', /unanalysable: .*run each command on its own/],
    ["bash -c 'npm test'", /unanalysable: .*not through eval or a shell/],
    ['source .env', /unanalysable: .*builtins that run code are refused/],
    ['npm test {a,b}', /unanalysable: .*write each word out/],
    // A command in the background, or one that changes the folder.
    ['npm test &', /background: .*run it in the foreground/],
    [
      'cd src && npm test',
      /cd: refused: cd, which changes the folder; run each command from the repository's root/,
    ],
    ['pushd src', /^cd: /],
    ['popd', /^cd: /],
    ['command cd /', /^cd: /],
    ['builtin cd src', /^cd: /],
    // Leading assignments, default-no.
    [
      'PATH=/tmp/x npm test',
      /assignment: refused: the assignment PATH=\/tmp\/x, .*\(allowed: CI, NO_COLOR\)/,
    ],
    ['GIT_DIR=../other/.git git status', /^assignment: /],
    ['CI=1 LD_PRELOAD=./x.so npm test', /assignment: .*LD_PRELOAD/],
    ['env GIT_SSH_COMMAND=x git status', /assignment: .*GIT_SSH_COMMAND/],
    ['PATH=/tmp/x; git status', /assignment: .*PATH/],
    ['CI=1; npm test', /assignment: refused: an assignment on its own/],
    // Names the allowlist has only through its prototype.
    ['toString=1 npm test', /^assignment: /],
    ['constructor=x npm test', /^assignment: /],
    ['env __proto__=x npm test', /^assignment: /],
    // Redirections: only /dev/null and descriptor copies.
    [
      'npm test > out.txt',
      /redirection: refused: the redirection >out\.txt; write a file with the Write tool or read one with the Read tool/,
    ],
    ['npm test 2>>log', /redirection: .*2>>log/],
    ['git commit -F - < ~/.ssh/id_ed25519', /^redirection: /],
    ['npm test >&out', /^redirection: /],
    ['npm test <>/dev/null', /^redirection: /],
    ['npm test >/dev/tcp/example.com/80', /redirection: .*which opens a network connection/],
    ['npm test 2>/dev/udp/1.2.3.4/53', /network connection/],
    // Programs by name only.
    [
      './node_modules/.bin/vitest',
      /path: refused: the program \.\/node_modules\/\.bin\/vitest by its path; run it by its name/,
    ],
    ['/usr/bin/git status', /^path: /],
    ['env /usr/bin/git status', /^path: /],
    // Wrappers without options, and git without global options.
    ['env -S "git push"', /wrapper: refused: env -S: run the command without env's options/],
    ['env -i git status', /^wrapper: /],
    ['env -C .. git status', /^wrapper: /],
    ['command -p git status', /^wrapper: /],
    ['timeout -s KILL 5 npm test', /^wrapper: /],
    ['nice -n 5 npm test', /^wrapper: /],
    [
      'git -C ../other status',
      /git-option: refused: git's global option -C; run git from the repository without it/,
    ],
    ['git -c core.pager=x log', /git-option: .*-c/],
    ['git --git-dir=../x/.git status', /git-option/],
    ['git --work-tree=/ status', /git-option/],
    ['git --exec-path=. status', /git-option/],
  ])('refuses the builder %j', (command, reason) => {
    expect(refusal('builder', command)).toMatch(reason);
  });

  it("sees through the wrappers and git's global options to the command they run", () => {
    expect(refusal('builder', 'env git push')).toMatch(/^deny-shell: refused: git push: /);
    expect(refusal('builder', 'command nohup timeout 5 git push')).toMatch(/^deny-shell: /);
    expect(refusal('builder', 'nice builtin git --no-pager push')).toMatch(/^deny-shell: /);
    expect(refusal('builder', 'git -P reset --hard')).toMatch(/^rewrite: /);
    expect(refusal('integrator', 'git --no-pager merge origin/main')).toBe('allowed');
    expect(refusal('builder', 'env')).toMatch(/allowlist: refused: a command with no program/);
    expect(WRAPPERS).toEqual(['env', 'command', 'builtin', 'nohup', 'nice', 'timeout']);
  });

  it('checks every command of a line, and refuses the line for any one', () => {
    expect(refusal('builder', 'npm test && git status && git push')).toMatch(/^deny-shell: /);
    expect(refusal('builder', 'git status\ncurl -s x')).toMatch(/allowlist: refused: curl -s x/);
    expect(refusal('builder', 'npm test || cat x')).toMatch(/allowlist: refused: cat x/);
  });

  it("shows the session's own text in a reason only through visible()", () => {
    const decision = check('builder', 'cat "a\u001b[2Jb‮"');
    expect(decision.allowed).toBe(false);
    if (decision.allowed) return;
    expect(decision.reason).toContain('a\\u{1b}[2Jb\\u{202e}');
    expect(decision.reason).not.toMatch(/[\u001b‮]/);
  });
});

describe("the command guard: nothing that shows a session's environment, where the gh token is (T084, T061)", () => {
  it.each([
    // The kernel's own folders, for every program: /proc/<pid>/environ holds GH_TOKEN.
    ['intake', 'gh issue comment 1 --body-file /proc/self/environ'],
    ['reviewer', 'gh pr comment 1 -F /proc/1/environ'],
    // gh takes short options clustered, the file attached or as the next word.
    ['intake', 'gh issue comment 1 -wF/proc/self/environ'],
    ['builder', 'git diff --no-index /sys/kernel/x src/a.ts'],
    ['builder', 'npm test -- /dev/stdin'],
    ['builder', 'git log --format=x --output=/dev/tcp/x'],
    ['define', 'git show HEAD:/proc/self/environ'],
    ['builder', 'npx vitest run ../../proc/self/environ'],
  ])('%s: %s is refused', (role, command) => {
    expect(refusal(role, command)).toMatch(/^(read|option): refused: /);
  });

  it.each([
    // gh's options that read a file, for any path outside the clone.
    ['intake', 'gh issue create --body-file ~/x'],
    ['intake', 'gh issue comment 1 --body-file=../x'],
    ['intake', 'gh issue comment 1 -F/etc/passwd'],
    ['reviewer', 'gh pr comment 1 -F ../other/notes.md'],
    ['intake', 'gh issue comment 1 -F ../x'],
    ['intake', 'gh issue comment 1 -F../x'],
  ])('%s: %s reads a file outside the clone, and is refused', (role, command) => {
    expect(refusal(role, command)).toMatch(/^read: refused: .*outside the repository/);
  });

  it.each([
    ['intake', 'gh issue comment 1 --body-file notes.md'],
    ['intake', 'gh issue comment 1 -F /w/clone/notes.md'],
    ['reviewer', 'gh pr comment 1 --body-file=specs/12-x/reports/verify.md'],
    ['builder', 'git diff --no-index /dev/null src/a.ts'],
    ['builder', 'npm test 2>/dev/null'],
  ])('%s: %s is allowed', (role, command) => {
    expect(check(role, command)).toEqual({ allowed: true });
  });

  // No role runs gh api, and deny_shell refuses it first; these rules hold if one ever does.
  const api = structuredClone(policy);
  api.denyShell = api.denyShell.filter((command) => command !== 'gh api');
  api.roles.intake.shell = ['gh api'];
  it.each([
    ['gh api -F body=@/etc/passwd repos/o/p/issues', /^read: refused: .*outside the repository/],
    ['gh api --field=body=@../x repos/o/p/issues', /^read: refused: .*outside the repository/],
    ['gh api --input /etc/passwd repos/o/p/issues', /^read: refused: .*outside the repository/],
    ["gh api repos/o/r/issues/1/labels -f 'labels[]=x'", /^label: refused: gh api on labels/],
  ])('with gh api on a list, %j is still refused', (command, expected) => {
    const decision = checkBash(api, { role: 'intake', command, ...PLACES });
    expect(decision.allowed ? 'allowed' : `${decision.rule}: ${decision.reason}`).toMatch(expected);
  });

  it.each([
    ['intake', 'gh issue comment 1 -F=/srv/x', '/srv/x'],
    ['reviewer', 'gh pr comment 7 -F=/srv/x', '/srv/x'],
    ['intake', 'gh issue create -t x -F=/srv/x', '/srv/x'],
    // cluster() stops at the =, so the e of /etc never reaches the editor rule.
    ['intake', 'gh issue comment 1 -F=/etc/passwd', '/etc/passwd'],
    ['reviewer', 'gh pr comment 7 -F=/etc/passwd', '/etc/passwd'],
    ['intake', 'gh issue create -t x -F=/etc/passwd', '/etc/passwd'],
  ])('%s: %s reads the file after the =, as gh does, and is refused', (role, command, file) => {
    expect(refusal(role, command)).toMatch(new RegExp(`^read: .*gh reads ${file}, outside`));
  });

  it.each([
    ['gh issue comment 1 -F=', '='],
    ['gh issue comment 1 -F==x', '=x'],
  ])('%s reads the file %s, as gh does', (command, file) => {
    const places = { cwd: clone, clone, home };
    const decision = checkBash(policy, { role: 'intake', command, ...places });
    expect(decision).toMatchObject({ allowed: false, rule: 'read' });
    if (!decision.allowed) expect(decision.reason).toContain(`gh reads ${file},`);
    // The same names as plain files in the clone would pass.
    expect(check('intake', command.replace(/-F=+.*$/, '-F src/a.ts'))).toEqual({ allowed: true });
  });

  it.each(['intake', 'reviewer'])(
    'refuses gh’s --attach to the %s, inside the clone or out, with or without =',
    (role) => {
      const command = role === 'intake' ? 'gh issue comment 1' : 'gh pr comment 7';
      for (const attach of ['--attach src/a.ts', '--attach=src/a.ts', '--attach /home/o/x.png'])
        expect(refusal(role, `${command} ${attach}`)).toMatch(
          /^read: refused: --attach.*gh uploads the file it names, and the factory posts text only/,
        );
      expect(refusal(role, `${command} --attach=/home/o/x.png`)).toMatch(/^read: /);
    },
  );

  it("reads npm's shorthand letters as the npm the release pins does (T061)", () => {
    const tools = new URL('../../factory/profiles/typescript/ci/tools.json', import.meta.url);
    expect((JSON.parse(readFileSync(tools, 'utf8')) as { npm: string }).npm).toBe(NPM_PINNED);
  });

  it.each(['--recover x.json', '--recover=x.json'])(
    "refuses gh issue create's %s, whose file in the clone could add any label",
    (option) => {
      const places = { cwd: clone, clone, home };
      const command = `gh issue create ${option}`;
      const decision = checkBash(policy, { role: 'intake', command, ...places });
      expect(decision).toMatchObject({ allowed: false, rule: 'option' });
    },
  );

  it.each(['npm run env', 'npm run -s env', 'npm run --silent env'])(
    '%s, which prints the environment, is refused',
    (command) => {
      expect(refusal('define', command)).toMatch(/^environment: refused: .*prints the environment/);
      expect(refusal('builder', command)).toMatch(/^environment: /);
    },
  );

  it.each([
    ['builder', 'npm ci --ignore-scripts=false'],
    ['builder', 'npm install --no-ignore-scripts'],
    ['define', 'npm install --ignore-scripts false lodash'],
    ['builder', 'npm test --ig=false'],
    ['builder', 'npm run build --no-ignore'],
    ['builder', 'npm test -- --IGNORE_SCRIPTS=false'],
    ['test', 'npx --no-ignore-scripts vitest run'],
    ['builder', 'npm install --no-no-no-ignore-scripts'],
    ['builder', 'npm ci --no-no-no-ig'],
    ['builder', 'npm ci -ignore-scripts=false'],
    ['define', 'npm install -ig=false'],
    ['builder', 'npm ci ---ignore-scripts=false'],
    ['builder', 'npm ci ----ig=false'],
  ])('%s: %s, which would change whether npm runs scripts, is refused (T061)', (role, command) => {
    expect(refusal(role, command)).toMatch(/^option: refused: .*whether npm runs scripts/);
  });

  it('lets npm options that only start like it through, such as --include and --if-present', () => {
    expect(check('builder', 'npm install --include=dev')).toEqual({ allowed: true });
    expect(check('builder', 'npm run lint --if-present')).toEqual({ allowed: true });
  });

  it.each([
    'vitest -u',
    'vitest run -u',
    'vitest -ru',
    'npx vitest run --update',
    'npx vitest --update=true',
    'npm test -- -u',
    'npm run test -- --update',
  ])("Test's %s, which rewrites existing snapshots, is refused (T070)", (command) => {
    expect(refusal('test', command)).toMatch(/^option: refused: .*rewrite existing snapshots/);
  });

  it('lets Test run its tests without updating snapshots', () => {
    expect(check('test', 'npx vitest run tests/x.test.ts')).toEqual({ allowed: true });
    expect(check('test', 'npm test -- --reporter=dot')).toEqual({ allowed: true });
  });
});

describe('the command guard: the deny rules, and what to use instead (T084, T075)', () => {
  it.each([
    // An empty line, and >&/dev/null, the same as &>/dev/null.
    ['builder', '', /^empty: refused: an empty command, with nothing to run/],
    ['builder', '  \n\t\n', /^empty: /],
    ['builder', '# only a comment', /^empty: /],
    ['builder', 'npm test >&/dev/null', /^allowed$/],
    // Options that write a file, any program's.
    [
      'reviewer',
      `git diff --output=.station.json HEAD ${EXCLUDE}`,
      /option: refused: the option --output=\.station\.json, which writes a file; write files with the Write tool/,
    ],
    ['release', 'git log --output=/tmp/x', /^option: .*writes a file/],
    ['security', 'semgrep --output x', /^option: .*writes a file/],
    ['security', 'gitleaks detect --report-path x', /^option: .*writes a file/],
    ['security', 'semgrep -o x', /^option: /],
    ['security', 'semgrep --sarif-output=x', /^option: .*writes a file/],
    ['security', 'gitleaks detect -r x', /^option: /],
    ['builder', 'git log --outp=x', /^option: .*writes a file/],
    ['builder', 'git format-patch -o out HEAD~1', /^option: /],
    ['builder', 'git diff --output-directory=x', /^option: .*writes a file/],
    ['builder', 'npx vitest run --outputFile=x.json', /^option: .*writes a file/],
    ['test', 'npm test -- --coverage.reportsDirectory=x', /^option: .*writes a file/],
    // Options that run a program or read settings from elsewhere, shortened too.
    ['builder', 'npm test --script-shell=python3', /option: .*runs a program; leave it out/],
    ['builder', 'npm test --script-sh=python3', /^option: /],
    ['builder', 'npm --prefix ../other test', /^option: /],
    ['builder', 'npm -C ../other test', /^option: /],
    // nopt reads one dash before two or more letters as a long option (T061).
    ['builder', 'npm -prefix=/x run test', /option: refused: the option -prefix=\/x, .*runs/],
    ['builder', 'npm -prefix /x run test', /option: refused: the option -prefix, .*runs/],
    ['test', 'npx -prefix=/x vitest run', /^option: /],
    ['builder', 'npm -xC ../other test', /option: refused: the option -xC, /],
    // Any run of dashes before a name of npm's shorthand letters alone is a cluster (T061).
    ['builder', 'npm --C=/x run test', /option: refused: the option --C=\/x, .*runs/],
    ['builder', 'npm ---C=/x run test', /option: refused: the option ---C=\/x, /],
    ['builder', 'npm --gC=/x run test', /option: refused: the option --gC=\/x, /],
    ['test', 'npx ---gc=x vitest run', /^option: /],
    ['test', 'npx -C /x vitest run', /option: refused: the option -C, /],
    ['builder', 'npm test --silent', /^allowed$/],
    ['builder', 'npm run x --node-options=--require=y', /^option: /],
    ['builder', 'git grep -O x', /^option: /],
    ['builder', 'git grep --open-files-in-pager=x y', /^option: /],
    // Short options in a cluster, an attached argument with them, and the same spelled apart.
    ['security', 'semgrep -qo x', /option: refused: the option -qo, /],
    ['security', 'semgrep -q -o x', /^option: /],
    ['security', 'gitleaks detect -vr x', /^option: /],
    ['security', 'gitleaks detect -v -r x', /^option: /],
    ['builder', 'git grep -hOless x', /option: refused: the option -hOless, .*runs a program/],
    ['define', 'git grep -h -O less x', /^option: /],
    // Digits in a cluster, which git reads on past, as click and pflag may.
    ['builder', 'git grep -3Oecho x', /^option: /],
    ['define', 'git grep -n3Oecho x', /^option: /],
    ['security', 'semgrep -1o x', /^option: /],
    ['security', 'gitleaks detect -5r x', /^option: /],
    // A refused letter after another letter: perhaps a value, so the reason says to split it.
    [
      'builder',
      'git log -Sfoo',
      /option: .*if this is the option's value, put it in a separate word, such as git log -S foo; otherwise leave the option out$/,
    ],
    [
      'builder',
      'git commit -m x -docs',
      /if this is the option's value, put it in a separate word/,
    ],
    ['security', 'semgrep -qo x', /option: .*; otherwise leave the option out$/],
    ['builder', 'git grep -O x', /option: .*runs a program; leave it out$/],
    ['builder', 'git log -S foo', /^allowed$/],
    ['builder', 'git log -n5 --oneline', /^allowed$/],
    ['security', 'semgrep -q --metrics=off x', /^allowed$/],
    // The Owner's commands in any form.
    [
      'builder',
      'npx factory approve 3',
      /owner-only: refused: factory approve: only the Owner runs it/,
    ],
    ['builder', 'npm exec factory merge 3', /^owner-only: /],
    ['builder', 'npx factory@1.2.0 resume', /^owner-only: /],
    ['builder', 'node dist/cli/main.js deploy', /^owner-only: /],
    ['intake', 'gh issue view 1 && npx --yes factory keygen', /^owner-only: /],
    [
      'builder',
      'ssh-keygen -f k -Y sign -n file x',
      /owner-only: refused: ssh-keygen -Y sign: only the Owner signs/,
    ],
    ['builder', 'ssh-keygen -Ysign x', /^owner-only: /],
    // Rewrites in any form, shortened options too.
    ['builder', 'git commit -a --amend', /^rewrite: /],
    ['builder', 'git commit --amen -m x', /^rewrite: /],
    ['builder', 'git commit --am', /^rewrite: /],
    ['builder', 'git update-ref refs/heads/x HEAD', /^rewrite: /],
    ['builder', 'git replace a b', /^rewrite: /],
    ['builder', 'git filter-branch', /^rewrite: /],
    ['builder', 'git commit --allow-empty -m x', /^allowed$/],
    // Named as rewrites, so a wider list later still refuses them.
    ['builder', 'git branch -f main HEAD~1', /^rewrite: /],
    ['builder', 'git checkout -B x', /^rewrite: /],
    ['builder', 'git switch -C x', /^rewrite: /],
    ['builder', 'git cherry-pick abc', /^rewrite: /],
    ['define', 'git notes add -m x', /^rewrite: /],
    // The force options in a cluster, and in git's shortened long forms, no shorter than git takes.
    ['builder', 'git branch -vf x y', /^rewrite: /],
    ['builder', 'git checkout -qB x', /^rewrite: /],
    ['builder', 'git switch -qC x', /^rewrite: /],
    ['builder', 'git branch --forc x y', /^rewrite: /],
    ['builder', 'git branch --force x y', /^rewrite: /],
    ['builder', 'git switch --force- x', /^rewrite: /],
    ['builder', 'git switch --force-c x', /^rewrite: /],
    ['builder', 'git branch --for x y', /^allowlist: /],
    ['builder', 'git switch --force x', /^allowlist: /],
    // Forced rename and copy, alone, in a cluster, and spelled long with --force.
    ['builder', 'git branch -M x y', /^rewrite: /],
    ['builder', 'git branch -C x y', /^rewrite: /],
    ['builder', 'git branch -vM x y', /^rewrite: /],
    ['builder', 'git branch -qC x y', /^rewrite: /],
    ['builder', 'git branch --move --forc x y', /^rewrite: /],
    ['builder', 'git branch --copy --force x y', /^rewrite: /],
    ['builder', 'git branch -m x y', /^allowlist: /],
    // Names an option table has only through its prototype.
    ['builder', 'git constructor -f x', /^allowlist: /],
    ['builder', 'git toString -B x', /^allowlist: /],
    // xargs into git or gh.
    ['builder', 'xargs git push', /xargs: refused: xargs git push: xargs into git or gh/],
    ['intake', 'xargs -n1 gh issue close', /^xargs: /],
    // Labels the factory and the Owner change.
    [
      'intake',
      'gh issue edit 1 --add-label state:approved',
      /label: refused: adding the label state:approved; only the factory and the Owner/,
    ],
    ['ops', 'gh issue edit 1 --add-label=Owner:me', /^label: /],
    [
      'ops',
      'gh issue edit 1 --remove-label pause:line',
      /label: refused: removing the label pause:line/,
    ],
    ['ops', 'gh issue edit 1 --remove-label state:x', /^label: /],
    ['define', 'gh issue create -t x -b y -l state:x', /^label: /],
    ['define', 'gh issue create -t x -b y -lSTATE:x', /^label: /],
    ['define', 'gh issue create -t x -b y --label bug,state:x', /^label: /],
    ['ops', 'gh issue edit 1 --add-label pause:line', /^allowed$/],
    ['ops', 'gh issue edit 1 --add-label bug', /^allowed$/],
    // A short-option cluster is read as gh reads it, so the label meets the rules (T061 (146)).
    ['define', 'gh issue create -t x -wl state:x', /^label: refused: adding the label state:x/],
    ['define', 'gh issue create -t x -el state:x', /^label: /],
    ['define', 'gh issue create -t x -el=state:x', /^label: /],
    [
      'intake',
      'gh issue create -t x -b y -p --title --label state:approved',
      /^label: refused: adding the label state:approved/,
    ],
    // Default-no: every option is on its command's table from gh 2.106.1.
    [
      'intake',
      'gh issue list --frobnicate',
      /^gh-option: refused: gh issue list --frobnicate: --frobnicate is not an option of gh issue list in gh 2\.106\.1; leave it out$/,
    ],
    ['intake', 'gh issue view 3 -Z', /^gh-option: .*-Z is not an option of gh issue view/],
    ['intake', 'gh issue view 3 -cZ', /^gh-option: .*-Z is not an option/],
    ['intake', 'gh issue view 3 --comments', /^allowed$/],
    ['intake', 'gh issue view 3 --comments=true', /^allowed$/],
    ['intake', 'gh issue view 3 -c=true', /^gh-option: .*-c takes no value, and gh would read/],
    ['intake', 'gh issue view 3 -h', /^gh-option: /],
    ['intake', 'gh issue view 3 --help', /^allowed$/],
    ['intake', 'gh issue list --label state:approved', /^allowed$/],
    ['intake', 'gh issue list -R o/r -l state:approved', /^allowed$/],
    // No option before gh's command or subcommand, where a list's prefix would not see it.
    [
      'intake',
      'gh issue -R o/r list -l state:approved',
      /^gh-option: refused: gh issue -R: an option before the subcommand; put the subcommand right after gh issue, with options after it$/,
    ],
    ['ops', 'gh issue -R o/r edit 1 --add-label state:x', /^gh-option: /],
    ['ops', 'gh issue --repo o/r edit 1 --add-label=owner:x', /^gh-option: /],
    ['intake', 'gh issue -R o/r lock 1', /^gh-option: /],
    ['coach', 'gh pr --repo o/r view 1', /^gh-option: .*right after gh pr,/],
    ['intake', 'gh -R o/r issue list', /^gh-option: .*before the command; put the command right/],
    ['intake', 'gh --help', /^gh-option: /],
    ['intake', 'gh', /^allowlist: /],
    // gh's aliases, from gh 2.106.1, read as the commands they stand for.
    ['intake', 'gh issue new --title x --body y', /^allowed$/],
    ['intake', 'gh issue ls --label bug', /^allowed$/],
    ['coach', 'gh pr ls --state merged', /^allowed$/],
    ['reviewer', 'gh pr new --draft', /^deny-shell: refused: gh pr create --draft: /],
    ['coach', 'gh pr co 7', /^allowlist: refused: gh pr checkout 7: /],
    ['coach', 'gh co 7', /^allowlist: refused: gh pr checkout 7: /],
    ['intake', 'gh issue new -t x -l owner:approved', /^label: /],
    ['intake', 'gh issue nosuch 1', /^allowlist: /],
    ['intake', 'gh issue constructor 1', /^allowlist: /],
    // gh issue edit changes labels only (T084).
    ['ops', 'gh issue edit 1 --add-label bug --remove-label tier:1', /^allowed$/],
    ['ops', 'gh issue edit 1 --add-label=bug,p1', /^allowed$/],
    [
      'intake',
      'gh issue edit 1 --add-assignee @copilot',
      /^option: refused: gh issue edit --add-assignee: gh issue edit takes only --add-label and --remove-label/,
    ],
    ['intake', 'gh issue edit 1 --title x', /^option: /],
    ['intake', 'gh issue edit 1 -t x', /^option: /],
    ['intake', 'gh issue edit 1 --body-file notes.md', /^option: /],
    ['intake', 'gh issue edit 1 --milestone v1', /^option: /],
    ['intake', 'gh issue edit 1 --add-label bug --repo o/r', /^option: /],
    ['define', 'gh issue edit 1 --add-label bug -- 2', /^allowed$/],
    // gh issue create takes a title, body and labels only (T084, Owner decision 2026-12-08).
    [
      'intake',
      'gh issue create -a @copilot',
      /^option: refused: gh issue create -a: gh issue create takes only -t\/--title, -b\/--body, -F\/--body-file and -l\/--label; leave the option out$/,
    ],
    ['intake', 'gh issue create -t x --assignee=@copilot', /^option: /],
    ['intake', 'gh issue create -t x --milestone v1', /^option: /],
    ['intake', 'gh issue create -t x -p Roadmap', /^option: /],
    ['intake', 'gh issue create -t x --parent 3', /^option: /],
    ['intake', 'gh issue create -t x --type Bug', /^option: /],
    ['intake', 'gh issue create -T bug', /^option: /],
    ['intake', 'gh issue create -t x -R o/r', /^option: /],
    ['intake', 'gh issue new -t x -a @copilot', /^option: /],
    ['intake', 'gh issue create -t x -b y -l security', /^allowed$/],
    ['intake', 'gh issue create --title x --body-file notes.md', /^allowed$/],
    // Every other subcommand.
    ['intake', 'gh issue delete 1 --yes', /^allowlist: /],
    ['intake', 'gh issue transfer 1 o/other', /^allowlist: /],
    ['intake', 'gh issue close 1', /^allowlist: /],
    ['intake', 'gh issue unpin 1', /^allowlist: /],
    ['define', 'gh issue comment 1 --body x', /^allowlist: /],
    ['ops', 'gh issue comment 1 --body x', /^allowlist: /],
    ['ops', 'gh issue delete 1', /^allowlist: /],
    // The account's last comment, which is the Owner's too.
    ['intake', 'gh issue comment 1 --edit-last --body x', /^option: .*edits or deletes/],
    ['intake', 'gh issue comment 1 --delete-last', /^option: /],
    ['intake', 'gh issue comment 1 --delete-last=true --yes', /^option: /],
    ['intake', "gh issue comment 1 '--edit-last=1' -b x", /^option: /],
    ['reviewer', 'gh pr comment 7 --body x --edit-last=false', /^option: /],
    ['reviewer', 'gh pr comment --delete-last 7', /^option: /],
    ['integrator', 'gh pr comment 7 --delete-last', /^option: /],
    // Of gh label only list, which is on no role's list.
    ['intake', 'gh label delete owner:approved --yes', /^label: .*no session changes the labels/],
    ['define', 'gh label edit owner:approved --name x', /^label: /],
    ['ops', 'gh label create x', /^label: /],
    ['ops', 'gh label clone o/other', /^label: /],
    ['ops', 'gh label -R o/r list', /^gh-option: /],
    ['ops', 'gh label ls', /^allowlist: refused: gh label list: /],
    ['ops', 'gh label list', /^allowlist: /],
    // A pause label removed, in every form, and a value gh would read as another through CSV.
    ['ops', 'gh issue edit 1 --remove-label=pause:line', /^label: refused: removing/],
    ['ops', 'gh issue edit 1 --remove-label bug,Pause:Line', /^label: refused: removing/],
    ['ops', "gh issue edit 1 --remove-label ' PAUSE:build '", /^label: refused: removing/],
    ['integrator', 'gh pr edit 7 --remove-label pause:line', /^label: refused: removing/],
    ['ops', `gh issue edit 1 --remove-label '"pause:line"'`, /^label: .*a double quote/],
    ['ops', `gh issue edit 1 --remove-label='bug,"pause:line"'`, /^label: .*a double quote/],
    ['intake', `gh issue edit 1 --add-label '"owner:approved"'`, /^label: .*a double quote/],
    ['intake', "gh issue edit 1 --add-label 'bug, Owner:approved '", /^label: refused: adding/],
    ['define', `gh issue create -t x -b y -l '"state:x"'`, /^label: .*a double quote/],
    ['define', 'gh issue create -t x -b y \'-l"state:x"\'', /^label: .*a double quote/],
    // Paths no session may read, ~ after = or : as home.
    ['builder', 'git show HEAD:.env', /read: refused: HEAD:\.env, a path no session may read/],
    [
      'builder',
      'git diff --no-index ~/.factory/keys/approve_ed25519 x',
      /read: .*\(~\/\.factory\/\*\*\)/,
    ],
    ['builder', 'git diff a=~/.gitconfig', /^read: /],
    ['builder', 'git log x:~/.ssh/id_ed25519', /^read: /],
    ['builder', 'git grep x -- ../../home/o/.ssh/id_ed25519', /^read: .*\(~\/\.ssh\/\*\*\)/],
    ['builder', 'git add src/.env.local', /^read: /],
    ['builder', 'git show HEAD:src/env.ts', /^allowed$/],
    // The Reviewer's git diff leaves out the event logs.
    [
      'reviewer',
      'git diff origin/main',
      /pathspec: .*end it with -- ':\(exclude\)\*events\.jsonl' ':\(exclude\)\.factory\/events'/,
    ],
    ['reviewer', "git diff origin/main -- ':(exclude)*events.jsonl'", /^pathspec: /],
    [
      'reviewer',
      "git diff origin/main ':(exclude)*events.jsonl' ':(exclude).factory/events'",
      /^pathspec: /,
    ],
    // A command off the list, with what to use instead.
    [
      'builder',
      'git checkout -- src/a.ts',
      /allowlist: .*use git restore for a file; the session stays on its branch; it runs/,
    ],
    ['builder', 'git switch -c x', /use nothing: the session stays on the branch/],
    ['builder', 'git fetch origin main', /use nothing: the factory fetches/],
    ['builder', 'git config alias.x status', /use nothing: the factory sets git's config/],
    ['builder', 'npm i left-pad', /use npm install;/],
    ['builder', 'npx tsc', /use npm run, with a script in package\.json;/],
  ])('%s: %j', (role, command, expected) => {
    expect(refusal(role, command)).toMatch(expected);
  });

  it.each([
    'gh issue lock 1',
    'gh issue unlock 1',
    'gh pr lock 7',
    'gh pr unlock 7',
    'gh alias set co "issue delete"',
    'gh alias import aliases.yml',
    'gh config set pager less',
    'gh extension install o/ext',
    'gh extensions list',
    'gh ext exec x',
    'gh extension ls',
    'gh api user',
    'gh api -X DELETE repos/o/r/issues/1/lock',
    'gh api graphql -f query=x',
  ])('refuses %j to every role with a shell, whatever its list holds', (command) => {
    const roles = ROLES.filter((role) => policy.roles[role].shell.length > 0);
    // A list widened to all of gh still meets the deny rule.
    const wide = structuredClone(policy);
    for (const role of roles) wide.roles[role].shell = ['gh'];
    for (const role of roles)
      expect(checkBash(wide, { role, command, ...PLACES }), role).toMatchObject({
        allowed: false,
        rule: 'deny-shell',
      });
  });

  it.each([
    ['intake', 'gh issue view 1 --json title --jq .title'],
    ['intake', 'gh issue view 1 --json title --jq=env.GH_TOKEN'],
    ['intake', 'gh issue list --json title -q env'],
    ['intake', 'gh issue list --json title -q.title'],
    ['intake', 'gh issue list --json title -q=env'],
    ['intake', 'gh issue view 1 --json title -wq env'],
    ['intake', 'gh issue comment 1 -bquestion'],
    ['integrator', 'gh pr view 7 --json title --jq env.GH_TOKEN'],
    ['coach', 'gh pr list --json title -q env'],
    ['reviewer', 'gh pr comment 7 -q'],
    ['intake', 'gh issue view 1 --json title --jq env.GH_TOKEN | gh issue comment 2 --body-file -'],
  ])('refuses gh’s jq filter, which reads the token, to the %s: %j', (role, command) => {
    expect(refusal(role, command)).toMatch(
      /^option: .*gh reads as --jq.*give the value as a word of its own/,
    );
  });

  it.each([
    ['intake', 'gh issue view 1 -c -q env'],
    ['intake', 'gh issue view 1 --comments --jq env'],
    // Each letter that takes no value leaves the next word an option: c, d, e and w.
    ['intake', 'gh issue view 3 -c -q env'],
    ['coach', 'gh pr list -d -q env'],
    ['intake', 'gh issue view 3 -w -q env'],
    // An option gh 2.94 added takes the next word as its value, whatever it starts with.
    ['intake', 'gh issue list --json number --type --json --jq env'],
    ['intake', 'gh issue list --json number --type --json -q env'],
  ])(
    'reads an option after one that takes no value as an option, as the %s: %j',
    (role, command) => {
      expect(refusal(role, command)).toMatch(/^option: .*gh reads as --jq.*such as --body=-quick/);
    },
  );

  it.each([
    ['intake', 'gh issue view 1 --web'],
    ['intake', 'gh issue view 1 -w'],
    ['intake', 'gh issue view 1 --web=false'],
    ['coach', 'gh pr view 7 -cw'],
    ['reviewer', 'gh pr comment 7 -wb x'],
    ['intake', 'gh issue comment 1 -bwhat'],
    ['intake', 'gh issue create -t x -b y -w'],
    ['intake', 'gh issue list --type --label -w'],
  ])('refuses gh’s browser to the %s: %j', (role, command) => {
    expect(refusal(role, command)).toMatch(/^option: .*gh reads as --web and opens a browser/);
  });

  it.each([
    ['intake', 'gh issue comment 1 -e'],
    ['intake', 'gh issue create -t x -eb y'],
    // Its own e refuses it, before the file after the = is read.
    ['intake', 'gh issue comment 1 -eF=/etc/passwd'],
    ['intake', 'gh issue comment 1 --editor=true'],
    ['reviewer', 'gh pr comment 7 -e -b x'],
  ])('refuses gh’s editor, a program gh starts, to the %s: %j', (role, command) => {
    expect(refusal(role, command)).toMatch(
      /^option: .*gh reads as --editor and which makes gh start a program/,
    );
  });

  it.each([
    ['intake', 'gh issue comment 1 -b question'],
    ['intake', 'gh issue list --search "is:open -label:question"'],
    // A value word is the option's, whatever it starts with (T061 (147)).
    ['intake', 'gh issue comment 1 -b "-quick fix"'],
    ['intake', 'gh issue comment 1 --body "-quick fix"'],
    ['intake', 'gh issue comment 1 --body=-quick'],
    ['intake', 'gh issue comment 1 -b -w'],
    ['intake', 'gh issue create -t -web -b x'],
  ])('allows %s: %j', (role, command) => {
    expect(refusal(role, command)).toBe('allowed');
  });

  it.each(['gh auth token', 'gh auth status --show-token'])(
    'refuses %j, which prints the token, to every role with a shell',
    (command) => {
      for (const role of ROLES.filter((r) => policy.roles[r].shell.length > 0))
        expect(refusal(role, command), role).toMatch(/^deny-shell: /);
    },
  );

  it.each([
    ['intake', "gh issue edit 1 --add-label '\u017ftate:approved'"],
    ['ops', "gh issue edit 1 --remove-label 'pau\u017fe:line'"],
    ['intake', "gh issue edit 1 --add-label='bug,\u017ftate:approved'"],
    ['define', "gh issue create -t x -b y -l 'caf\u00e9'"],
  ])('refuses a label value that is not ASCII, as the %s: %j', (role, command) => {
    expect(refusal(role, command)).toMatch(/^label: .*a label value that is not ASCII/);
  });

  it('has a table of gh 2.106.1’s options for every gh command a role’s list holds', () => {
    const lists = ROLES.flatMap((role) => policy.roles[role].shell);
    const gh = lists.filter((prefix) => prefix.startsWith('gh '));
    expect(gh.length).toBeGreaterThan(0);
    for (const prefix of gh) expect(GH_OPTIONS.has(prefix.slice('gh '.length)), prefix).toBe(true);
    for (const table of GH_OPTIONS.values())
      expect([table.get('-R'), table.get('--repo'), table.get('--help')]).toEqual([
        true,
        true,
        false,
      ]);
  });

  it('refuses each program that runs a string of its own, for the Builder and Define', () => {
    for (const role of ['builder', 'define'])
      for (const command of [
        "env -S 'git status'",
        "npm exec -c 'git status'",
        "npm x -c 'git status'",
      ].concat(["npx -c 'git status'", 'npm exec -- npm test']))
        expect(check(role, command).allowed, `${role}: ${command}`).toBe(false);
  });
});

// A clone and a home folder on disk, so the symlinks are real.
const root = mkdtempSync(join(tmpdir(), 'guards-'));
const home = join(root, 'home');
const clone = join(home, 'factory-work', 'repo', '12-x');
for (const folder of ['src', 'tests', 'specs/12-x', '.factory/events'])
  mkdirSync(join(clone, folder), { recursive: true });
for (const folder of ['.ssh', '.factory/keys', 'project'])
  mkdirSync(join(home, folder), { recursive: true });
for (const file of ['.ssh/id_ed25519', '.factory/keys/approve_ed25519', 'project/x.ts'])
  writeFileSync(join(home, file), 'x');
for (const file of ['src/a.ts', '.env', 'specs/12-x/events.jsonl'])
  writeFileSync(join(clone, file), 'x');
// What gh issue create --recover would read: a session can write such a file.
writeFileSync(join(clone, 'x.json'), '{"Title":"t","Labels":["state:approved"]}');
symlinkSync(join(home, 'project'), join(clone, 'linked'));
symlinkSync(join(home, '.ssh/id_ed25519'), join(clone, 'src/key.ts'));
symlinkSync(join(home, 'nowhere'), join(clone, 'src/dangling.ts'));
symlinkSync('/proc/self/environ', join(clone, 'src/environ.ts'));
// Files named `=` and `=x`, which `-F=` and `-F==x` read, leading out of the clone.
symlinkSync(join(home, '.ssh/id_ed25519'), join(clone, '='));
symlinkSync(join(home, '.ssh/id_ed25519'), join(clone, '=x'));
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

const FILES = [
  'src/a.ts',
  'tests/a.test.ts',
  'specs/12-x/tasks.md',
  '.github/workflows/x.yml',
].concat(['src/.env.local', 'linked/x.ts', 'src/key.ts', 'src/dangling.ts', 'src/**']);
const write = (role: string, path: string, files = FILES, tests: string[] = []) => {
  const decision = checkWrite(policy, {
    role,
    path,
    cwd: clone,
    clone,
    home,
    feature: 'specs/12-x',
    files,
    tests,
  });
  return decision.allowed ? 'allowed' : `${decision.rule}: ${decision.reason}`;
};
const read = (role: string, tool: ReadInput['tool'], path?: string, glob?: string) => {
  const input = {
    role,
    tool,
    cwd: clone,
    clone,
    home,
    ...(path === undefined ? {} : { path }),
    ...(glob === undefined ? {} : { glob }),
  };
  const decision = checkRead(policy, input);
  return decision.allowed ? 'allowed' : `${decision.rule}: ${decision.reason}`;
};

describe('the path guard: each role writes only its own files, inside the clone (T085, T075)', () => {
  it('lets Test write a new test file, never one the clone had at launch (T070)', () => {
    expect(write('test', 'tests/b.test.ts', [], ['tests/a.test.ts'])).toBe('allowed');
    expect(write('test', 'tests/a.test.ts', [], ['tests/a.test.ts'])).toMatch(/^not-writable: /);
  });

  it.each([
    ['builder', 'src/a.ts', /^allowed$/],
    ['builder', join(clone, 'src/a.ts'), /^allowed$/],
    ['builder', 'tests/a.test.ts', /^allowed$/],
    ['test', 'tests/a.test.ts', /^allowed$/],
    ['spec', 'specs/12-x/spec.md', /^allowed$/],
    ['reviewer', 'specs/12-x/reports/verify.md', /^allowed$/],
    ['define', '.factory/brief.md', /^allowed$/],
    ['release', '.factory/releases/v1.md', /^allowed$/],
    // Off the role's files.
    ['intake', 'src/a.ts', /^no-write: refused: the intake role writes no files$/],
    ['nobody', 'src/a.ts', /^no-write: /],
    [
      'builder',
      'src/b.ts',
      /not-writable: refused: src\/b\.ts: not a file the builder role writes; it writes src\/a\.ts, /,
    ],
    ['builder', 'src/x/y.ts', /^not-writable: /],
    ['test', 'src/a.ts', /^not-writable: /],
    ['test', 'tests/helpers/a.ts', /^not-writable: /],
    [
      'spec',
      'src/a.ts',
      /not-writable: .*it writes specs\/12-x\/spec\.md, specs\/12-x\/checklists/,
    ],
    ['reviewer', 'specs/12-x/reports/security.md', /^not-writable: /],
    // Protected, even when the task lists it, in any letter case.
    ['builder', 'specs/12-x/tasks.md', /protected: .*the dispatcher ticks tasks\.md/],
    ['builder', 'specs/12-X/TASKS.md', /^protected: /],
    [
      'builder',
      '.github/workflows/x.yml',
      /protected: refused: \.github\/workflows\/x\.yml: no session writes it/,
    ],
    ['define', '.github/workflows/x.yml', /^protected: /],
    ['define', 'specs/12-x/.station.json', /^protected: /],
    ['define', 'specs/12-x/events.jsonl', /^protected: /],
    ['define', '.factory/events/a.jsonl', /^protected: /],
    ['define', 'docs/Claude.MD', /^protected: /],
    ['builder', 'AGENTS.md', /^protected: /],
    ['define', 'docs/agents.MD', /^protected: /],
    ['define', '.specify/memory/constitution.md', /^protected: /],
    ['define', '.git/config', /^protected: /],
    ['define', '.env', /protected: .*\(\*\*\/\.env\*\)/],
    ['builder', 'src/.env.local', /^protected: /],
    ['builder', '.factory/brief.md', /^protected: /],
    // Outside the clone, by the path named or by where it resolves.
    [
      'define',
      '/tmp/x',
      /outside: refused: \/tmp\/x: outside the repository; write only inside it/,
    ],
    ['define', '../other/x', /^outside: /],
    ['define', '~/.factory/verified/ledger', /^outside: /],
    // A record there would silence an alert or pass for Intake's events (T030, T086).
    ['define', '~/.factory/alerts/owner/project/a.json', /^outside: /],
    ['builder', join(home, '.factory/alerts/owner/project/a.json'), /^outside: /],
    ['test', '../../../.factory/alerts/owner/project/a.json', /^outside: /],
    ['define', '~/.factory/items/owner/project/42/events.jsonl', /^outside: /],
    ['define', '.', /^outside: /],
    ['builder', 'linked/x.ts', /^outside: /],
    ['builder', 'src/key.ts', /^outside: /],
    ['builder', 'src/dangling.ts', /unresolved: refused: .*dangling\.ts is a symlink to nothing/],
  ])('%s writes %j', (role, path, expected) => {
    expect(write(role, path)).toMatch(expected);
  });

  it("compares the task's files as written, never as patterns", () => {
    expect(write('builder', 'src/b.ts', ['src/**', '**'])).toMatch(/^not-writable: /);
    expect(write('builder', 'src/a.ts', ['./src/a.ts'])).toBe('allowed');
  });
});

describe('the read guard: no secret, by the path named or the file it resolves to (T085, T075)', () => {
  it.each([
    ['builder', 'Read', 'src/a.ts', undefined, /^allowed$/],
    ['nobody', 'Read', 'src/a.ts', undefined, /^allowed$/],
    ['builder', 'Grep', 'src', undefined, /^allowed$/],
    ['builder', 'Read', 'specs/12-x/events.jsonl', undefined, /^allowed$/],
    ['builder', 'Grep', undefined, undefined, /^allowed$/],
    // The approval key, secret stores and .env files, also through a symlink (AC-074).
    [
      'builder',
      'Read',
      '~/.factory/keys/approve_ed25519',
      undefined,
      /secret: refused: ~\/\.factory\/keys\/approve_ed25519: no session reads it \(~\/\.factory\/\*\*\)/,
    ],
    ['reviewer', 'Grep', join(home, '.factory'), undefined, /^secret: /],
    ['builder', 'Glob', '~/.ssh', undefined, /^secret: /],
    ['builder', 'Read', '.env', undefined, /^secret: /],
    [
      'builder',
      'Read',
      'src/key.ts',
      undefined,
      /secret: refused: src\/key\.ts: no session reads it \(~\/\.ssh\/\*\*\)/,
    ],
    ['builder', 'Read', 'src/dangling.ts', undefined, /^unresolved: /],
    // The kernel's own folders, which show the session's environment, by name or real path.
    [
      'intake',
      'Read',
      '/proc/self/environ',
      undefined,
      /system: refused: \/proc\/self\/environ: no session reads \/proc, \/sys or \/dev/,
    ],
    ['intake', 'Grep', '/proc', undefined, /^system: /],
    ['intake', 'Glob', '/sys', undefined, /^system: /],
    ['builder', 'Read', '/dev/stdin', undefined, /^system: /],
    ['builder', 'Read', 'src/environ.ts', undefined, /^system: /],
    ['builder', 'Read', '../../../../../../../../proc/1/environ', undefined, /^system: /],
    // A search folder that holds a secret, and a Grep glob that names one.
    [
      'builder',
      'Glob',
      '~',
      undefined,
      /search: refused: ~: it holds ~\/\.factory\/\*\*, which no session reads; search inside the repository/,
    ],
    ['builder', 'Grep', join(home, '.config'), undefined, /^search: /],
    ['builder', 'Grep', '/', undefined, /^search: /],
    // Any Grep glob: an include glob overrides ripgrep's ignore and hidden-file rules.
    [
      'builder',
      'Grep',
      'src',
      '*',
      /search: refused: a Grep glob also searches gitignored and hidden files, such as \.env\*; narrow the search with type \(such as ts\) or path instead/,
    ],
    ...['.env*', '**/.env.local', '{.env,x}', '*.ts', '?env*', '[.]env*', '\\.env*', '*.local'].map(
      (glob) => ['builder', 'Grep', 'src', glob, /^search: refused: a Grep glob/],
    ),
    ['builder', 'Grep', 'src', '', /^search: refused: a Grep glob/],
    // The Reviewer and the event logs.
    [
      'reviewer',
      'Read',
      'specs/12-x/events.jsonl',
      undefined,
      /events: refused: specs\/12-x\/events\.jsonl: the Reviewer does not read the event logs/,
    ],
    ['reviewer', 'Read', '.factory/events/a.jsonl', undefined, /^events: /],
    [
      'reviewer',
      'Grep',
      undefined,
      undefined,
      /events: refused: a Grep over .* reads the event logs/,
    ],
    ['reviewer', 'Grep', 'specs', undefined, /^events: /],
    ['reviewer', 'Grep', 'specs/12-x', undefined, /^events: /],
    ['reviewer', 'Grep', '.factory', undefined, /^events: /],
    ['reviewer', 'Grep', 'src', 'events.jsonl', /^search: refused: a Grep glob/],
    ['reviewer', 'Grep', 'src', undefined, /^allowed$/],
    ['reviewer', 'Glob', undefined, '**/*.ts', /^allowed$/],
  ] as [string, ReadInput['tool'], string | undefined, string | undefined, RegExp][])(
    '%s: %s %j %j',
    (role, tool, path, glob, expected) => {
      expect(read(role, tool, path, glob)).toMatch(expected);
    },
  );

  it("shows the session's path in a reason only through visible()", () => {
    expect(read('builder', 'Read', '.env\u001b[2J')).toContain('.env\\u{1b}[2J');
    expect(write('builder', 'src/\u202eb.ts')).toContain('src/\\u{202e}b.ts');
  });
});
