# Data Model: Software Factory v1

**Feature**: [spec.md](spec.md) | **Plan**: [plan.md](plan.md) | **Date**: 2026-10-01 (updated 2026-10-02)

The factory has no database. Each entity below names where it is stored. Types are given as
TypeScript-style shapes; they become the types in `src/model/`.

---

## Project config

Stored at `.factory/config` (YAML) in the project repo. Protected file, but its content is
per project, so it is **not** hashed against the release manifest. Instead:

- `factory merge` refuses any change to it in a pull request, except in an upgrade pull
  request, where only the `factory_release` line may change.
- The Owner changes any other field with `factory config set` on the laptop, which makes a
  signed commit on main.
- The session-start check refuses a branch whose own commits (since its merge base with main)
  changed it. A branch created before an upgrade or `config set` keeps its merge base's copy
  until Integrate merges main into it.
- The dispatcher and CI always read it from main.

| Field | Type | Rules |
|-------|------|-------|
| `factory_release` | string `<tag>@<sha>` (e.g. `v1.0.0@3f9a…`, 40-hex commit) | Required; the pinned factory release, by signed tag and its commit hash. CI builds the factory CLI from this commit |
| `baseline` | 40-hex commit, optional | Adopted repos only: the last unsigned commit on main. Every first-parent commit after it must be signed by the Owner. Absent for repos made by `factory new` (signed from the root commit) |
| `agents` | `cloud` \| `local` | Required before any cloud session (FR-004, AC-002) |
| `profile` | `typescript` | Only approved profile (FR-008) |
| `repo` | `owner/name` | Must be private (AC-003) |
| `inbox_issue` | number | Pinned, locked Owner inbox issue (FR-034a) |
| `parallel_sessions` | number, default 1 | > 1 only through `factory config set` (an Owner-signed commit on main, FR-030) |
| `retry_limit` | number, default 3 | FR-012 |
| `size_limit_lines` | number, default = the release's limit (400) | QG-6; may only be **lowered** below the release's limit, through `factory config set` |
| `coverage_min` | number, default = the release's floor (90) | QG-3; may only be **raised** above the release's floor, through `factory config set` |
| `app_port` | number, default 3000 | The port the deployed app listens on, forwarded by pasta on the laptop's 127.0.0.1 only; an integer from 1024 to 65535, set through `factory config set` (T069, slice 23b-2a) |

CI applies the stricter of the release's value and main's config value; a lower coverage or a
higher size limit in config is rejected when the config is loaded.

## Work item

Stored as one GitHub issue plus its labels, comments and feature folder.

| Field | Source | Rules |
|-------|--------|-------|
| `issue` | issue number | Unique per repo |
| `slug` | derived from title, kebab-case, ≤ 40 chars | Fixed at approval |
| `branch` | `claude/<issue>-<slug>` | Created only by the dispatcher (AC-066) |
| `feature_dir` | `specs/<issue>-<slug>/` | On `branch` |
| `type` | `feature` \| `bug` \| `debt` \| `security` \| `dependency` \| `copy` | Set by Intake |
| `priority` | `p0`–`p3` | Set by Intake; security critical/high → `p0` |
| `tier` | `1` \| `2` \| `3` | Proposed by the filing agent's `tier:` label or given with `factory approve --tier`; confirmed only by the `owner:approved` record; Intake may only propose raising it |
| `state` | one `state:` label | See state machine below |
| `owner_labels` | set of `owner:approved` / `owner:spec-approved` / `owner:waiver` | Valid only with a verifying record |
| `attempts` | map station → count | Gate failures the dispatcher saw itself (a failed required check or a failing verify report), counted as its own sends-back out of each station in the item's `state:` label history (T096); events never count. ≥ `retry_limit` → `escalated` |
| `pr` | number | One draft PR, opened at Specify (FR-016a) |
| `author` | GitHub login | Informational only: agents act through the Owner's account, so authorship never admits an item |

### State machine (FR-011)

```text
new ─▶ triaged ─▶ specified ─▶ spec-approved ─▶ planned ─▶ building ─▶ verifying ─▶ integrating ─▶ releasing ─▶ done
 any ─▶ blocked   (question to Owner; resumes to the state it left)
 any ─▶ escalated (retry limit hit, tampering, usage limit)
```

