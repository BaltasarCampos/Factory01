// Appending events (R12, FR-028): one JSON line per event, added with fs.appendFile only, so
// earlier bytes are never rewritten. The writer fills `ts`; a caller's value is ignored.
import { constants } from 'node:fs';
import { mkdir, open } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { EnvironmentError } from '../cli/env.js';
import type { Event } from '../model/types.js';
import { redact } from './redact.js';
import { validateEvent } from './schema.js';

export type EventInput = Omit<Event, 'ts'>;

/** Pre-merge: the item's feature folder. Post-merge: the `claude/factory-log` working copy. */
export type LogTarget = { featureDir: string } | { factoryLog: string };

export function eventLogPath(target: LogTarget, ts: string): string {
  if ('featureDir' in target) return join(target.featureDir, 'events.jsonl');
  const month = new Date(ts).toISOString().slice(0, 7);
  return join(target.factoryLog, '.factory', 'events', `${month}.jsonl`);
}

/** The event as the writer makes it: `ts` from `now`, its text redacted, checked. */
export function makeEvent(input: EventInput, now: () => Date = () => new Date()): Event {
  const fields: EventInput & { ts?: unknown } = { ...input };
  delete fields.ts;
  return validateEvent({
    ts: now().toISOString(),
    ...fields,
    ...(fields.tool === undefined ? {} : { tool: redact(fields.tool) }),
    ...(fields.input_summary === undefined ? {} : { input_summary: redact(fields.input_summary) }),
    ...(fields.evidence === undefined ? {} : { evidence: redact(fields.evidence) }),
  });
}

export async function appendEvent(
  target: string | LogTarget,
  input: EventInput,
  now: () => Date = () => new Date(),
): Promise<Event> {
  const event = makeEvent(input, now);
  const path = typeof target === 'string' ? target : eventLogPath(target, event.ts);
  await mkdir(dirname(path), { recursive: true });
  // Never through a link. Readable by the Owner alone, whoever creates the log first (T061).
  const { O_APPEND, O_CREAT, O_NOFOLLOW, O_NONBLOCK, O_RDWR } = constants;
  const log = await open(path, O_RDWR | O_APPEND | O_CREAT | O_NOFOLLOW | O_NONBLOCK, 0o600);
  try {
    const stat = await log.stat();
    if (!stat.isFile()) throw new EnvironmentError(`${path} is not a regular file`);
    // A last line cut short (no newline) stays as it is; the new line starts on its own. Only the
    // last byte is read, however long the log.
    const last = Buffer.from('\n');
    if (stat.size > 0) await log.read(last, 0, 1, stat.size - 1);
    await log.appendFile(`${last[0] === 0x0a ? '' : '\n'}${JSON.stringify(event)}\n`);
  } finally {
    await log.close();
  }
  return event;
}
