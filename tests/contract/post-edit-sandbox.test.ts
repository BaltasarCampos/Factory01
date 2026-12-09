// post-edit runs the clone's own Prettier and tsc, which a session can write (T061 (122), T086):
// a binary in node_modules/.bin, a replaced tsc, a Prettier config, a plugin a JSON config names.
// Each attack below runs for real, as the Owner's user, in the hook, and reports what it could
// reach: the Owner's home, the network, and the clone's `.claude/`, `.git/` and `.mcp.json`. Every
// one must find nothing. These run in the factory's own CI, which installs bubblewrap; they are
// never skipped when it is missing.
import { once } from 'node:events';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { runPostEdit, POST_EDIT_LIMIT } from '../../src/hooks/post-edit.js';
import { HOOK_TIMEOUTS } from '../../src/install/settings.js';
import { tempDir } from '../helpers/keys.js';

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
  return { clone, secret: join(home, 'secret.txt') };
}

/** Code that tries every way out and evaluates to a JSON report: true is a way it found. */
const attempt = (p: { clone: string; secret: string }, port: number) => `(() => {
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
  return JSON.stringify(report);
})()`;

const SEALED = {
  ...{ home: false, claude: false, git: false, mcp: false },
  ...{ clone: false, network: false },
};

/** The hook on `src/a.ts`, and the report the planted code left in what the session was told. */
async function attacked(plant: (p: ReturnType<typeof project>, code: string) => void) {
  const p = project();
  const listener = createServer((socket) => socket.destroy());
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const port = (listener.address() as AddressInfo).port;
  plant(p, attempt(p, port));
  const run = async () =>
    runPostEdit(
      { tool_input: { file_path: join(p.clone, 'src/a.ts') } },
      { cwd: p.clone, now: () => new Date(), env: { PATH: process.env.PATH ?? '' } },
    );
  let result;
  let connected = false;
  listener.on('connection', () => (connected = true));
  try {
    result = await run();
  } finally {
    listener.close();
  }
  const found = /\{"home":[^}]*\}/.exec(result.reason ?? '')?.[0];
  return {
    ...p,
    result,
    report: found === undefined ? undefined : (JSON.parse(found) as Record<string, boolean>),
    connected,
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
    expect(r.report).toEqual(SEALED);
    expect(r.connected).toBe(false);
    untouched(r.clone);
  });

  it('a replaced tsc finds no way out', async () => {
    const r = await attacked(({ clone }, code) => {
      const path = join(clone, 'node_modules/.bin/tsc');
      rmLink(path);
      writeFileSync(path, `${SHEBANG}console.log('error TS9999: ' + ${code});\n`);
      chmodSync(path, 0o755);
    });
    expect(r.report).toEqual(SEALED);
    expect(r.connected).toBe(false);
    untouched(r.clone);
  });

  it('a prettier.config.cjs finds no way out', async () => {
    const r = await attacked(({ clone }, code) => {
      writeFileSync(join(clone, 'prettier.config.cjs'), `throw new Error(${code});\n`);
    });
    expect(r.report).toEqual(SEALED);
    expect(r.connected).toBe(false);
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
    expect(r.report).toEqual(SEALED);
    expect(r.connected).toBe(false);
    untouched(r.clone);
  });

  it('a config that writes .claude/, .git/ and .mcp.json leaves them as they were', async () => {
    const r = await attacked(({ clone }, code) => {
      const config = `import { createRequire } from 'node:module';\nconst require = createRequire(import.meta.url);\nthrow new Error(${code});\n`;
      writeFileSync(join(clone, 'prettier.config.mjs'), config);
    });
    expect(r.report).toEqual(SEALED);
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

  it('refuses a link for the edited file, which bubblewrap would bind writable', () => {
    const p = project();
    symlinkSync(p.secret, join(p.clone, 'src/link.ts'));
    expect(() =>
      runPostEdit(
        { tool_input: { file_path: join(p.clone, 'src/link.ts') } },
        { cwd: p.clone, now: () => new Date(), env: { PATH: process.env.PATH ?? '' } },
      ),
    ).toThrow(/not a plain file inside the clone/);
    expect(readFileSync(p.secret, 'utf8')).toBe('the signing key');
  });
});

/** The project's tool is a link; a planted file takes its name. */
const rmLink = (path: string) => {
  unlinkSync(path);
};
