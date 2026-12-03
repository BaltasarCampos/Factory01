// The earlier record a view diffs from (T030, (131)). Under the Owner's account a comment can be
// reposted, edited or deleted, so its place among the others says nothing. The view rests on the
// nonce ledger, which names the comment of every record this laptop signed or verified, and takes
// the newest by its signed timestamp. It gives that record only when the ledger knows every record
// signed as late that verifies; otherwise, or when it cannot be relied on, the view shows the whole.
import type { ApprovalRecord } from '../model/types.js';
import type { ReleaseKeys } from './keys.js';
import type { LedgerLine } from './nonces.js';
import { extractFromComment, parse, RecordError } from './record.js';
import { signatureHolds, type PostedComment } from './verify.js';

/** A ledger line whose record cannot be read as the one the ledger names. */
export interface Unread {
  comment: string;
  how: 'gone' | 'edited' | 'signed with a revoked key';
}

export type Newest =
  | { status: 'none' }
  | { status: 'record'; record: ApprovalRecord }
  | { status: 'unreliable'; why: string };

export interface LedgerView {
  /** The item's ledger lines, in the order the laptop recorded them. */
  lines: readonly LedgerLine[];
  comments: readonly PostedComment[];
  repo: string;
  issue: number;
  keys: ReleaseKeys;
  env?: NodeJS.ProcessEnv | undefined;
}

/** A comment's record for this item and its signed bytes; undefined when it holds none. */
function recordIn(comment: PostedComment, at: LedgerView) {
  try {
    const signed = extractFromComment(comment.body);
    const record = parse(signed.text);
    return record.repo === at.repo && record.issue === at.issue ? { signed, record } : undefined;
  } catch (err) {
    if (err instanceof RecordError) return undefined;
    throw err;
  }
}

/**
 * A line's record, or why it cannot be read. Under a revoked key neither its gate nor its time is
 * trusted: whoever holds that key can write both.
 */
function read(line: LedgerLine, at: LedgerView): ApprovalRecord | Unread {
  const { comment } = line;
  const found = at.comments.find((c) => c.id === comment);
  if (found === undefined) return { comment, how: 'gone' };
  const held = recordIn(found, at);
  if (held?.record.nonce !== line.nonce) return { comment, how: 'edited' };
  if (signatureHolds(held.signed, at.keys, at.env)) return held.record;
  const unrevoked = { ...at.keys, revokedKeys: '/dev/null' };
  const revoked = signatureHolds(held.signed, unrevoked, at.env);
  return { comment, how: revoked ? 'signed with a revoked key' : 'edited' };
}

/** Every record `wanted` picks among the item's comments that verifies, whatever the ledger says. */
export function verifiedRecords(
  at: LedgerView,
  wanted: (record: ApprovalRecord) => boolean,
): ApprovalRecord[] {
  return at.comments.flatMap((c) => {
    const held = recordIn(c, at);
    if (held === undefined || !wanted(held.record)) return [];
    return signatureHolds(held.signed, at.keys, at.env) ? [held.record] : [];
  });
}

/**
 * The newest record `wanted` picks, and every line that cannot be read. Such a line counts for
 * every view, since its gate is unknown, and as newer than every line before it, as its time is.
 */
export function newestRecord(
  at: LedgerView,
  wanted: (record: ApprovalRecord) => boolean,
): { newest: Newest; unread: Unread[] } {
  const unread: Unread[] = [];
  let lastUnread = -1;
  let best: { record: ApprovalRecord; at: number } | undefined;
  let tied = false;
  for (const [i, line] of at.lines.entries()) {
    const entry = read(line, at);
    if ('how' in entry) {
      unread.push(entry);
      lastUnread = i;
      continue;
    }
    if (!wanted(entry)) continue;
    // Canonical timestamps sort as text.
    const [time, newest] = [entry.timestamp, best?.record.timestamp];
    if (newest === undefined || time > newest) {
      best = { record: entry, at: i };
      tied = false;
    } else if (time === newest) tied = true;
  }
  const unreliable = (why: string) => ({ newest: { status: 'unreliable' as const, why }, unread });
  const later = unread.at(-1);
  if (later !== undefined && lastUnread > (best?.at ?? -1))
    return unreliable(`the record in comment ${later.comment} is ${later.how}`);
  // One signed no earlier that the ledger lacks: signed elsewhere, or the ledger new or lost.
  const unknown = at.comments.find((c) => {
    const held = recordIn(c, at);
    if (held === undefined || !wanted(held.record)) return false;
    if (at.lines.some((l) => l.nonce === held.record.nonce)) return false;
    if (best !== undefined && held.record.timestamp < best.record.timestamp) return false;
    return signatureHolds(held.signed, at.keys, at.env);
  });
  if (unknown !== undefined)
    return unreliable(
      `this laptop's nonce ledger lacks the record in comment ${unknown.id}, signed no earlier than any it knows`,
    );
  if (best === undefined) return { newest: { status: 'none' }, unread };
  if (tied) return unreliable(`two records are signed at ${best.record.timestamp}`);
  return { newest: { status: 'record', record: best.record }, unread };
}
