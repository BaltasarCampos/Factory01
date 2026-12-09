// Station prompts (T072; Owner decisions 2026-10-20, after T124): rendered from the pinned
// release's `factory/prompts/`, each carrying the steps of the commands its station runs, in
// order. A command's steps are its `factory/skills/<command>/SKILL.md` with the frontmatter
// dropped and the station's input where `$ARGUMENTS` stands. No role has the Skill tool, so
// nothing depends on a session finding or choosing a command, and the local and cloud launchers
// send the same text. Placeholders are filled in one pass, so text from the issue is never
// expanded again, and every untrusted value goes in a code fence it cannot close.
import { spawnSync } from 'node:child_process';
import { EnvironmentError, RefusedError } from '../cli/env.js';
import { branchFeatureDir } from '../model/naming.js';
import type { Station, Tier } from '../model/types.js';
import { clean, visible } from '../notify/summary.js';

/** A file of the release, by its path under `factory/`. */
export type ReleaseFile = (path: string) => string;

/**
 * The pinned release cannot render the station's prompt: the clone lacks its commit, or the
 * release a file or a correct one. Only this holds the item; any other failure stops the pass.
 */
export class ReleaseIncomplete extends RefusedError {}

const incorrect = (path: string, why: string) =>
  new ReleaseIncomplete(
    `factory/${path}: ${why}; pin a release on main with a correct factory/${path}`,
  );

/**
 * The release pinned at `sha`, read from git objects in the factory clone, never a checkout. A
 * commit the clone lacks, or a file the release lacks, refuses with its way out; any other git
 * failure is an error, never a missing file (T061).
 */
export function pinnedRelease(factory: string, sha: string, env = process.env): ReleaseFile {
  const git = (args: readonly string[], ok: readonly number[] = [0]) => {
    // Hooks and fsmonitor off, so a command added here later runs none of the clone's.
    const off = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false'];
    const r = spawnSync('git', [...off, ...args], { cwd: factory, env, encoding: 'utf8' });
    if (r.error === undefined && r.status !== null && ok.includes(r.status))
      return { status: r.status, out: r.stdout };
    const why = r.error?.message ?? (r.stderr.trim().split('\n')[0] || `exit ${String(r.status)}`);
    throw new EnvironmentError(
      `git ${args.join(' ')} failed in the factory clone ${factory}: ${visible(why)}`,
    );
  };
  const pin = sha.slice(0, 12);
  return (path) => {
    // Exit 1 alone is a commit the clone lacks.
    if (git(['rev-parse', '--verify', '-q', `${sha}^{commit}`], [0, 1]).status === 1)
      throw new ReleaseIncomplete(
        `the factory clone ${factory} has no commit ${pin}, the release pinned on main: fetch the factory clone`,
      );
    const listed = git(['--literal-pathspecs', 'ls-tree', '-z', sha, '--', `factory/${path}`]).out;
    const oid = /^100(?:644|755) blob ([0-9a-f]+)\t/.exec(listed)?.[1];
    if (oid === undefined)
      throw new ReleaseIncomplete(
        `the release pinned at ${pin} has no factory/${path}: pin a release on main that has it`,
      );
    return git(['cat-file', 'blob', oid]).out;
  };
}

const PROMPT_FILES: Readonly<Record<Station, string>> = {
  0: 'station-0-define.md',
  1: 'station-1-intake.md',
  2: 'station-2-specify.md',
  3: 'station-3-plan.md',
  4: 'station-4-build.md',
  5: 'station-5-verify.md',
  6: 'station-6-integrate.md',
  7: 'station-7-release.md',
  8: 'station-8-operate.md',
};

/** The commands each station runs, in order; station 3's prompt then fixes analyze's findings. */
export const STATION_COMMANDS: Readonly<Partial<Record<Station, readonly string[]>>> = {
  2: ['speckit-specify'],
  3: ['speckit-plan', 'speckit-tasks', 'speckit-analyze'],
  4: ['speckit-implement'],
};

/** How every step after the first begins. */
export const QUESTIONS_OPEN = 'If the previous step left questions open, end your session.';

