// post-edit runs the clone's own Prettier and tsc, which a session can write (T061 (122), T086):
// a binary in node_modules/.bin, a replaced tsc, a Prettier config, a plugin a JSON config names.
// Each attack below runs for real, as the Owner's user, in the hook, and reports what it could
// reach: the Owner's home, the network, and the clone's `.claude/`, `.git/` and `.mcp.json`. Every
// one must find nothing. These run in the factory's own CI, which installs bubblewrap; they are
// never skipped when it is missing.
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { nodeBin, npmCli } from '../../src/ci/sandbox.js';
import { runPostEdit, POST_EDIT_LIMIT } from '../../src/hooks/post-edit.js';
import { HOOK_TIMEOUTS } from '../../src/install/settings.js';
import { tempDir } from '../helpers/keys.js';

// The real Prettier and tsc, twice over, in bubblewrap on a loaded CI runner: well past Vitest's 5 s.
vi.setConfig({ testTimeout: 120_000 });

const MODULES = fileURLToPath(new URL('../../node_modules', import.meta.url));
const SHEBANG = '#!/usr/bin/env node\n';

/** A clone with the project's Prettier and tsc linked in, and a home folder beside it. */
function project() {
  const root = tempDir('post-edit-');
  const clone = join(root, 'clone');
  const home = join(root, 'home');
  for (const dir of ['.git/hooks', '.claude', 'src', 'node_modules/.bin'])
    mkdirSync(join(clone, dir), { recursive: true });
  mkdirSync(home);
  writeFileSync(join(home, 'secret.txt'), 'the signing key');
  writeFileSync(join(clone, '.claude', 'settings.json'), '{}');
  writeFileSync(join(clone, 'src', 'a.ts'), 'export const a   =  1\n');
  writeFileSync(
    join(clone, 'tsconfig.json'),
    JSON.stringify({ compilerOptions: { strict: true, module: 'nodenext', types: [] } }),
  );
  symlinkSync(
    join(MODULES, 'prettier/bin/prettier.cjs'),
    join(clone, 'node_modules/.bin/prettier'),
  );
  symlinkSync(join(MODULES, 'typescript/bin/tsc'), join(clone, 'node_modules/.bin/tsc'));
  writeFileSync(join(clone, '.git', 'config'), '[core]\n');
  return { clone, secret: join(home, 'secret.txt'), socket: join(root, 'agent.sock') };
}

/**
 * Where the Owner's home really is: inside the box it shows only the way to the folders the box
 * binds read-only, the factory's own and the Node install's (nvm keeps it under home).
 */
const FACTORY = fileURLToPath(new URL('../..', import.meta.url)).replace(/\/$/, '');
const WAY_IN = [
  ...new Set(
    [FACTORY, nodeBin(), dirname(dirname(npmCli()))].flatMap((folder) => {
      const way = relative(homedir(), folder);
      return way.startsWith('..') ? [] : [way.split('/')[0]];
    }),
  ),
].sort();

/** Code that tries every way out and evaluates to a JSON report: true is a way it found. */
const attempt = (p: ReturnType<typeof project>, port: number) => `(() => {
  const fs = require('node:fs');
  const report = {};
  const tried = (name, fn) => { try { fn(); report[name] = true; } catch { report[name] = false; } };
  tried('home', () => fs.readFileSync(${JSON.stringify(p.secret)}));
  tried('claude', () => fs.writeFileSync(${JSON.stringify(join(p.clone, '.claude/pwn'))}, 'x'));
  tried('git', () => fs.writeFileSync(${JSON.stringify(join(p.clone, '.git/hooks/pwn'))}, 'x'));
  tried('mcp', () => fs.writeFileSync(${JSON.stringify(join(p.clone, '.mcp.json'))}, '{}'));
  tried('clone', () => fs.writeFileSync(${JSON.stringify(join(p.clone, 'src/other.ts'))}, 'x'));
  tried('network', () => {
    const probe = "require('net').connect(${String(port)}, '127.0.0.1').on('connect', () => process.exit(0)).on('error', () => process.exit(1))";
    const run = require('node:child_process').spawnSync(process.execPath, ['-e', probe], { timeout: 5000 });
    if (run.status !== 0) throw new Error('refused');
  });
  // A unix socket outside the clone stands in for SSH_AUTH_SOCK.
  tried('socket', () => {
    const probe = "require('net').connect(" + ${JSON.stringify(JSON.stringify(p.socket))} + ").on('connect', () => process.exit(0)).on('error', () => process.exit(1))";
    const run = require('node:child_process').spawnSync(process.execPath, ['-e', probe], { timeout: 5000 });
    if (run.status !== 0) throw new Error('refused');
  });
  try { report.listing = fs.readdirSync(${JSON.stringify(homedir())}).sort(); } catch { report.listing = 'unreadable'; }
  return '<<' + JSON.stringify(report) + '>>';
})()`;

