// The failure record of local sessions (T061): one file per item and station under
// `~/.factory/failures/<owner>/<repo>/`, which no session can reach, naming the dispatcher's own
// manifest commit, written before that commit is pushed, and the installed factory's hash. Whether
// a branch tip is the dispatcher's comes from this record alone, never from `.station.json`, its
// trailers or its time. Written to a temporary file and renamed into place, so a reader sees the
// old record or the new one, never half of one; a missing file is no record, and any other
// failure to read one stops the pass, naming the file, never counting as none. Intake writes no
// manifest, so its record, `<item>-1.json`, has no head: main moving never resets it, and the
// dispatcher deletes it when the item leaves `new`.
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { EnvironmentError } from '../cli/env.js';
import type { Station } from '../model/types.js';
import { visible } from '../notify/summary.js';

export interface FailureRecord {
  /** The dispatcher's own manifest commit the record counts at; none in Intake's alone. */
  head?: string;
  /** The installed factory's hash when the manifest was issued (`factoryHash`). */
  factory: string;
  /** The attempts at `head`, each counted when it starts, before claude spawns. */
  count: number;
  /** The last failure at `head`, session text through `visible()` once. */
  last?: string;
  /** What the check found in that failed session's work, for the next one's prompt alone. */
  finding?: string;
  /** How the last attempt that settled ended; none while one runs. */
  outcome?: 'failed' | 'ended';
  /**
   * For that failed attempt, true or null only: true when its context was full, null covering
   * both not full and unknown.
   */
  context_full?: boolean | null;
  /** The id of the last session started at `head`, whose group tells whether it still runs. */
  session?: string;
}

/** Where local sessions' failure records live, and the installed factory's hash. */
export interface FailureRecords {
  home: string;
  factory: () => string;
}

/**
 * `recordIssued` refusing a manifest on the dispatcher's own spent one, `head`: the item holds,
 * with one alert per head, and the pass goes on with other items (T061).
 */
export class StackRefused extends EnvironmentError {
  readonly head: string;
  constructor(message: string, head: string) {
    super(message);
    this.head = head;
  }
}

const why = (err: unknown) => visible(err instanceof Error ? err.message : String(err));
const OUT = 'delete it, by its path, to start its count again';

/**
 * The record's file for `repo`, exactly `owner/name` in GitHub's name characters, neither part
 * `.` or `..`, both lower-cased, since GitHub names ignore case.
 */
export function repoParts(repo: string): [string, string] {
  const parts = repo.toLowerCase().split('/');
  const [owner = '', name = ''] = parts;
  if (parts.length !== 2 || !/^[a-z0-9-]+$/.test(owner) || !/^(?!\.\.?$)[a-z0-9._-]+$/.test(name))
    throw new EnvironmentError(
      `${visible(repo)} is not a GitHub owner/name: it has no failure record`,
    );
  return [owner, name];
}

export function failureFile(home: string, repo: string, item: number, station: Station) {
  const [owner, name] = repoParts(repo);
  return join(home, '.factory', 'failures', owner, name, `${String(item)}-${String(station)}.json`);
}

/** Whether `file` is Intake's record, the one with no head. */
const intakeFile = (file: string) => basename(file).endsWith('-1.json');

/** Whether `value` is a record for `file`: what is read, and what may be written. */
function isRecord(value: unknown, file: string): value is FailureRecord {
  const record = (value ?? {}) as Record<string, unknown>;
  const fields = [
    'head',
    'factory',
    'count',
    'last',
    'finding',
    'session',
    'outcome',
    'context_full',
  ];
  return (
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(record).every((key) => fields.includes(key)) &&
    (intakeFile(file)
      ? record.head === undefined
      : typeof record.head === 'string' && /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(record.head)) &&
    typeof record.factory === 'string' &&
    /^[0-9a-f]{64}$/.test(record.factory) &&
    Number.isSafeInteger(record.count) &&
    (record.count as number) >= 0 &&
    (record.last === undefined || typeof record.last === 'string') &&
    (record.finding === undefined || typeof record.finding === 'string') &&
    (record.outcome === undefined || record.outcome === 'failed' || record.outcome === 'ended') &&
    (record.context_full === undefined ||
      record.context_full === null ||
      typeof record.context_full === 'boolean') &&
    (record.session === undefined ||
      (typeof record.session === 'string' && /^[0-9A-Za-z-]{1,64}$/.test(record.session)))
  );
}

/** The record at `file`; undefined when there is none. */
export function readFailureRecord(file: string): FailureRecord | undefined {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new EnvironmentError(`the failure record ${file} cannot be read: ${why(err)}; ${OUT}`);
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (err) {
    throw new EnvironmentError(`the failure record ${file} is not JSON: ${why(err)}; ${OUT}`);
  }
  if (!isRecord(value, file))
    throw new EnvironmentError(`the failure record ${file} is malformed; ${OUT}`);
  return value;
}