| Transition | Guard (checked by dispatcher code) |
|------------|------------------------------------|
| new → triaged | `owner:approved` with verifying record (gate `approved`, tier); Intake's output check passes; no proposed `tier:` above the confirmed tier (a raise waits for a new `factory approve --tier`) |
| triaged → specified | `spec.md` exists with problem, ACs, non-goals, affected areas; draft PR open |
| specified → spec-approved | `owner:spec-approved` record verifying against current `spec.md` hash; **or** Owner-confirmed `tier:1` (skim path, AC-010/AC-069) |
| spec-approved → planned | `plan.md`, `tasks.md` present; Constitution Check passes; every AC mapped; test tasks first |
| planned → building | always (dispatcher assigns the next task) |
| building → verifying | all tasks done; `ci / red-green` green on the branch head (never event evidence) |
| verifying → integrating | every job the pinned release's `required-checks.json` requires of an item (for the files the PR changes) green in GitHub Actions workflow runs at the head of the item's PR, read as `factory merge` reads them, never from a report or commit status (T168); `reports/verify.md`'s Review line passes and its blocking findings are resolved; `reports/security.md` complete with no blocking finding open, and required at tier 2–3 (tier 1's Lean lane has no Security session). A red job holds the item with one info alert per red head; pending or missing runs wait silently |
| integrating → releasing | main merged in, CI green, **merged by the Owner**: an Owner-signed merge of the item (`Factory-Merge: #<issue>`, § Merge trailers) of its checked head on main's first-parent history |
| releasing → done | release notes and rollback path on `claude/factory-log`; Owner ran `factory deploy` |
| X → earlier station | gate failed; target = earliest station able to fix (from failure report); never once main has an Owner-signed merge of the item (`Factory-Merge: #<issue>`, § Merge trailers): a later failure moves it on to, or keeps it in, `releasing` with an alert, and the dispatcher files a follow-up issue |

Report currency (T178): a report (`reports/integrate.md`, `reports/verify.md`, `reports/security.md`) counts only while every first-parent commit after the one that last wrote it is one of: a commit that changes only files under the feature's `reports/`; a commit that changes only the feature's `.station.json` or one `tasks.md` checkbox; or a clean merge of main, whose second parent is on main's verified first-parent history and whose tree is exactly `git merge-tree --write-tree` of its two parents. Any other later commit makes the report stale, decided by content, never by author or trailer: a stale `integrate.md` sends nothing back, and the Integrator runs again; stale Verify reports count as missing, so Verify runs again.

Global guards: no item is admitted, and none moves, until main's first-parent history has an
Owner-signed merge of `claude/define` (`Factory-Merge: define`, § Signed main history); if that
signature, or main's pinned `allowed_signers` or `revoked_keys`, cannot be checked, the brief
counts as not merged and nothing is admitted; a `Factory-Merge:` trailer whose signature or key
list cannot be checked moves no item and raises an alert, as with an unsigned first-parent
commit; no transition while `pause:line` is in effect; no entry to a paused station; no
transition on an item with an unverified `owner:` label (→ `escalated`, tampering alert);
no transition at all while main has an unsigned first-parent commit or a key rotation is
pending (§ Keys and rotation).

The dispatcher is itself an agent session with a shell, so its gate decisions are advisory.
Only signed records and the checks `factory merge` and `factory deploy` compute on the laptop
decide what reaches main and the laptop.

## Approval record

Signed text stored as a fenced block in an issue comment, and only there: the dispatcher never
copies records into `events.jsonl`, which is telemetry, and a record verifies wherever it lives
(Owner decision 2026-10-07).

```text
factory-approve/v1
repo: <owner>/<name>
issue: <number>
gate: approved | spec-approved | waiver | resume | deployed | deploy-healthy
tier: 1 | 2 | 3                 (approved, spec-approved; waiver when issue is a work item)
branch: claude/<issue>-<slug>   (approved, spec-approved; waiver when item- or PR-scoped)
spec_sha: <git blob sha>        (spec-approved only)
scope: line | <station>         (resume only; issue = inbox issue)
waives: <waiver target>         (waiver only; see § Waiver targets)
head: <40 hex>                  (code-gate waivers: the PR head commit waived; deployed, deploy-healthy: the main commit deployed)
deployed: <32 hex chars>        (deploy-healthy only: the nonce of the deployed record it confirms)
timestamp: <RFC 3339 UTC>
nonce: <32 hex chars>
```

Rules: lines in the fixed order above, LF endings, no trailing spaces, absent fields omitted
(not empty). Signature = `ssh-keygen -Y sign -n factory-approve` over the exact bytes.
Valid iff the signature verifies against a non-revoked key in main's pinned `allowed_signers`
(§ Keys and rotation), every field matches the item it is checked against, and the
single-use and freshness rules of [contracts/approval-record.md](contracts/approval-record.md)
step 6 hold.

There is no `merged` record: the Owner-signed merge commit on main is the merge approval
(§ Signed main history).

`timestamp` is set by whoever holds the key, so it proves nothing on its own; it only orders
records signed by a key that has not been stolen. A stolen key is handled by revocation, not by
timestamps.

