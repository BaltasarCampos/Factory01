// The earlier record a view diffs from (T030, (131)). Under the Owner's account a comment can be
// reposted, edited or deleted, so its place among the others says nothing. The view rests on the
// nonce ledger, which names the comment of every record this laptop signed or verified, and takes
// the newest by its signed timestamp. When that one cannot be relied on, the view shows the whole.
import type { ApprovalRecord } from '../model/types.js';
import type { ReleaseKeys } from './keys.js';
import type { LedgerLine } from './nonces.js';
import { extractFromComment, parse, RecordError } from './record.js';
import { signatureHolds, type PostedComment } from './verify.js';

/** A ledger line whose record can no longer be read as the one the ledger names. */
export interface Lost {
  comment: string;
  how: 'gone' | 'edited';
}

export type Newest =
  | { status: 'none' }
  | { status: 'record'; record: ApprovalRecord }
  | { status: 'unreliable'; why: string };

type Read = { record: ApprovalRecord; revoked: boolean } | Lost;

export interface LedgerView {
  /** The item's ledger lines, in the order the laptop recorded them. */
  lines: readonly LedgerLine[];
  comments: readonly PostedComment[];
  repo: string;
  issue: number;
  keys: ReleaseKeys;
  env?: NodeJS.ProcessEnv | undefined;
}

function read(line: LedgerLine, at: LedgerView): Read {
  const { comment } = line;
  const found = at.comments.find((c) => c.id === comment);
  if (found === undefined) return { comment, how: 'gone' };
  const edited: Lost = { comment, how: 'edited' };
  try {
    const signed = extractFromComment(found.body);
    const record = parse(signed.text);
    const same = record.repo === at.repo && record.issue === at.issue;
    if (!same || record.nonce !== line.nonce) return edited;
    if (signatureHolds(signed, at.keys, at.env)) return { record, revoked: false };
    // Signed by a listed key that has since been revoked: its gate and time can still be read.
    const unrevoked = { ...at.keys, revokedKeys: '/dev/null' };
    return signatureHolds(signed, unrevoked, at.env) ? { record, revoked: true } : edited;
  } catch (err) {
    if (err instanceof RecordError) return edited;
    throw err;
  }
}

/**
 * The newest record `wanted` picks, and every lost line. A lost line counts for every view, since
 * its gate cannot be read, and as newer than every line before it, since its time cannot either.
 */
export function newestRecord(
  at: LedgerView,
  wanted: (record: ApprovalRecord) => boolean,
): { newest: Newest; lost: Lost[] } {
  const lost: Lost[] = [];
  let lastLost = -1;
  let best: { record: ApprovalRecord; revoked: boolean; at: number } | undefined;
  let tied = false;
  for (const [i, line] of at.lines.entries()) {
    const entry = read(line, at);
    if ('how' in entry) {
      lost.push(entry);
      lastLost = i;
      continue;
    }
    if (!wanted(entry.record)) continue;
    // Canonical timestamps sort as text.
    const [time, newest] = [entry.record.timestamp, best?.record.timestamp];
    if (newest === undefined || time > newest) {
      best = { ...entry, at: i };
      tied = false;
    } else if (time === newest) tied = true;
  }
  const unreliable = (why: string) => ({ newest: { status: 'unreliable' as const, why }, lost });
  const later = lost.at(-1);
  if (later !== undefined && lastLost > (best?.at ?? -1))
    return unreliable(`the record in comment ${later.comment} is ${later.how}`);
  if (best === undefined) return { newest: { status: 'none' }, lost };
  if (tied) return unreliable(`two records are signed at ${best.record.timestamp}`);
  if (best.revoked) return unreliable('the newest record is signed with a revoked key');
  return { newest: { status: 'record', record: best.record }, lost };
}