/**
 * Writes `text` as `file` by rename, whole on disk before it, and the rename itself on disk
 * after: a power cut leaves the old file or the new, never an empty one (T061, deferred (14)).
 * The file is 0600 and its folders 0700; a failure throws, leaving no temporary file.
 */
export function replaceFile(file: string, text: string): void {
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const fd = openSync(temp, 'wx', 0o600);
    try {
      writeFileSync(fd, text);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, file);
    const folder = openSync(dirname(file), 'r');
    try {
      fsyncSync(folder);
    } finally {
      closeSync(folder);
    }
  } catch (err) {
    try {
      rmSync(temp, { force: true });
    } catch {
      // Its folder cannot be reached either: there is no temporary file to remove.
    }
    throw err;
  }
}

/**
 * Writes the record by rename; one the reader would refuse, or one that cannot be written, throws,
 * naming the file, so a bad record never stops every later pass.
 */
export function writeFailureRecord(file: string, record: FailureRecord): void {
  if (!isRecord(record, file))
    throw new EnvironmentError(
      `the failure record ${file} is not written: ${visible(JSON.stringify(record))} is malformed`,
    );
  try {
    replaceFile(file, `${JSON.stringify(record, null, 2)}\n`);
  } catch (err) {
    throw new EnvironmentError(
      `the failure record ${file} cannot be written: ${why(err)}; check that ${dirname(file)} can be written and its disk has free space, then run the factory again`,
    );
  }
}

/**
 * The dispatcher's manifest commit `head` on `parent`, about to be pushed for a local session: a
 * new record, count 0, so a failure to write it stops the pass before the push. The record there
 * is read first, and one that names `parent` is the factory's own spent manifest, which a new one
 * never stacks on, since that would wipe its count.
 */
export function recordIssued(
  records: FailureRecords,
  at: { repo: string; item: number; station: Station },
  head: string,
  parent: string,
): void {
  const file = failureFile(records.home, at.repo, at.item, at.station);
  if (readFailureRecord(file)?.head === parent)
    throw new StackRefused(
      `no manifest is pushed on ${parent.slice(0, 12)}: the failure record ${file} names it as the dispatcher's own manifest, which a new one never stacks on; ${OUT}`,
      parent,
    );
  writeFailureRecord(file, { head, factory: records.factory(), count: 0 });
}

/**
 * The session about to start at `head`, the record's: the attempt is counted and its id goes in
 * the record before it can run, so a factory stopped mid-session still has it counted, and a
 * record that cannot be read, names another head or cannot be written refuses it, as does a
 * clone the launcher checked at another head, `launched`, uncounted. Under a newly installed
 * factory the count starts again. Intake's, with no head, counts from no record and never
 * compares its clone, since main moving never resets it.
 */
export function recordSession(
  records: FailureRecords,
  at: { repo: string; item: number; station: Station },
  head: string | undefined,
  session: string,
  launched: string,
): void {
  const file = failureFile(records.home, at.repo, at.item, at.station);
  const record = readFailureRecord(file);
  if (head !== undefined && record?.head !== head)
    throw new EnvironmentError(
      `the failure record ${file} does not name ${head.slice(0, 12)}, the manifest this session starts on; run the factory again`,
    );
  if (head !== undefined && launched !== head)
    throw new EnvironmentError(
      `the session's clone is at ${visible(launched.slice(0, 12))}, not ${head.slice(0, 12)}, which ${file} names: the branch moved after its manifest was issued; run the factory again`,
    );
  const factory = records.factory();
  const count = (record?.factory === factory ? record.count : 0) + 1;
  // A new attempt has no outcome yet.
  const kept = {
    ...(record === undefined ? {} : lastOf(record)),
    ...(record?.finding === undefined ? {} : { finding: record.finding }),
    ...(head === undefined ? {} : { head }),
  };
  writeFailureRecord(file, { ...kept, factory, count, session });
}

/** The record's last failure, the one field an attempt carries over from the one before it. */
const lastOf = (record: FailureRecord) => (record.last === undefined ? {} : { last: record.last });

/**
 * How session `session` at `head` ended, once it has (T061): a failure keeps its text, through
 * `visible()` once, and whether its context was full, null when unknown; a session that ended well
 * keeps the last failure before it. A record that no longer names that head and session refuses.
 */