The slug is fixed by the `approved` record's `branch` field: the dispatcher creates exactly
that branch and never re-derives the slug from the issue title.

For `deployed` and `deploy-healthy` records, `repo` names the project and `issue` is the Owner inbox issue. `factory deploy` signs `deployed` before anything runs and `deploy-healthy` only after its own health check passes; an item reaches `done` only when a verified `deploy-healthy` record names a verified `deployed` record with the same `head`, a commit of main's verified first-parent history at or after the item's merge (T160, slice 23d).

### Waiver targets

| `waives` value | `issue` field | Used by |
|----------------|---------------|---------|
| `gate:<gate>` | work item | Gate skip (AC-029). **Code gates** (`red-green`, `coverage`, `size`, `ac-<id>`, `ci-<job>`) carry `head` and count only while the PR head equals it. **Pre-build gates** (for example `spec-approved`, `plan`) carry no `head` and are bound to the item only |
| `test:<path>#<title>`, `test:<path>` | work item | A weakened test (AC-061): exactly the finding `factory ci weakened` names `test:<path>#<title>`, or every finding whose path is exactly `<path>` (a deleted file is one `test:<path>` finding). No prefixes or patterns; a `#` in a path or a title is never split on, since a finding carries its path and title apart. Carries `head` like a code gate. A target with any control or format character (`Cc`, `Cf`, `Zl`, `Zp`: newlines, ANSI escapes, zero-width and bidi characters), or any space other than U+0020 (`Zs`: a non-breaking space looks like a normal one), is refused, since the summary would have to clean or escape it: rename the test |
| `check:guardrail-change@<tag>@<sha>` | upgrade PR number (PRs are issues) | Upgrade PRs only (AC-020, AC-054); names the signed release the PR must match |
| `dep:<name>@<version>` | PR adding the dependency | New-dependency gate (AC-045) |
| `finding:<rule>@<path:line>` | security issue | Dismissal (AC-043) |

`tier` and `branch` are present only when `issue` is a work item; for PR-scoped waivers
`branch` is the PR's head branch. When Integrate's merge of main changes the head, `factory merge`
shows the diff between a code-gate waiver's head and the current head and asks the Owner to
sign a new waiver in the same step.

`factory approve` signs a `test:` waiver only after running the weakened check itself, always
in the sandbox, at the one commit it resolved the item branch to: the findings it lists, the
record's `head` and the summary all come from that commit, and a waiver covering no finding there
is refused. Any new finding at a later head makes the waiver stale, to re-sign, never covered.

