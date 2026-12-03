// Label and lock history of an issue (research R3): every page of the timeline, reduced to the
// events asked for, in `created_at` order. Pause state and gate checks are derived from this
// history, never from the labels an issue carries now (AC-076).
import type { LabelEvent } from '../pause/derive.js';
import { asList, Fields, gh, GhError, numberArg, repoArg, type GhOptions } from './gh.js';

export async function timeline(
  repo: string,
  issue: number,
  options: GhOptions = {},
): Promise<LabelEvent[]> {
  return labelEvents(await rawTimeline(repo, issue, options));
}

export interface LockEvent {
  event: 'locked' | 'unlocked';
  createdAt: string;
  /** The login that did it; absent for a deleted account. */
  actor?: string;
}

/** The issue's lock and unlock events, oldest first. */
export async function lockEvents(
  repo: string,
  issue: number,
  options: GhOptions = {},
): Promise<LockEvent[]> {
  return events(await rawTimeline(repo, issue, options), ['locked', 'unlocked'], () => ({}));
}

async function rawTimeline(repo: string, issue: number, options: GhOptions): Promise<unknown[]> {
  const path = `repos/${repoArg(repo)}/issues/${numberArg(issue)}/timeline`;
  return asList(await gh(['api', path, '--paginate'], { ...options, json: true }), path);
}

/** Label events among raw timeline items, sorted by time; ties keep their page order. */
export function labelEvents(items: readonly unknown[]): LabelEvent[] {
  return events(items, ['labeled', 'unlabeled'], (f) => ({ label: f.field('label').str('name') }));
}

/** The raw timeline items of these kinds, with their time and actor, sorted by time. */
function events<K extends string, T extends object>(
  items: readonly unknown[],
  kinds: readonly K[],
  more: (f: Fields) => T,
): (T & { event: K; createdAt: string; actor?: string })[] {
  const found: (T & { event: K; createdAt: string; actor?: string })[] = [];
  for (const item of items) {
    const f = Fields.of(item, 'timeline event');
    const event = kinds.find((k) => f.has('event') && f.str('event') === k);
    if (event === undefined) continue;
    const createdAt = f.str('created_at');
    if (Number.isNaN(Date.parse(createdAt))) {
      throw new GhError(`unexpected gh output: timeline event time ${JSON.stringify(createdAt)}`);
    }
    found.push({
      ...more(f),
      event,
      createdAt,
      // A deleted account shows as a null actor.
      ...(f.has('actor') ? { actor: f.login('actor') } : {}),
    });
  }
  return found
    .map((e, i) => ({ e, i, t: Date.parse(e.createdAt) }))
    .sort((a, b) => a.t - b.t || a.i - b.i)
    .map(({ e }) => e);
}
