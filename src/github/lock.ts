// An issue's conversation lock. A locked issue takes comments from collaborators only, which is
// how the factory keeps outsiders off the Owner inbox (T030).
import { Fields, gh, numberArg, repoArg, type GhOptions } from './gh.js';

/** Whether the issue is locked. A read that fails, or says neither, throws. */
export async function isLocked(
  repo: string,
  issue: number,
  options: GhOptions = {},
): Promise<boolean> {
  const path = `repos/${repoArg(repo)}/issues/${numberArg(issue)}`;
  return Fields.of(await gh(['api', path], { ...options, json: true }), path).bool('locked');
}

export async function lockIssue(
  repo: string,
  issue: number,
  options: GhOptions = {},
): Promise<void> {
  await gh(['issue', 'lock', numberArg(issue), '--repo', repoArg(repo)], options);
}