To re-sign a head-bound waiver (`gate:` code gate or `test:`), the summary shows the diff since
the waived head when the merge base did not move, else the interdiff of the item's own changes
(the waived head is the one in the record § Earlier records gives; with none to rely on, the
summary shows the item's whole change from its merge base). The interdiff compares
both cumulative patches (old merge base to waived head, new merge base to head), made through
`safeGit` with `--no-color --no-ext-diff --no-textconv --text --no-renames --diff-algorithm=myers
-U3`, then compared with `git diff --no-index --text` and `core.attributesFile=/dev/null` in a temp
folder outside any repository, so no attributes or config apply. Moved hunk headers and context from main are acceptable noise. Branches only gain commits, so
a waived head that is not in the clone, or not an ancestor of the head, means the branch was
rewritten: the re-sign refuses and `factory approve` posts an urgent `tampering` alert (T178). (`git range-diff` is not used: git 2.39.5 drops `--text` for the patches it compares, and
shows a commit added after the waived head by its subject only.)

### Earlier records

A spec re-approval and a waiver re-sign diff from the Owner's earlier record, never one chosen by
comment order, since anyone posting as the Owner can repost, edit or delete a comment. It is the
newest by signed time among the records the laptop's nonce ledger names for the item. The view shows
the whole instead, the full spec or the item's change from its merge base, when a ledger line after it
is gone, edited or under a revoked key (its gate and time are then unknown, so it counts for every
view of the item), when two share its time, or when a record signed as late verifies and the ledger
lacks it. A gone or edited comment raises one urgent `tampering` alert. None of this refuses to sign,
and the ledger keeps every line (T030; Owner decisions 2026-11-28 and 2026-12-01). The one refusal is
T178's: before a waiver view shows the whole, the head of every record for the target that verifies
under main's keys must be in the PR head's history, or nothing is signed and the Owner is alerted.

## Pull request merge checks

`factory merge` merges every pull request on the laptop, after checks it computes itself. CI
results count only after these checks pass, because a `pull_request` run uses the workflow
files of the pull request: once the laptop confirms no protected file changed, CI ran the
pinned workflows.

Every diff is the safe diff (`src/git/diff.ts` `safeDiff`), from the merge base of main and
the checked head: changed files from `git diff-tree -r -z --no-renames <base> <head>`; lines
from blob-to-blob `git diff --text --no-ext-diff --no-textconv`; file types and append-only on
the raw blob bytes. A plain `git diff`, even with `core.attributesFile=/dev/null`, still applies
the pull request's `.gitattributes` from the working tree, where `-diff` or a textconv filter
hides changed lines. Every git call runs without the global and system config
(`GIT_CONFIG_GLOBAL=/dev/null`, `GIT_CONFIG_NOSYSTEM=1`) and without any inherited `GIT_*` variable,
with `--no-color`,
`--diff-algorithm=myers` and an explicit `-U`, so a rename is a deletion plus an addition and
nothing in the pull request or the user's git settings changes which lines count.

| Head branch | Checks (all computed on the laptop) | Effect |
|-------------|-------------------------------------|--------|
| `claude/<issue>-<slug>` (work item) | Full approval chain verifies; no earlier Owner-signed merge with `Factory-Merge: #<issue>` on main; checked set of acceptance criteria not empty and every criterion line has an ID (FR-042); no weakened test without a covering waiver (AC-061); no protected path, `.gitattributes`, `.gitmodules` or `.factory/config` touched; required CI checks green on the checked commit | Item merged, once |
| `claude/define` | Same path rule as items; CI green; Define output check passes | Brief merged (`Factory-Merge: define`): from now on the dispatcher admits items, each still needing its own `owner:approved` |
| `factory/upgrade-<tag>` | Tag carries a valid Owner signature (verified with main's pinned `allowed_signers` and with the laptop's own key lists) and still resolves to `<sha>`; the `<tag>` in the branch name equals the tag in the new pin; a verified `check:guardrail-change@<tag>@<sha>` waiver; the full protected set at the PR head equals the manifest of `<tag>@<sha>` (every file present with its hash, no extra protected file); `.factory/config` differs from main only in the `factory_release` line, set to `<tag>@<sha>`; nothing outside the protected set and `.factory/config` changes | New factory release pinned |
| `claude/factory-log` | Only additions; in an existing file, new lines only after the old ones; every touched path under `.factory/events/`, `.factory/ops/`, `.factory/lessons/` or `.factory/releases/`; regular text files only (no binary, symlink, executable bit, gitlink or `.git*` file); no protected path (no waiver can allow one) | Weekly log merge |

A pull request from any other branch with no work item is refused.

**The factory repository** (FR-016g) is identified positively: the project's `origin`, normalised
to `owner/repo` from its SSH or HTTPS form, must equal exactly the repository the trusted release
names as its own source (`FACTORY_REPO` in its workflow templates). An origin that does not match,
a fork included, or cannot be parsed is a project and gets the project rules, so a mistake lands
on the stricter side. Before the factory repository adopts itself, every branch there gets the
factory-repository rule. Once its verified main has `.factory/config`, the project rules come
first: `claude/<issue>-<slug>` is an item (with the full approval chain), `claude/define`,
`factory/upgrade-<tag>` and `claude/factory-log` get their own rules, and any other `claude/`
branch is refused; the factory-repository rule covers only the remaining branches
(`coach/<yyyy-Www>` and the Owner's own). That rule refuses every path `isProtected` covers,
`.gitattributes`, `.gitmodules` and `.specify/memory/**` (the design and the constitution): the
factory's own workflows and self-protection files, which the Owner copies into place with a
signed commit; `factory/self/` stays ordinary files. The merge result names the rule that
applied (Owner decision 2026-10-11, slice 21).

For every merge,
`factory merge` warns while the dispatcher shows a session for that item running and continues
only after the Owner confirms (the signal is telemetry, so it must never block a merge), shows
the approval summary (§ Approval summary), then:

1. asks "Merge #N into main? [y/N]", then makes the merge commit with
   `git commit-tree -S <tree> -p <main> -p <checked sha>` (Owner-signed, passphrase prompted),
   never `git merge`: no checkout, index, hooks or file of the Owner's working copy is involved.
   For an item, main must be an ancestor of the checked commit (else "Integrate must merge main again") and the
   tree is exactly the checked commit's; for the other branches it is `git merge-tree
   --write-tree` of the two, refused on any conflict, and before the prompt the rule's path check
   runs again on the merge result: an unsigned probe commit of that tree with the same two
   parents, authored by `factory probe <probe@invalid>`, never pushed and never named by a ref,
   whose diff against main is checked (for `claude/factory-log` the log rules: allowed paths,
   append-only, regular files); the signed commit's tree must equal the probe's. The message ends with the trailer `Factory-Merge: #<issue>`
   (item), `define`, `upgrade <tag>`, `factory-log` or `branch <name>` (factory repository);
2. verifies the merge commit with the key lists pinned at main, as the next history walk will;
3. pushes it to main and deletes the head branch in one `git push --atomic`, with
   `--force-with-lease=refs/heads/main:<main>`, so it lands only if main is exactly the main
   checked; `claude/factory-log` and `claude/define` persist, every other head branch is deleted,
   unconditionally (AC-088);
4. if the PR head moved after the check, closes the PR with a comment naming the merged commit;
   a PR GitHub already marked merged or closed is commented on, and never makes the merge fail.

Any later push that recreates a deleted item branch raises a tampering alert.

**Once only.** An item is merged at most once: `factory merge` refuses a work-item pull request
whose issue already has a `Factory-Merge: #<issue>` merge on main. Only trailers on Owner-signed
first-parent commits after `baseline` count (§ Signed main history), so no agent-written text
can fake or hide a merge. This makes `ownerMerge` final for the dispatcher and stops a recreated
branch from replaying old approvals into a second merge.

## Approval summary (FR-043)

Every signing command shows a summary before it asks for the passphrase. The command builds each
part itself from signed records, git and GitHub, never from an agent's summary; agent-written
text (issue, spec, reports) is shown as "quoted from <file> at <commit>", and every line shows each
Unicode `Cc`, `Cf`, `Zl`, `Zp` and `Default_Ignorable_Code_Point` character, every space but U+0020,
and U+2800, as an escape, never deleted, newline kept between lines (tab escaped). `approve`
reads the item branch once, at one resolved commit, and refuses a code-gate waiver when the PR
head is another commit. A spec re-approval finds the last approval with main's pinned
`allowed_signers` and `revoked_keys`; when that spec.md blob is not available (only a rewritten
branch loses it), it shows the full current spec instead of refusing. The list below is the constant
in `src/notify/summary.ts`, pinned with the release.

**R** required (missing → the command refuses) · **—** not applicable · **S** shown when
available, never required: usage comes from `events.jsonl`, which is telemetry, so when it is
missing the summary says "unavailable (telemetry missing)" and goes on.

| Gate | What changed | Spec mapping | Tests and review | Usage spent | Known risks |
|------|--------------|--------------|------------------|-------------|-------------|
| Item approval (`approve <issue>`) | R: the request (issue title and body) | — | — | S: estimate for the proposed lane and weekly headroom left | R: the tier (the proposed `tier:` label or `--tier`); other labels shown only if present |
| Spec approval (`approve <issue> spec`) | R: first approval — the whole `spec.md` at the commit being signed; re-approval — `spec.md` diff from the previously approved blob to the one signed, or the full spec (§ Earlier records) | R: each `AC-###` listed; none → refuse | — | S | R: tier; at tier 3 the spec's Risks section (none → refuse) |
| Waiver, pre-build `gate:` | R: target | — | — | S | R: tier |
| Waiver, code `gate:` | R: target; PR head (= the commit read); diffstat since the merge base; after the head moved, the diff since the waived head, or the interdiff of the item's own changes when the merge base moved, or, when the earlier record cannot be relied on, the item's whole change from its merge base (§ Earlier records); a re-sign refused when the waived head is gone, the whole view included (T151, T178) | R: each `AC-###` → its test tasks | R: the waived gate's result | S | R: tier; what the waiver lets through, computed from the waived check (for `red-green`, the criteria whose tests do not go from failing to passing) |
| Waiver, other targets (`finding:`, `dep:`, `check:`) | R: target | — | — | — | R: what stays unfixed or accepted |
| Merge, item | R: diffstat of the checked head; every changed test file, even when its counts net to zero; every removed, skipped, focused or retried test, removed assertion and changed setup or helper file (AC-061), each with the `test:` waiver that covers it, or "none" | R: each `AC-###` → its tagged tests | R: CI on the checked head; verify report | S | R: tier; open findings; waivers in force |
| Merge, Define / upgrade / log / factory repository | R: the pull request and branch; diffstat of the merge result against main, labelled so, since main may have moved since the branch was cut (Owner decision 2026-10-13, slice 22c) | — | R: CI on the checked head; the branch's own check: Define output check, manifest equality, the log rules, the factory-repository path rule | — | R: upgrade — the keys it revokes and the in-flight items whose approvals used them; Define, log and factory repository — the per-branch check results |
| Deploy | R: the commits since the last deploy, or the baseline; each item merged since then, and the other merges | — | R: CI on main's head (the push run's `main` jobs); each item's approvals re-verified with the key lists at main's head, and its tier | S: from the shipped items' `events.jsonl` at main | R: each shipped item's rollback steps from its release note, quoted with the note's source; none needed when no item shipped (slice 23c-1b) |
| Resume | R: items whose state changed since the pause | — | — | — | R: what was paused, when and by whom (label history), and the alerts raised during the pause |

## Keys and rotation

- **Private keys**: laptop only, `~/.factory/keys/approve_ed25519` (+ `.pub`), passphrase
  required, never in an `ssh-agent`. The path is denied to every role (settings deny + path
  guard, AC-074). The key signs approval records (namespace `factory-approve`) and the Owner's
  git commits and release tags (namespace `git`); SSH signatures are namespace-bound, so one
  kind cannot pass as the other.
- **`allowed_signers`** (in each factory release): every public key the Owner has ever used,
  oldest first, each with `namespaces="factory-approve,git"`. Old keys stay listed so records
  and commits signed with them keep verifying. The **newest key** is the last line not in the
  revocation file.
- **`revoked_keys`** (in each factory release): keys reported compromised; passed to
  `ssh-keygen -Y verify -r`, so everything signed with them fails.
- **Which copy verifies**: always the `allowed_signers` and `revoked_keys` of the release
  pinned **on main**, never a pull request's copy. For `factory new` (no pin yet) the laptop's
  own key list is used.
- **Two-copy check**: the routine's `FACTORY_ALLOWED_SIGNERS` must equal the newest key.
- **Planned rotation**: `factory keygen --rotate` creates a new key and prints the line to add
  to the factory repo's `allowed_signers`; the Owner releases and upgrades. The upgrade merge
  commit is signed with the old key (still pinned). After the merge, the dispatcher sees the
  newest key changed through a signed upgrade merge while the routine variable holds the
  previous key: it enters **key rotation pending** (no session, no transition, one urgent
  alert naming the variable to update), not a tampering state. The laptop is in the same state:
  its second copy is the public half of the key it signs with
  (`~/.factory/keys/approve_ed25519.pub`), still the old one, so `factory merge`, `deploy`,
  `approve` and `resume` refuse with a "finish the rotation" message. The Owner updates the
  routine variable first, then runs `factory keygen --rotate --finish`, which makes the new key
  the signing key, deletes the old private key, and ends rotation-pending on the laptop.
- **Compromise**: the Owner first changes the routine variable (the cloud side then fails the
  two-copy check and halts at once), then releases with the old key in `revoked_keys`;
  `factory upgrade` lists every in-flight item whose approvals were signed with it, for
  re-approval.

## Signed main history

Every commit on main's first-parent history after `baseline` (or from the root, for repos made
by `factory new`) must be signed with a non-revoked Owner key (`git verify-commit` with
`gpg.ssh.allowedSignersFile` = main's pinned `allowed_signers`). Owner commits come only from
`factory new`/`adopt`, `factory merge` and `factory config set`. A merge through the GitHub
button (signed by GitHub, not the Owner) or a direct push fails the rule:

- the dispatcher raises an urgent tampering alert and moves no item;
- `factory merge` and `factory deploy` refuse to run.

The dispatcher fetches main's first-parent history back to `baseline` (cheap for one product
repo). The laptop verifies incrementally from `~/.factory/verified/<repo>` (last verified
commit). The factory repository follows the same rule: its merges go through `factory merge`
(laptop check refusing changes to its own live `.github/workflows/`, `.gitattributes` and
`.gitmodules`, CI green on the checked commit, signed local merge; sources under
`factory/self/` are ordinary reviewed files the Owner copies into place), and its releases are tags signed by `factory release`. Before the factory repository adopts itself, its merges are signed merges made by hand: `factory merge` needs `.factory/config` on main and refuses without it.