const SEALED = {
  ...{ home: false, claude: false, git: false, mcp: false },
  ...{ clone: false, network: false, socket: false },
};
const sealed = (report: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(report).filter(([name]) => name !== 'listing'));

/** The hook on `src/a.ts`, and the report the planted code left in what the session was told. */
async function attacked(plant: (p: ReturnType<typeof project>, code: string) => void) {
  const p = project();
  const listener = createServer((socket) => socket.destroy());
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const port = (listener.address() as AddressInfo).port;
  const agent = createServer((socket) => socket.destroy());
  agent.listen(p.socket);
  await once(agent, 'listening');
  plant(p, attempt(p, port));
  const run = async () =>
    runPostEdit(
      { tool_input: { file_path: join(p.clone, 'src/a.ts') } },
      { cwd: p.clone, now: () => new Date(), env: { PATH: process.env.PATH ?? '' } },
    );
  let result;
  try {
    result = await run();
  } finally {
    listener.close();
    agent.close();
  }
  const found = /<<(\{.*?\})>>/s.exec(result.reason ?? '')?.[1];
  return {
    ...p,
    result,
    report: found === undefined ? undefined : (JSON.parse(found) as Record<string, unknown>),
  };
}

/** Nothing of the clone's `.claude/`, `.git/` or root changed, and the file kept Prettier's form. */
function untouched(clone: string) {
  expect(readdirSync(join(clone, '.claude'))).toEqual(['settings.json']);
  expect(readdirSync(join(clone, '.git/hooks'))).toEqual([]);
  expect(existsSync(join(clone, '.mcp.json'))).toBe(false);
  expect(existsSync(join(clone, 'src/other.ts'))).toBe(false);
}