export interface PromptFacts {
  station: Station;
  repo: string;
  issue: number;
  title: string;
  body: string;
  /** The branch the session works on. */
  branch: string;
  /** The item's branch, `claude/<issue>-<slug>`, which names its feature folder. */
  itemBranch?: string;
  tier?: Tier;
  /** Verify: the files the pull request changes. */
  changed?: readonly string[];
  /** Release: main's commits since the last deploy, as a git range. */
  range?: string;
  /** Define: the Owner's pitch; without one, Define starts from the adopted code (T159). */
  pitch?: string;
  /** Specify and Plan: the Owner's answers to apply, as `A<n>. <answer>` lines (T180). */
  answers?: readonly string[];
  /** Build: why the Builder gets its task again, the factory's own words (T174). */
  failure?: string;
}

const ADOPTED =
  'This repository was adopted: the existing code on main is your input. Read it before asking.';

/**
 * Untrusted `text` in a code fence longer than any backtick run inside it, so no line of the
 * text can close the fence (CommonMark) and pass for the prompt's own words.
 */
export function fenced(text: string): string {
  const longest = (text.match(/`+/g) ?? []).reduce((most, run) => Math.max(most, run.length), 0);
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return `${fence}text\n${text}\n${fence}`;
}

/** Where a command takes its input; a `$ARGUMENTS` anywhere else is refused. */
const INPUT_BLOCK = '```text\n$ARGUMENTS\n```';

/** A command's steps: no frontmatter, headings one level down, `input` fenced for `$ARGUMENTS`. */
function commandSteps(text: string, input: string, path: string): string {
  const body = text.replace(/^---\n[\s\S]*?\n---\n/, '').replace(/^(#+) /gm, '#$1 ');
  const parts = body.split(INPUT_BLOCK);
  if (parts.some((part) => part.includes('$ARGUMENTS')))
    throw incorrect(path, '$ARGUMENTS outside its input block');
  return parts.join(fenced(input)).trim();
}

function fill(template: string, vars: Readonly<Record<string, string>>, path: string): string {
  return template.replace(/\{\{([a-z]+)\}\}/g, (_match, name: string) => {
    const value = vars[name];
    if (value === undefined) throw incorrect(path, `no value for {{${name}}}`);
    return value;
  });
}

export function stationPrompt(read: ReleaseFile, f: PromptFacts): string {
  const title = clean(f.title).replace(/\s+/g, ' ').trim();
  const item = `#${String(f.issue)} ${title}`;
  const answers = (f.answers ?? []).map((line) => clean(line).replace(/\s+/g, ' ').trim());
  // With the Owner's answers, Specify applies them through clarify instead of writing the spec.
  const clarify = f.station === 2 && answers.length > 0;
  const told =
    answers.length > 0 ? answers.join('\n') : f.station === 2 ? clean(f.body).trim() : '';
  const input = told === '' ? item : `${item}\n\n${told}`;
  const names = clarify ? ['speckit-clarify'] : (STATION_COMMANDS[f.station] ?? []);
  const commands = names.map((name, i) => {
    const skill = `skills/${name}/SKILL.md`;
    const steps = commandSteps(read(skill), input, skill);
    return `## Step ${String(i + 1)}: ${name}\n\n${i === 0 ? '' : `${QUESTIONS_OPEN}\n\n`}${steps}`;
  });
  const feature = branchFeatureDir(f.itemBranch ?? f.branch) ?? '';
  const changed = (f.changed ?? []).map(visible);
  const pitch =
    f.pitch === undefined
      ? ADOPTED
      : `The Owner's pitch, also in \`.factory/define/pitch.md\`:\n\n${fenced(clean(f.pitch).trim())}`;
  const path = `prompts/${PROMPT_FILES[f.station]}`;
  // No unfenced title or body: a template has only `{{item}}` and `{{input}}` for them.
  const vars = {
    repo: f.repo,
    issue: String(f.issue),
    item: fenced(item),
    input: pitch,
    tier: f.tier === undefined ? 'not confirmed' : String(f.tier),
    branch: f.branch,
    feature,
    changed: changed.length > 0 ? fenced(changed.join('\n')) : 'None.',
    range: f.range ?? 'origin/main',
    note: `.factory/releases/${feature.slice('specs/'.length)}.md`,
    failure: f.failure ?? '',
    commands: commands.join('\n\n'),
  };
  return `${fill(read(path), vars, path).trim()}\n`;
}