**Merge trailers.** Every merge commit `factory merge` makes ends with `Factory-Merge: <what>`:
`#<issue>` for an item, `define`, `upgrade <tag>`, `factory-log`, or `branch <name>` for a merge
under the factory-repository rule (a branch name holds no space or newline, so the value is one
line; Owner decision 2026-10-12). Read only from Owner-signed
first-parent commits after `baseline`, they answer two questions without agent-written markers:
whether the brief is merged (admission, § State machine) and whether an item was already merged
(once-only rule, § Pull request merge checks). If a signature, or main's pinned
`allowed_signers` or `revoked_keys`, cannot be checked, the trailer does not count: the brief
counts as not merged, and an item counts as already merged, so `factory merge` refuses. Both
directions fail toward refusing. For the dispatcher, a trailer whose signature or key list
cannot be checked moves no item and raises an alert, as with an unsigned first-parent commit,
so an unverifiable "already merged" never moves an item to `releasing`.

## Pause state (FR-029, FR-029a)

Derived, never stored. Input: inbox issue timeline (`labeled`/`unlabeled` events for
`pause:*`) + resume records in inbox comments.

```text
paused(scope) = ∃ labeled(pause:scope) at t1
                ∧ ¬∃ valid resume record r for scope with r.timestamp > t1
```

