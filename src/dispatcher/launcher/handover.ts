// The hand-over (T086, Owner decision 2026-12-17): once a session has ended, factory code outside
// every box takes its work into the factory's own clone, checks it there, makes the events commit
// and records the passing head, by the Stop hook's own steps. It goes by the launcher's values:
// the record it wrote, what its live check saw and the process group it holds, never
// `session.json`, `passed.json`, the settings or the config folder again.
import { lstatSync, realpathSync } from 'node:fs';
import { withDeadline } from '../../cli/deadline.js';
import { EnvironmentError } from '../../cli/env.js';
import { STOP_DEADLINE } from '../../hooks/session-commits.js';
import { sessionEvents, type SessionRecord } from '../../hooks/session.js';
import { CHECKERS, checkOutput, clearPassed } from '../../hooks/stop.js';

/** A session that ended well, as the launcher holds it. */
export interface Taken {
  record: SessionRecord;
  id: string;
  home: string;
  env: NodeJS.ProcessEnv;
  /** Whether the live check saw the passed record at the first assistant message. */
  checked: boolean;
  /** Whether nothing of the session's process group remains. */
  gone: () => Promise<boolean>;
}

/**
 * Why the session's work was refused, the check's finding, or undefined when none was; it throws
 * on a failure of the factory's own.
 */
export type Handover = (taken: Taken) => Promise<string | undefined>;

/** Whether `clone` is still a real folder at its own path: no symlink there or above it. */
function ownFolder(clone: string): boolean {
  if (lstatSync(clone, { throwIfNoEntry: false })?.isDirectory() !== true) return false;
  return realpathSync(clone) === clone;
}

export async function handOver(
  { record, id, home, env, checked, gone }: Taken,
  checkers = CHECKERS,
  limit = STOP_DEADLINE,
): Promise<string | undefined> {
  // A station with no check yet ends with no passing head.
  if (checkers[record.station] === undefined) return undefined;
  // The Stop hook's passing head stands for nothing once the session has ended.
  clearPassed(record.project, id, env);
  if (!checked)
    throw new EnvironmentError(
      'it ended with no assistant message, so its start check was never seen',
    );
  if (!(await gone())) throw new EnvironmentError('processes of its process group still run');
  if (!ownFolder(record.clone))
    return `the session's clone ${record.clone} is no longer a real folder at its own path`;
  // The factory appends its alerts there: never through a link.
  const log = sessionEvents(home, id);
  if (lstatSync(log, { throwIfNoEntry: false })?.isFile() === false)
    throw new EnvironmentError(`its log ${log} is not a regular file`);
  // The Stop hook's limit, so that a stalled `gh` or git ends as the factory's own failure.
  const check = () =>
    checkOutput(
      checkers,
      record,
      home,
      id,
      { cwd: record.clone, now: () => new Date(), env },
      { again: true, passed: () => true, handOver: true },
    );
  return withDeadline(limit, check, 'the hand-over');
}
