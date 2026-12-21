// The session's record (T086): what the launcher issued a session, written before launch under
// `~/.factory/sessions/<session_id>/session.json`, where no session can read or write (slice 28-4).
// The hooks take the role, item, station, feature folder, task files, clone, model and role version
// from it, never from the clone's `.station.json`, config or role files, which a session's shell can
// change, nor from the hook input's `agent_type`; so do the factory's MCP tools, with the project's
// repository and inbox issue. A missing or malformed record is an error, and the caller blocks.
// The session's events go to `events.jsonl` beside it, never into the clone; factory code copies
// them into the feature's log or the factory log afterwards (slice 28-5).
import { closeSync, constants, fstatSync, openSync, readFileSync, readSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { appendEvent, type EventInput } from '../events/append.js';
import { sessionFields } from '../events/schema.js';
import { REPO } from '../model/config.js';
import { ROLE_STATION, type RoleName, type Station } from '../model/types.js';

/** A hook cannot determine what it needs; the caller blocks. */
export class HookError extends Error {
  override name = 'HookError';
}

export interface SessionRecord {
  role: RoleName;
  /** Issue number; 0 for project-level work. */
  item: number;
  station: Station;
  /** The item's feature folder, `specs/<issue>-<slug>`; empty for a role on a fixed branch. */
  feature: string;
  /** The task's files, or a conflict session's conflicted files. */
  files: string[];
  /** The session's clone, by its real path. */
  clone: string;
  /** The factory's own clone of the project, the dispatcher's, by its real path. */
  project: string;
  /** The role's model and role version as launched, for the session's events. */
  model: string;
  role_version: string;
  /** The project's repository and inbox issue, from main's config as launched. */
  repo: string;
  inbox_issue: number;
  /** The branch the dispatcher issued, and the commit the session's clone was made from. */
  branch: string;
  head: string;
  /** The test files in the clone at launch, which Test may not change (T070). */
  tests: string[];
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The folder of the session's own files under `~/.factory/`. */
export const sessionFolder = (home: string, session: string) =>
  join(home, '.factory', 'sessions', session);

/**
 * The folder the factory's own `gh` keeps its configuration in during a session. The session's
 * environment names another, in its temporary folder, which its shell can write: a `config.yml`
 * there with `http_unix_socket` sends gh's requests, the token included, to a socket of the
 * session's choosing. No shell or file tool reaches the session's folder (Owner decision
 * 2026-12-21).
 */
export const ghConfigDir = (home: string, session: string) =>
  join(sessionFolder(home, session), 'gh');

/** The session's own event log, beside its record. */
export const sessionEvents = (home: string, session: string) =>
  join(sessionFolder(home, session), 'events.jsonl');

/** The session-start hook's record that the session's start was checked and passed. */
export const passedPath = (home: string, session: string) =>
  join(sessionFolder(home, session), 'passed.json');

/**
 * The folder the box mounts over the session's own (dispatcher/launcher/box.ts). Inside the box
 * the two paths above are the session's; code outside it reads and writes these.
 */
export const boxFolder = (home: string, session: string) =>
  join(sessionFolder(home, session), 'box');
export const boxedEvents = (home: string, session: string) =>
  join(boxFolder(home, session), 'events.jsonl');
export const boxedPassed = (home: string, session: string) =>
  join(boxFolder(home, session), 'passed.json');

/** The hook input's `session_id`, when it is a session id and so names no other folder. */
export function sessionId(session: unknown): string {
  if (typeof session !== 'string' || !UUID.test(session))
    throw new HookError(`hook input session_id ${JSON.stringify(session)} is not a session id`);
  return session;
}

export function readSessionRecord(home: string, given: unknown): SessionRecord {
  const session = sessionId(given);
  const path = join(sessionFolder(home, session), 'session.json');
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new HookError(`the session's record ${path} could not be read: ${String(error)}`);
  }
  const r = (typeof value === 'object' && value !== null ? value : {}) as Record<string, unknown>;
  const checks: [string, boolean][] = [
    ['role', sessionFields.role(r.role)],
    ['item', sessionFields.item(r.item)],
    // The role's own station: no session runs another station's check with its permissions.
    ['station', sessionFields.station(r.station) && r.station === ROLE_STATION[r.role as RoleName]],
    ['feature', typeof r.feature === 'string'],
    ['files', Array.isArray(r.files) && r.files.every((f) => typeof f === 'string')],
    ['clone', typeof r.clone === 'string' && isAbsolute(r.clone)],
    ['project', typeof r.project === 'string' && isAbsolute(r.project)],
    ['model', sessionFields.model(r.model)],
    ['role_version', sessionFields.role_version(r.role_version)],
    ['repo', typeof r.repo === 'string' && REPO.test(r.repo)],
    ['inbox_issue', Number.isSafeInteger(r.inbox_issue) && (r.inbox_issue as number) > 0],
    ['branch', typeof r.branch === 'string' && r.branch !== ''],
    ['head', typeof r.head === 'string' && /^[0-9a-f]{40}$/.test(r.head)],
    ['tests', Array.isArray(r.tests) && r.tests.every((f) => typeof f === 'string')],
  ];
  const problem = checks.find(([, ok]) => !ok)?.[0];
  if (problem !== undefined) throw new HookError(`the session's record ${path}: bad ${problem}`);
  return r as unknown as SessionRecord;
}

/** The most a passed record holds: it is one short line. */
const MAX_PASSED = 4096;

/**
 * Whether the session-start hook passed this session: its passed record names it. Only a missing
 * record is "not passed"; any other read error is thrown, never read as either answer. The session
 * can write where it lies, so it is never followed as a link nor waited on as a FIFO, and only a
 * short regular file is read.
 */
export function hasPassed(
  home: string,
  session: string,
  path = passedPath(home, session),
): boolean {
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = constants;
  let fd: number;
  try {
    fd = openSync(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  let text: string;
  try {
    if (!fstatSync(fd).isFile()) throw new HookError(`${path} is not a regular file`);
    // One byte more than a record holds, whatever the file grows to after the check above.
    const bytes = Buffer.alloc(MAX_PASSED + 1);
    let got = 0;
    for (let n = 1; n > 0 && got < bytes.length; got += n)
      n = readSync(fd, bytes, got, bytes.length - got, got);
    if (got > MAX_PASSED) throw new HookError(`${path} is too large to be a passed record`);
    text = bytes.subarray(0, got).toString('utf8');
  } finally {
    closeSync(fd);
  }
  try {
    return (JSON.parse(text) as { session?: unknown } | null)?.session === session;
  } catch {
    return false;
  }
}

/** An event of the session, its facts from the record. */
export function recordEvent<T extends Pick<EventInput, 'kind'> & Partial<EventInput>>(
  r: SessionRecord,
  session: string,
  fields: T,
) {
  const base = { item: r.item, station: r.station, role: r.role, session };
  return { ...base, role_version: r.role_version, model: r.model, ...fields } satisfies EventInput;
}

/** Appends a `blocked` event to the session's own log; says why when it cannot. */
export async function logBlocked(
  r: SessionRecord,
  home: string,
  session: string,
  fields: { tool: string; input_summary: string },
  now: () => Date,
): Promise<string> {
  try {
    const event = recordEvent(r, session, { kind: 'blocked', ...fields });
    await appendEvent(sessionEvents(home, session), event, now);
    return '';
  } catch (error) {
    return ` (the blocked event was not written: ${error instanceof Error ? error.message : String(error)})`;
  }
}