A resume record lifts only pauses added before its signed `timestamp`, so reposting an old
record after a new pause never lifts it. The comparison mixes two clocks (the laptop's in the
record, GitHub's on label events), so `factory resume` sets `timestamp` to the later of the
laptop's current time and the latest `pause:<scope>` label-add time plus one second, read from
the inbox timeline before signing. A slow laptop clock therefore cannot produce a resume that
lifts nothing; a fast one only makes the record lift pauses that already exist. `factory resume`
also warns when the laptop clock differs from GitHub's (`Date` header of the API response) by
more than 60 seconds.

If `paused(scope)` and the label is absent → urgent alert, then re-apply the label, one alert per
removal (AC-076). The dispatcher reads the inbox comments again after the timeline that shows the
label gone, since `factory resume` posts its record before it removes the label. A resume record's
check that cannot run, or a failed re-apply, stops the pass.

## Event

One JSON object per line in `specs/<feature>/events.jsonl` (pre-merge) or
`.factory/events/<yyyy-mm>.jsonl` on `claude/factory-log` (post-merge).

| Field | Type | Notes |
|-------|------|-------|
| `ts` | RFC 3339 | |
| `item` | number | |
| `station` | 0–8 | |
| `role` | role name | |
| `role_version` | string | Factory release + role file hash |
| `session` | string | Session id |
| `model` | string | Must not be a Fable model |
| `kind` | `tool_call` \| `blocked` \| `gate_result` \| `approval` \| `alert` \| `usage` \| `split` \| `advance_request` \| `owner_comment` \| `cap` | |
| `tool` / `input_summary` | string | Secrets redacted before write |
| `gate` / `pass` / `evidence` | for `gate_result` | |
| `usage` | `{ sessions, est_share }` | FR-035 |

Append-only (R12). Only the log hook and the `log_event` tool add lines, and they fill `ts`
themselves; the path guard denies every role direct writes to `events.jsonl` and
`.factory/events/**`.

Before the item branch exists, Intake posts its events as issue comments, each holding at most
4 fenced ` ```factory-event ` blocks of one JSON Event (at most 4 KiB each). When the dispatcher
creates the branch it copies, as the first lines of `events.jsonl`, each block that validates
against this schema with `item` equal to the issue and `role` equal to `intake`, with every string
field cleaned of Unicode `Cc`, `Cf`, `Zl` and `Zp` characters and `ts` set to the comment's GitHub
time, never the block's. Only comments created before the branch exist are copied, each once by
comment ID; a pass that finds the branch already there copies nothing. Signed records are never
copied (§ Approval record). (Owner decision 2026-10-07.)

**The event log is untrusted telemetry.** Agents with a shell run as the same user as the
hooks, so neither the path guard nor the hook can guarantee who wrote a line or that `ts` is
true. Events feed metrics and the Coach; no transition, retry count, merge, deploy or gate
decision relies on their content (Owner decision 2026-10-08).

## Gate result

An Event with `kind: gate_result`. A session's `gate_result` events are telemetry and never
count toward `retry_limit`; attempts are the gate failures the dispatcher saw itself
(§ Work item `attempts`).

## Role

`.claude/agents/<role>.md` frontmatter (exactly `name`, `description`, `tools`, `model`, `version`;
`version` is the factory's own key, which Claude Code ignores) + body.
Permission row in `.claude/settings.json` and in `src/guard/policy.ts` (generated from one
source table, `factory/policy/roles.yaml`). Twelve roles, fixed set.

Each role row has a `branch` field naming the branch its work goes to. No session pushes: once a
session ends, the launcher pushes the head the Stop hook recorded in the dispatcher's clone,
fast-forward only, with the Owner's own git credentials (Owner decision 2026-10-23):

| `branch` | Roles | Allowed push target |
|----------|-------|---------------------|
| `item` | Spec, Planner, Builder, Test, Reviewer, Security, Integrator | The branch in `.station.json` |
| `claude/factory-log` | Release, Ops, Coach | `claude/factory-log` only |
| `claude/define` | Define | `claude/define` only |
| `none` | Intake | No pushes, no file writes |

The session-start check requires `.station.json` only for `item` roles; for the others the
guard's allowed push branch is the role's fixed branch.

No role pushes to the factory repository or opens a pull request there (design v1.8). The Coach
writes its proposals for role files as files under `.factory/lessons/` on `claude/factory-log`,
which the Stop hook commits; factory code on the Owner's laptop opens them as pull requests to the
factory repository, which the Owner merges with `factory merge` under the factory-repository
rule.

## Station manifest

`specs/<feature>/.station.json`, written by the dispatcher before each session; no role may
write it.

```json
{ "item": 42, "station": 4, "role": "builder", "branch": "claude/42-add-login",
  "task": "T007", "files": ["src/auth/login.ts", "tests/unit/login.test.ts"],
  "issued_at": "2026-10-01T09:00:00Z" }
```

`failure`, when the prompt carries one, is the failure line the dispatcher put in it, a red CI
round's or the conflict's, never a session's text, so a relaunch on the same manifest gets the
same prompt (T061). A tip whose `.station.json` is not a plain file of at most 64 KiB naming a
station from 1 to 7 and a role reads as no manifest the dispatcher wrote.

## Guardrail manifest

`guardrails.manifest.json` in each factory release, built and signed into the tag by
`factory release`: `{ "release": "v1.0.0", "commit": "<sha>", "files": { "<path>": "<sha256>" } }`.

Protected paths (refused in any item pull request, and in a Define pull request all but the
brief):

- hashed against the manifest: `.claude/**`, `.mcp.json`, `.claude/hooks/**`,
  `.github/workflows/**`, `.specify/**` (the constitution included), `.factory/lockfile-policy`;
- not hashed (content is per project or must never appear): `.factory/config` (rules in
  § Project config), and `.gitattributes`, `.gitmodules`, `CLAUDE.md`, `CLAUDE.local.md` and
  `AGENTS.md` anywhere in the tree (files already on main, for example in an adopted repo, stay and are
  frozen; pull requests may not add, change or delete them). `factory adopt` shows each
  `CLAUDE.md` and `CLAUDE.local.md` to the Owner, since every session loads it, and each
  `AGENTS.md`, flagging each `@import` of a path outside the protected set or of an
  `AGENTS.md`;
- `.factory/brief.md`, not hashed: only a Define pull request may change it; item, log and
  upgrade pull requests that touch it are refused, and the session-start check treats a
  branch's own change to it as tampering, except on `claude/define`.

CI never runs the project's own test, lint or scan configuration: workflows call
`factory ci test|coverage|lint|scan|red-green`, built from the pinned release commit, with the
configs, thresholds and test-path patterns shipped in that release
(`factory/profiles/typescript/ci/`). The project's own configs are for local development only.

## Owner inbox entry

Comment on the inbox issue: `<!-- factory-alert id=<ulid> urgency=urgent|info kind=<kind> -->`
+ human text + evidence links. Read state: `~/.factory/inbox-read` (ids). What the factory has
raised: one file per alert, `~/.factory/alerts/<owner>/<repo>/<hash>.json` (kind, urgency, text,
id), written once its post succeeded; an alert is raised once by it, never by the inbox's comments.
A comment is shown as an alert only when the posting account posted it, not through an App
(slice 28-5c-5c-1); a session on the laptop posts with that account too.
The inbox issue is locked, so only collaborators comment on it; a dispatcher pass that finds it
unlocked locks it again, with one alert per unlock (slice 28-5c-5c-2b-2b).

## Security finding

Issue labelled `security` with hidden key `<!-- finding rule=<id> location=<path:line> -->`;
dedup key = (rule, location). Dismissal entry in `.factory/security/dismissals.md`: rule,
location, reason (Security role), Owner approval record (`waiver`), re-check date.

## Health summary, incident note, metrics report, lesson, release notes

Markdown files on `claude/factory-log`:
`.factory/ops/health/<ts>.md` (version, status, checks), `.factory/ops/incidents/<id>.md`,
`.factory/ops/metrics/<yyyy-Www>.md` (nine metrics, AC-047), `.factory/lessons/<role>.md`
(append sections), `.factory/releases/<version>.md` (notes + rollback path).
A health summary, `.factory/ops/health/<YYYYMMDDTHHMMSSZ>.md`, is written by `factory deploy` after
the switch: the version (main's commit and the release), the status (healthy, unhealthy and kept
running, or unhealthy and switched back), the `deployed` record's comment id and nonce, and the
checks (start check, unit, `GET /health`, the backup's last result). It is unsigned, so it is
never release evidence on its own (slice 23c-2); the `deploy-healthy` record is (slice 23d).
A release note names each item it covers as `#N` and gives its rollback steps under
`## Rollback`; `factory deploy` refuses a shipped item that no note on main or on
`claude/factory-log` covers (slice 23c-1b).

## Benchmark item

In the private benchmark repo: `items/<id>/` with the item's issue text, spec, the commit it
started from, expected gate outcomes. Add-only; retired only by an Owner commit outside any
Coach PR (AC-051).