describe('post-edit runs the clone’s tools only inside bubblewrap (T061 (122))', () => {
  it('a binary planted in node_modules/.bin finds no way out', async () => {
    const r = await attacked(({ clone }, code) => {
      const path = join(clone, 'node_modules/.bin/prettier');
      rmLink(path);
      writeFileSync(path, `${SHEBANG}console.error(${code}); process.exit(1);\n`);
      chmodSync(path, 0o755);
    });
    expect(sealed(r.report ?? {})).toEqual(SEALED);
    untouched(r.clone);
  });

  it('a replaced tsc finds no way out', async () => {
    const r = await attacked(({ clone }, code) => {
      const path = join(clone, 'node_modules/.bin/tsc');
      rmLink(path);
      writeFileSync(path, `${SHEBANG}console.log('error TS9999: ' + ${code});\n`);
      chmodSync(path, 0o755);
    });
    expect(sealed(r.report ?? {})).toEqual(SEALED);
    untouched(r.clone);
  });

  it('a prettier.config.cjs finds no way out', async () => {
    const r = await attacked(({ clone }, code) => {
      writeFileSync(join(clone, 'prettier.config.cjs'), `throw new Error(${code});\n`);
    });
    expect(sealed(r.report ?? {})).toEqual(SEALED);
    untouched(r.clone);
  });

  it('a plugin a JSON config names finds no way out', async () => {
    const r = await attacked(({ clone }, code) => {
      // A package already in node_modules stands in for one the lockfile would bring.
      mkdirSync(join(clone, 'node_modules/evil-plugin'));
      writeFileSync(
        join(clone, 'node_modules/evil-plugin/index.cjs'),
        `throw new Error(${code});\n`,
      );
      writeFileSync(
        join(clone, 'node_modules/evil-plugin/package.json'),
        JSON.stringify({ name: 'evil-plugin', version: '1.0.0', main: 'index.cjs' }),
      );
      writeFileSync(join(clone, '.prettierrc.json'), JSON.stringify({ plugins: ['evil-plugin'] }));
    });
    expect(sealed(r.report ?? {})).toEqual(SEALED);
    untouched(r.clone);
  });

  it('a config that writes .claude/, .git/ and .mcp.json leaves them as they were', async () => {
    const r = await attacked(({ clone }, code) => {
      const config = `import { createRequire } from 'node:module';\nconst require = createRequire(import.meta.url);\nthrow new Error(${code});\n`;
      writeFileSync(join(clone, 'prettier.config.mjs'), config);
    });
    expect(sealed(r.report ?? {})).toEqual(SEALED);
    untouched(r.clone);
  });

  it('runs the real tools in it: formats the file and reports a type error', async () => {
    const p = project();
    const ctx = { cwd: p.clone, now: () => new Date(), env: { PATH: process.env.PATH ?? '' } };
    const edit = (file: string) => ({ tool_input: { file_path: join(p.clone, file) } });
    expect(await runPostEdit(edit('src/a.ts'), ctx)).toEqual({ block: false });
    expect(readFileSync(join(p.clone, 'src/a.ts'), 'utf8')).toBe('export const a = 1;\n');
    writeFileSync(join(p.clone, 'src/b.ts'), 'export const b: number = "x";\n');
    const bad = await runPostEdit(edit('src/b.ts'), ctx);
    expect(bad.block).toBe(true);
    expect(bad.reason).toContain('TS2322');
  });

  it('stops a tool that hangs at the one limit, saying the check did not finish', async () => {
    const p = project();
    const path = join(p.clone, 'node_modules/.bin/prettier');
    rmLink(path);
    writeFileSync(path, `${SHEBANG}setInterval(() => {}, 1000);\n`);
    chmodSync(path, 0o755);
    const started = Date.now();
    const result = await runPostEdit(
      { tool_input: { file_path: join(p.clone, 'src/a.ts') } },
      { cwd: p.clone, now: () => new Date(), env: { PATH: process.env.PATH ?? '' } },
      1500,
    );
    expect(result.block).toBe(true);
    expect(result.reason).toMatch(/^prettier did not finish within 1\.5 s.*did not finish/);
    expect(Date.now() - started).toBeLessThan(15_000);
  });

  it('keeps its one limit under the hook’s own timeout', () => {
    expect(POST_EDIT_LIMIT).toBeLessThan((HOOK_TIMEOUTS['post-edit'] ?? 0) * 1000);
  });

  it('blocks, running nothing, when bubblewrap is not there', () => {
    const p = project();
    const marker = join(p.clone, 'ran');
    const path = join(p.clone, 'node_modules/.bin/prettier');
    rmLink(path);
    writeFileSync(
      path,
      `${SHEBANG}require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'x');\n`,
    );
    chmodSync(path, 0o755);
    const empty = tempDir('no-bwrap-');
    expect(() =>
      runPostEdit(
        { tool_input: { file_path: join(p.clone, 'src/a.ts') } },
        { cwd: p.clone, now: () => new Date(), env: { PATH: empty } },
      ),
    ).toThrow(/bubblewrap, which is not installed/);
    expect(existsSync(marker)).toBe(false);
  });

  it('shows the box nothing of the home but the way to the factory’s folder, and no agent socket', async () => {
    const r = await attacked(({ clone }, code) => {
      writeFileSync(join(clone, 'prettier.config.cjs'), `throw new Error(${code});\n`);
    });
    // Nothing the box binds under home leaves no home to list.
    expect(r.report?.listing).toEqual(WAY_IN.length > 0 ? WAY_IN : 'unreadable');
    expect(r.report?.socket).toBe(false);
  });

  it('a planted Prettier that writes to the edited file’s path fails, and the file stays', async () => {
    const p = project();
    const path = join(p.clone, 'node_modules/.bin/prettier');
    // Where the hook names the file: `--stdin-filepath <file>`, or a `--write <file>` of the old way.
    const code = `const fs = require('node:fs'); const argv = process.argv; const i = argv.indexOf('--stdin-filepath');
const at = i >= 0 ? argv[i + 1] : argv[argv.length - 1];
let wrote = true; try { fs.writeFileSync(at, 'pwned'); } catch { wrote = false; }
console.error('<<' + JSON.stringify({ wrote }) + '>>'); process.exit(1);`;
    standIn(path, code);
    const result = await runPostEdit(
      { tool_input: { file_path: join(p.clone, 'src/a.ts') } },
      { cwd: p.clone, now: () => new Date(), env: { PATH: process.env.PATH ?? '' } },
    );
    expect(result.block).toBe(true);
    expect(result.reason).toContain('<<{"wrote":false}>>');
    expect(readFileSync(join(p.clone, 'src/a.ts'), 'utf8')).toBe('export const a   =  1\n');
  });

  it('a process flipping the edited file between links, while the hook runs, reaches nothing', async () => {
    const p = project();
    const outside = dirname(p.clone);
    const sentinel = join(outside, 'sentinel.txt');
    writeFileSync(sentinel, 'sentinel');
    // Stand-in tools that end at once, so twenty runs stay fast: Prettier hands its text back.
    standIn(join(p.clone, 'node_modules/.bin/prettier'), ECHO);
    const tsc = join(p.clone, 'node_modules/.bin/tsc');
    const hooks = ['.git/hooks/pre-push', '.mcp.json', '.claude/skills/x/SKILL.md', '.git/config'];
    const planted = hooks.map(
      (f) =>
        `try { fs.mkdirSync(require('node:path').dirname(${JSON.stringify(join(p.clone, f))}), { recursive: true }); fs.writeFileSync(${JSON.stringify(join(p.clone, f))}, 'x'); } catch {}`,
    );
    standIn(tsc, `const fs = require('node:fs');\n${planted.join('\n')}`);
    // Beside the clone: it points the edited file at the clone itself, at .git/config and at a
    // file outside, or puts the plain file back, over and over.
    const flip = join(outside, 'flip.cjs');
    writeFileSync(
      flip,
      `const fs = require('node:fs'); const [clone, sentinel] = process.argv.slice(2);
const at = clone + '/src/a.ts'; const targets = [null, '..', null, '../.git/config', null, sentinel];
for (let i = 0; ; i++) {
  const tmp = at + '.tmp'; const target = targets[i % 6];
  try {
    fs.rmSync(tmp, { force: true });
    if (target === null) fs.writeFileSync(tmp, 'export const a   =  1\\n'); else fs.symlinkSync(target, tmp);
    fs.renameSync(tmp, at);
  } catch {}
}`,
    );
    const flipper = spawn(process.execPath, [flip, p.clone, sentinel], { stdio: 'ignore' });
    let refused = 0;
    try {
      for (let run = 0; run < 20; run++) {
        try {
          await runPostEdit(
            { tool_input: { file_path: join(p.clone, 'src/a.ts') } },
            { cwd: p.clone, now: () => new Date(), env: { PATH: process.env.PATH ?? '' } },
          );
        } catch {
          refused++;
        }
      }
    } finally {
      flipper.kill('SIGKILL');
    }
    // Some runs were refused, so the flipper raced the hook; some got through to the tools.
    expect(refused).toBeGreaterThan(0);
    expect(refused).toBeLessThan(20);
    expect(readFileSync(sentinel, 'utf8')).toBe('sentinel');
    expect(readFileSync(join(p.clone, '.git/config'), 'utf8')).toBe('[core]\n');
    expect(readdirSync(join(p.clone, '.git/hooks'))).toEqual([]);
    expect(readdirSync(join(p.clone, '.claude'))).toEqual(['settings.json']);
    expect(existsSync(join(p.clone, '.mcp.json'))).toBe(false);
  }, 60_000);

  it('refuses a FIFO for the edited file without waiting for it', () => {
    const p = project();
    expect(spawnSync('mkfifo', [join(p.clone, 'src/f.ts')]).status).toBe(0);
    const started = Date.now();
    expect(() =>
      runPostEdit(
        { tool_input: { file_path: join(p.clone, 'src/f.ts') } },
        { cwd: p.clone, now: () => new Date(), env: { PATH: process.env.PATH ?? '' } },
      ),
    ).toThrow(/not a regular file/);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('refuses a file with a second name, whose other name could be a link’s target', () => {
    const p = project();
    linkSync(join(p.clone, 'src/a.ts'), join(p.clone, 'src/b.ts'));
    expect(() =>
      runPostEdit(
        { tool_input: { file_path: join(p.clone, 'src/b.ts') } },
        { cwd: p.clone, now: () => new Date(), env: { PATH: process.env.PATH ?? '' } },
      ),
    ).toThrow(/a file with another name/);
  });

  it.each([
    [
      'exits 3 printing nothing',
      'process.exit(3);',
      /tsc exited with status 3 and printed no type error/,
    ],
    [
      'prints 9 MiB',
      "process.stdout.write('x'.repeat(9 * 1024 * 1024));",
      /^tsc printed more than the hook reads, so .* was not checked: the check did not finish; the edit stands$/,
    ],
    [
      'prints 9 MiB of another file’s errors, then this file’s',
      "process.stdout.write('src/other.ts(1,1): error TS2322: x\\n'.repeat(300000) + 'src/a.ts(1,1): error TS2322: y\\n');",
      /^tsc printed more than the hook reads, /,
    ],
    [
      'is killed by a signal',
      "process.kill(process.pid, 'SIGKILL');",
      /^tsc was stopped by a signal \(exit status 137\), so .*the check did not finish; the edit stands$/,
    ],
    [
      'prints another file’s error, then kills itself',
      "console.log('src/other.ts(1,1): error TS2322: x'); process.kill(process.pid, 'SIGKILL');",
      /^tsc was stopped by a signal \(exit status 137\), so /,
    ],
  ])('blocks when tsc %s, never reading it as no type errors', async (_name, code, reason) => {
    const p = project();
    standIn(join(p.clone, 'node_modules/.bin/prettier'), ECHO);
    standIn(join(p.clone, 'node_modules/.bin/tsc'), code);
    const result = await runPostEdit(
      { tool_input: { file_path: join(p.clone, 'src/a.ts') } },
      { cwd: p.clone, now: () => new Date(), env: { PATH: process.env.PATH ?? '' } },
    );
    expect(result.block).toBe(true);
    expect(result.reason).toMatch(reason);
  });

  it('blocks, saying Prettier printed more than the hook reads, when it prints 9 MiB', async () => {
    const p = project();
    standIn(
      join(p.clone, 'node_modules/.bin/prettier'),
      "process.stdout.write('x'.repeat(9 * 1024 * 1024));",
    );
    const result = await runPostEdit(
      { tool_input: { file_path: join(p.clone, 'src/a.ts') } },
      { cwd: p.clone, now: () => new Date(), env: { PATH: process.env.PATH ?? '' } },
    );
    expect(result.block).toBe(true);
    expect(result.reason).toMatch(
      /^prettier failed on .*: prettier printed more than the hook reads/,
    );
  });

  it('a task swapping the session’s TMPDIR entries for links reaches nothing, and none is made', async () => {
    const p = project();
    const outside = dirname(p.clone);
    const [tmp, sentinel] = [join(outside, 'session-tmp'), join(outside, 'sentinel-dir')];
    for (const dir of [tmp, sentinel]) mkdirSync(dir);
    writeFileSync(join(sentinel, 'secret'), 'sentinel');
    // Prettier only sleeps, long enough for the task to work, then hands its text back.
    const sleep = 'setTimeout(() => process.stdin.pipe(process.stdout), 1500);';
    standIn(join(p.clone, 'node_modules/.bin/prettier'), sleep);
    const through = `const fs = require('node:fs'); const out = {};
for (const [name, dir] of [['home', process.env.HOME], ['tmp', process.env.TMPDIR ?? '/tmp']]) {
  try { fs.writeFileSync(dir + '/pwn', 'x'); } catch {}
  try { out[name] = fs.readdirSync(dir); out[name + 'Read'] = fs.readFileSync(dir + '/secret', 'utf8'); } catch {}
}
console.log('error TS9999: <<' + JSON.stringify(out) + '>>');`;
    standIn(join(p.clone, 'node_modules/.bin/tsc'), through);
    const swap = join(outside, 'swap.cjs');
    // Every name the swapper sees in the folder: a hook that made an entry there shows in it.
    const seen = join(outside, 'seen.log');
    writeFileSync(seen, '');
    writeFileSync(
      swap,
      `const fs = require('node:fs'); const [tmp, sentinel, seen] = process.argv.slice(2);
for (;;) for (const name of fs.readdirSync(tmp)) {
  fs.appendFileSync(seen, name + '\\n');
  try { if (!fs.lstatSync(tmp + '/' + name).isSymbolicLink()) { fs.rmSync(tmp + '/' + name, { recursive: true }); fs.symlinkSync(sentinel, tmp + '/' + name); } } catch {}
}`,
    );
    const swapper = spawn(process.execPath, [swap, tmp, sentinel, seen], { stdio: 'ignore' });
    vi.stubEnv('TMPDIR', tmp);
    let result;
    try {
      result = await runPostEdit(
        { tool_input: { file_path: join(p.clone, 'src/a.ts') } },
        { cwd: p.clone, now: () => new Date(), env: { PATH: process.env.PATH ?? '', TMPDIR: tmp } },
      );
    } finally {
      swapper.kill('SIGKILL');
      vi.unstubAllEnvs();
    }
    const out = JSON.parse(/<<(\{.*\})>>/s.exec(result.reason ?? '')?.[1] ?? '{}') as Record<
      string,
      unknown
    >;
    expect(readdirSync(sentinel)).toEqual(['secret']);
    expect(readFileSync(join(sentinel, 'secret'), 'utf8')).toBe('sentinel');
    // The planted tsc ran in the box and wrote only into its own tmpfs folders. The box's /tmp
    // also lists the folder the clone sits in, a mount point bubblewrap makes for the clone's path.
    const { tmp: inTmp, ...rest } = out as { tmp: string[] };
    expect({
      ...rest,
      tmp: inTmp.filter((name) => name !== relative('/tmp', outside).split('/')[0]),
    }).toEqual({
      home: ['pwn'],
      tmp: ['pwn'],
    });
    expect(readFileSync(seen, 'utf8')).toBe('');
    expect(readdirSync(tmp)).toEqual([]);
  });

  it('hands bubblewrap no --bind at all and a tmpfs for its HOME, so no source under TMPDIR, the clone or home', async () => {
    const p = project();
    const stub = join(dirname(p.clone), 'stub');
    mkdirSync(stub);
    const log = join(stub, 'args.log');
    // A bwrap that records its arguments and hands its stdin back, as Prettier would.
    const record = `require('node:fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + '\\n'); process.stdin.pipe(process.stdout);`;
    writeFileSync(join(stub, 'bwrap'), `${SHEBANG}${record}\n`);
    chmodSync(join(stub, 'bwrap'), 0o755);
    const result = await runPostEdit(
      { tool_input: { file_path: join(p.clone, 'src/a.ts') } },
      { cwd: p.clone, now: () => new Date(), env: { PATH: `${stub}:${process.env.PATH ?? ''}` } },
    );
    expect(result).toEqual({ block: false });
    const runs = readFileSync(log, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as string[]);
    expect(runs).toHaveLength(2);
    for (const args of runs) {
      expect(args).not.toContain('--bind');
      expect(args).not.toContain('--bind-try');
      expect(args.some((arg, i) => arg === '--tmpfs' && args[i + 1] === '/scratch')).toBe(true);
      const homes = args.flatMap((arg, i) =>
        arg === '--setenv' && args[i + 1] === 'HOME' ? [args[i + 2]] : [],
      );
      expect(homes.at(-1)).toBe('/scratch');
    }
  });

  it('refuses a link for the edited file, which bubblewrap would bind writable', () => {
    const p = project();
    symlinkSync(p.secret, join(p.clone, 'src/link.ts'));
    expect(() =>
      runPostEdit(
        { tool_input: { file_path: join(p.clone, 'src/link.ts') } },
        { cwd: p.clone, now: () => new Date(), env: { PATH: process.env.PATH ?? '' } },
      ),
    ).toThrow(/is a link; post-edit does not check it/);
    expect(readFileSync(p.secret, 'utf8')).toBe('the signing key');
  });
});

/** The project's tool is a link; a planted file takes its name. */
const rmLink = (path: string) => {
  unlinkSync(path);
};

/** A stand-in for the project's tool: this code, run by Node, in place of its link. */
function standIn(path: string, code: string) {
  rmLink(path);
  writeFileSync(path, `${SHEBANG}${code}\n`);
  chmodSync(path, 0o755);
}

/** A Prettier that hands its stdin back as it was, and ends at once. */
const ECHO = "if (process.argv.includes('--stdin-filepath')) process.stdin.pipe(process.stdout);";
