// The `--settings` file of one session (T061, T082), which the local launcher writes into the
// session's folder under `~/.factory/sessions/<id>/`, where no session can read or write it, since
// an edit to the sandbox's lists applies to a running session. Every fresh clone is an untrusted
// folder, where Claude Code drops the project settings' allow list while their hooks still run
// (T125's A1), so this file carries every rule the session needs: the role's sandbox block and
// shell rules (src/install/sandbox.ts), its other tools and the factory MCP tools its role file
// names, `Edit(...)` rules for exactly the session's writable paths, which `dontAsk` needs and
// which make Claude Code's own permission layer enforce the role's write column beside the path
// guard, and the role's own deny list, the other MCP tools included. It also keeps out every
// `CLAUDE.md` a session would otherwise load from the folders above its clone, the Owner's own
// and any under `node_modules` (A5-2), and carries every key of the installed factory's own
// settings, its full hook set included, so nothing depends on the release a branch pins; only
// its allow list is left out, so every allowed rule is the role's own.
//
// Rule paths are absolute (`//<path>`): a `/<path>` rule is read from the settings file's own
// folder, which here is not the clone.
import { dirname } from 'node:path';
import { RefusedError } from '../cli/env.js';
import { deniedWrites, type Policy } from '../guard/policy.js';
import { isPlainPath } from '../model/naming.js';
import type { RoleName } from '../model/types.js';
import { TEST_CONFIG } from '../stations/edges.js';
import { renderSandbox, type SandboxSettings, type SessionPaths } from './sandbox.js';
import { deniedTools, MCP_TOOLS, type Settings } from './settings.js';

export type SessionSettings = Omit<Settings, 'permissions'> &
  Omit<SandboxSettings, 'permissions'> & {
    permissions: Settings['permissions'] & { blockWritesOutsideWorkingDirectories: true };
    claudeMdExcludes: string[];
    autoMemoryEnabled: false;
    pluginConfigs: typeof INSTRUCTIONS;
  };

/**
 * Claude Code reads `AGENTS.md` too where no `CLAUDE.md` is, from 2.1.277. With this it is expected
 * to read none in a session, until T061's (124) probe records it.
 */
const INSTRUCTIONS = {
  'cc-plugin-agents-md@builtin': { options: { instructionFiles: 'claude-md' } },
} as const;

export interface SessionInput {
  role: RoleName;
  paths: SessionPaths;
  /** The item's feature folder, `specs/<issue>-<slug>`; empty for a role on a fixed branch. */
  feature: string;
  /** The task's files, or a conflict session's conflicted files. */
  files: readonly string[];
  /** The test files the clone had at launch, which Test may not change (T070). */
  tests: readonly string[];
  /** The installed factory's own settings, never the release the branch pins. */
  factory: Settings;
  /** The factory MCP tools the role file names, as `mcp__factory__<tool>`. */
  mcp: readonly string[];
}

/** A table path as a rule's: home and any-depth paths as they are, others in the clone. */
const rulePath = (path: string, clone: string) =>
  path.startsWith('~/') || path.startsWith('**/') ? path : `/${clone}/${path}`;

/** The role's write column with the session's feature folder and files filled in. */
function writable(policy: Policy, { role, feature, files }: SessionInput): string[] {
  // The task's files come from tasks.md, which the Planner writes.
  const bad = files.find((file) => !isPlainPath(file));
  if (bad !== undefined)
    throw new RefusedError(`task file ${JSON.stringify(bad)} is not a plain path`);
  return policy.roles[role].write.flatMap((pattern) => {
    if (pattern === '{task}') return [...files];
    // A new test file, by the installed release's patterns; the existing ones are denied.
    if (pattern === '{tests}') return TEST_CONFIG.include;
    if (pattern.includes('{feature}') && feature === '')
      throw new RefusedError(`${role} writes in a feature folder, and the session has none`);
    return [pattern.replaceAll('{feature}', feature)];
  });
}

/** `CLAUDE.md`, `CLAUDE.local.md` and `AGENTS.md` of every folder above the clone, up to `/`. */
function above(clone: string): string[] {
  const out: string[] = [];
  for (let dir = dirname(clone); ; dir = dirname(dir)) {
    const at = dir === '/' ? '' : dir;
    out.push(`${at}/CLAUDE.md`, `${at}/CLAUDE.local.md`, `${at}/AGENTS.md`);
    if (dir === '/') return out;
  }
}

export function renderSessionSettings(policy: Policy, input: SessionInput): SessionSettings {
  const { role, paths } = input;
  const { permissions: shell, ...sandbox } = renderSandbox(policy, role, paths);
  const own = policy.roles[role].tools.filter((t) => t !== 'Bash' && t !== 'Write' && t !== 'Edit');
  const factoryTools = MCP_TOOLS.map((name) => `mcp__factory__${name}`);
  const allow = [
    ...own,
    ...Object.keys(policy.keepTools),
    ...input.mcp,
    ...shell.allow,
    ...writable(policy, input).map((path) => `Edit(${rulePath(path, paths.clone)})`),
  ];
  const deny = [
    ...deniedTools(policy, role),
    // With --agent a session has only the MCP tools its role file names; denied as well.
    ...factoryTools.filter((tool) => !input.mcp.includes(tool)),
    ...(policy.roles[role].write.includes('{tests}')
      ? [...TEST_CONFIG.exclude, ...input.tests].map(
          (path) => `Edit(${rulePath(path, paths.clone)})`,
        )
      : []),
    ...deniedWrites(policy, role).map((path) => `Edit(${rulePath(path, paths.clone)})`),
    // A secret at any depth, such as `**/.env*`, as the path guard refuses it: a task may list one.
    ...policy.denyRead.filter((path) => !path.startsWith('~/')).map((path) => `Edit(${path})`),
    ...policy.denyRead.map((path) => `Read(${rulePath(path, paths.clone)})`),
    ...shell.deny,
    ...policy.denyShell.map((command) => `Bash(${command} *)`),
  ];
  // Every key of the factory's own settings, so nothing depends on the release the branch pins:
  // the rest win by precedence over the project's, and the deny list merges, which only adds. The
  // allow list is the role's own alone: one a later release adds to would reach every role.
  const { permissions: base, ...factory } = input.factory;
  return {
    ...factory,
    ...sandbox,
    permissions: {
      allow: [...new Set(allow)],
      deny: [...new Set([...base.deny, ...deny])],
      blockReadsOutsideWorkingDirectories: true,
      // Claude Code's own file tools write only inside the clone (2.1.314 and later).
      blockWritesOutsideWorkingDirectories: true,
    },
    claudeMdExcludes: [
      ...above(paths.clone),
      `${paths.home}/.claude/CLAUDE.md`,
      `${paths.home}/.claude/CLAUDE.local.md`,
      `${paths.home}/.claude/AGENTS.md`,
      `${paths.home}/.claude/rules/**`,
      `${paths.clone}/**/node_modules/**`,
    ],
    // No auto memory: notes a steered session saved would reach later sessions unguarded, and a
    // session loads only its CLAUDE.md, role, work item and input (constitution).
    autoMemoryEnabled: false,
    pluginConfigs: INSTRUCTIONS,
  };
}
