// The pause a dispatcher pass enforces (T098, FR-029a, AC-076; data-model § Pause state): derived
// from the inbox's label history and the signed resume records, and a `pause:` label that history
// still holds but the inbox lacks is put back, with one urgent alert per removal.
import { addLabel } from '../github/labels.js';
import { listComments, type IssueComment } from '../github/comments.js';
import { timeline } from '../github/timeline.js';
import { alertOnce, type AlertTarget } from '../notify/inbox.js';
import { visible } from '../notify/summary.js';
import {
  derivePause,
  resumeEntries,
  type LabelEvent,
  type PauseState,
  type ResumeContext,
} from '../pause/derive.js';

/** Raised before the label goes back, so a failed re-add loses no removal. */
async function putBack(
  inbox: AlertTarget,
  events: readonly LabelEvent[],
  label: string,
): Promise<void> {
  const removal = events.filter((e) => e.label === label && e.event === 'unlabeled').at(-1);
  const by = removal?.actor === undefined ? 'a deleted account' : visible(removal.actor);
  const scope = label === 'pause:line' ? '' : ` ${label.slice('pause:'.length)}`;
  const text = `${label} was removed from the inbox #${String(inbox.inboxIssue)} at ${removal?.createdAt ?? 'an unknown time'} by ${by} without a signed resume, so the factory puts it back; only \`factory resume${scope}\` lifts the pause. If the label is gone from the repository itself, every pass stops here until it is created again, which keeps the pause: \`gh label create ${label} --repo ${inbox.repo}\``;
  await alertOnce(inbox, { urgency: 'urgent', kind: 'pause-removed', text });
  // A failed add throws and stops the pass, a station's pause too: the label never counts as back.
  await addLabel(inbox.repo, inbox.inboxIssue, label, inbox);
}

export async function enforcedPause(
  inbox: AlertTarget,
  comments: readonly IssueComment[],
  check: ResumeContext,
): Promise<PauseState> {
  const events = await timeline(inbox.repo, inbox.inboxIssue, inbox);
  const state = derivePause(events, resumeEntries(comments, check));
  if (state.missingLabels.length === 0) return state;
  // `factory resume` posts its record before it removes the label, so a put-back rests only on
  // comments read after the timeline that shows the label gone.
  const since = await listComments(inbox.repo, inbox.inboxIssue, inbox);
  const now = derivePause(events, resumeEntries(since, check));
  for (const label of now.missingLabels) await putBack(inbox, events, label);
  return now;
}