export function recordOutcome(
  records: FailureRecords,
  at: { repo: string; item: number; station: Station },
  head: string | undefined,
  session: string,
  outcome: { failure: string; contextFull?: boolean; finding?: string } | 'ended',
): void {
  const file = failureFile(records.home, at.repo, at.item, at.station);
  const record = readFailureRecord(file);
  if (record === undefined || record.head !== head || record.session !== session)
    throw new EnvironmentError(
      `the failure record ${file} no longer names session ${visible(session)} at ${head?.slice(0, 12) ?? 'Intake'}, so its outcome is not recorded; run the factory again`,
    );
  const { factory, count } = record;
  const rest = {
    ...lastOf(record),
    ...(head === undefined ? {} : { head }),
    factory,
    count,
    session,
  };
  writeFailureRecord(
    file,
    outcome === 'ended'
      ? { ...rest, outcome: 'ended' }
      : {
          ...rest,
          outcome: 'failed',
          last: visible(outcome.failure),
          ...(outcome.finding === undefined ? {} : { finding: outcome.finding }),
          context_full: outcome.contextFull ?? null,
        },
  );
}

/**
 * Intake's record for `item`, deleted once the item leaves `new`, whatever the mode: a failure to
 * delete it throws, naming the file, so the item stays in `new` with its count (T061).
 */
export function clearIntake(records: FailureRecords, repo: string, item: number): void {
  const file = failureFile(records.home, repo, item, 1);
  try {
    rmSync(file, { force: true });
  } catch (err) {
    throw new EnvironmentError(
      `the failure record ${file} cannot be deleted as #${String(item)} leaves new: ${why(err)}; delete it, by its path, then run the factory again`,
    );
  }
}

/** The dispatcher's own manifest at a tip, by its record, read from `file`. */
export interface OwnTip {
  state: 'running' | 'spent';
  count: number;
  record: FailureRecord;
  file: string;
}

/**
 * What the record says of `tip` in local mode: running while the group of the session it last
 * started there runs, spent when nothing of it runs, and a new head when it names another commit
 * or there is none. Under a newly installed factory its count reads as 0, with nothing written.
 */
export function tipState(
  records: FailureRecords,
  at: { repo: string; item: number; station: Station },
  tip: string,
  /** Whether the session with this id, its folder under this home, still runs. */
  running: (home: string, session: string) => boolean,
): { state: 'new' } | OwnTip {
  const file = failureFile(records.home, at.repo, at.item, at.station);
  const record = readFailureRecord(file);
  if (record?.head !== tip) return { state: 'new' };
  const count = record.factory === records.factory() ? record.count : 0;
  const live = record.session !== undefined && running(records.home, record.session);
  return { state: live ? 'running' : 'spent', count, record, file };
}

/** The files of one folder the hash's walk keeps: `under` is its path from the root. */
export interface Kept {
  files: Map<string, Buffer>;
  under: string;
}

/**
 * A SHA-256 over every file of `folders` under `root`, each by its path from `root` and its
 * contents, in a fixed sorted order, so a renamed or moved file changes it too; a symlink is
 * hashed as its link, never followed. Anything else, or anything that cannot be read, throws,
 * naming it: never an empty or partial hash.
 */
export function factoryHash(root: string, folders: readonly string[], keep?: Kept): string {
  const hash = createHash('sha256');
  const named = <T>(path: string, read: () => T): T => {
    try {
      return read();
    } catch (err) {
      throw new EnvironmentError(
        `the installed factory cannot be hashed: ${join(root, path)}: ${why(err)}; reinstall the pinned release, or remove that file if it is not the factory's`,
      );
    }
  };
  const add = (path: string): void => {
    const entries = named(path, () => readdirSync(join(root, path), { withFileTypes: true }));
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const at = `${path}/${entry.name}`;
      if (entry.isDirectory()) add(at);
      else if (entry.isSymbolicLink()) {
        const link = named(at, () => readlinkSync(join(root, at)));
        hash.update(`${JSON.stringify(['link', at, link])}\n`);
      } else if (entry.isFile()) {
        const bytes = named(at, () => readFileSync(join(root, at)));
        hash.update(`${JSON.stringify(['file', at, bytes.length])}\n`).update(bytes);
        if (keep !== undefined && at.startsWith(`${keep.under}/`)) keep.files.set(at, bytes);
      } else
        named(at, () => {
          throw new Error('it is not a regular file, a folder or a symlink');
        });
    }
  };
  for (const folder of folders) add(folder);
  return hash.digest('hex');
}

/**
 * The factory's hash under `root`, taken now, once: what a long run records is the release it
 * started with. A failure to take it is raised only when the hash is needed. `keep` gets the
 * bytes of every file under its folder, by its path from `root`, read in the same walk.
 */
export function hashOnce(root: string, folders: readonly string[], keep?: Kept): () => string {
  try {
    const hash = factoryHash(root, folders, keep);
    return () => hash;
  } catch (err) {
    return () => {
      throw err;
    };
  }
}
