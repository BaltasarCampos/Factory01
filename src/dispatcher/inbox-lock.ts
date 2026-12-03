// The inbox stays locked (T030, T084): each pass reads the lock, and one found unlocked is locked
// again with the factory's own `gh` login, with one alert per unlock that names what the timeline
// shows of it. Only a re-lock that fails halts the line, so unlocking cannot stop the factory.
import { isLocked, lockIssue } from '../github/lock.js';
import { lockEvents, type LockEvent } from '../github/timeline.js';
import { alertOnce, type AlertTarget, type NewAlert } from '../notify/inbox.js';
import { visible } from '../notify/summary.js';

/** The alert for an inbox found unlocked, by the latest lock or unlock its timeline shows. */
function found(issue: number, last: LockEvent | undefined): NewAlert {
  const inbox = `the inbox #${String(issue)}`;
  if (last === undefined) {
    const text = `${inbox} was not locked, and its timeline shows no lock, so the factory locks it: then only collaborators can comment on it`;
    return { urgency: 'info', kind: 'inbox-unlocked', text };
  }
  const by = last.actor === undefined ? 'a deleted account' : visible(last.actor);
  const what =
    last.event === 'unlocked'
      ? `${inbox} was unlocked at ${last.createdAt} by ${by}`
      : `${inbox} reads unlocked, though its timeline shows a lock at ${last.createdAt} and no unlock since, so who unlocked it is unknown`;
  const text = `${what}; the factory locks it again. Only your account or a session's token can do that: if it was not you, check what ran then`;
  return { urgency: 'urgent', kind: 'inbox-unlocked', text };
}

/** Locks an unlocked inbox, alerting first; returns why the line halts when it cannot. */
export async function enforcedLock(inbox: AlertTarget): Promise<string | undefined> {
  const { repo, inboxIssue: issue } = inbox;
  if (await isLocked(repo, issue, inbox)) return undefined;
  const last = (await lockEvents(repo, issue, inbox)).at(-1);
  await alertOnce(inbox, found(issue, last));
  try {
    await lockIssue(repo, issue, inbox);
    return undefined;
  } catch (err) {
    // The alert's text holds no error, so it is raised once however gh's words change.
    const since = last === undefined ? '' : ` after the ${last.event} event of ${last.createdAt}`;
    const text = `line stopped: the inbox #${String(issue)} could not be locked${since}; lock it yourself (\`gh issue lock ${String(issue)} --repo ${repo}\`) or let the factory's gh do it, and the next pass goes on; \`factory dispatch\` prints why it failed`;
    await alertOnce(inbox, { urgency: 'urgent', kind: 'inbox-lock-failed', text });
    return `${text}: ${visible(err instanceof Error ? err.message : String(err))}`;
  }
}
