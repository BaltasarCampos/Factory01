# Contract: local sessions

The lifecycle of a session the local launcher starts (`agents: local` in main's `.factory/config`,
T061), as the code on main stands after slice 28-5c-5c-2a, with what slices 28-5c-7a-2, 28-5c-7b-1, 28-5c-7b-2 and 28-5c-7c-1 change. Every slice that changes it keeps this page
current in its notes commit. Code: `src/dispatcher/failures.ts`, `evidence.ts` (`tipState`,
`spentTip`, `intakeBound`), `dispatch.ts` (`startSession`, `held`, `hold`), `manifest.ts`
(`testEnded`), `launcher/local.ts` (`launch`, `sessionRunning`, `stillRunning`),
`launcher/box.ts` (`boxArgs`), `launcher/deps.ts` (`installs`, `sandboxedInstall`), `launcher/handover.ts` (`handOver`), `launcher/login.ts` (`claudeLogin`,
`refuseLogin`, `loginRefused`), `src/commands/run.ts`.

`R` is `retry_limit` from main's `.factory/config`, a positive integer, 3 by default. Stations
2–6 are the item-branch stations, the ones this lifecycle counts; Intake (1) is counted too, with
a record of its own and no manifest (section 2, Intake); Define (0) is started by hand through
`factory new` and `factory adopt`, and Release and Ops start no session yet. Cloud mode keeps
T059's rule: a tip that is a dispatcher manifest for the item's station is a session still
running, and nothing relaunches.

## 1. What the factory keeps

`~` is the local launcher's home; the dispatcher, the evidence and the launcher read one home.
No session can reach `~/.factory/` (T183).

| File or ref | Written by, when | How | Deleted by |
|---|---|---|---|
| `~/.factory/sessions/<id>/` | Launcher, after the request, still-running, fetch, history, config and token checks, before the clone; `<id>` a fresh UUID | `mkdir` 0700, exclusive: an existing folder refuses the launch | Never by the factory. The Owner, only when an error names the folder, once `ps -eo pid,pgid,args` shows nothing of the session |
| `session.json` | Launcher, after every check and `claude --version`, just before `starting()` and the spawn: role, item, station, feature, files, clone, `project` (the real path of the project clone the launcher fetches from, the factory's own), model, `role_version`, repo, `inbox_issue`, branch, head, tests | Once, `wx` 0600, not by rename | With its folder |
| `settings.json`, `mcp.json` | Launcher, in the same step, just before `session.json`, from the installed `factory/` as `factory dispatch` or `factory run` read it at its start; `settings.json`'s `env` sets `BASH_MAX_TIMEOUT_MS`, as the session's environment does; it carries `autoMemoryEnabled: false`, and the session's environment `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`, so no auto memory is expected to load into a role session, until T061's (86) probe records it (slice 28-5c-3a); the environment also carries `CLAUDE_CODE_DISABLE_CRON=1` and `GIT_CONFIG_COUNT` entries setting `core.hooksPath=/dev/null` and `core.fsmonitor=false`, so claude's own git runs no hook and no fsmonitor command planted in the clone; programs that config names, such as a filter, diff or textconv driver, a signature program or a hook defined in config, still can (slice 28-5c-6b); the settings' `pluginConfigs` have Claude Code read `CLAUDE.md` only, so no `AGENTS.md` is expected to load into a role session, until T061's (124) probe records it, and the environment carries `DISABLE_UPDATES=1`, and a launch's `claude --version` check accepts the pinned 2.1.348 alone, while `available()`'s asks only that the command succeeds (slice 28-5c-7a) | Once, `wx` 0600 | With its folder |
| `group.json` | Launcher, when the runner reports the session's process group, whose leader is the bwrap claude runs in (`CONTAIN`, step 10): `pgid`, the leader's start time, the boot id, read before the spawn | `writeWhole`: a `wx` 0600 temporary file linked to its name, so whole and exclusive | With its folder |
| `not-spawned` | Launcher, on any failure after the folder was made and before claude spawned, a `starting()` refusal included | `writeWhole`, empty; unwritten, the folder reads as below | With its folder |
| `ended` | Launcher, at settle, once no process of the group remains within about a second, by the check `sessionRunning` makes; not on the kill alone, never when the group cannot be read, and not when the factory exits on a signal | `writeWhole`, empty | With its folder |
| `result.json` | Launcher, at settle, for every session that spawned, failed or capped included; skipped on a signal to the factory | Once, `wx` 0600; one that cannot be written is added to the failure, and turns a session that succeeded into `session-failed` | With its folder |
| `config/` | Launcher, with the session folder, empty; the session's `CLAUDE_CONFIG_DIR`, where claude writes its `.claude.json`, transcripts and caches. Under `~/.factory/`, so neither the session's shell nor its file tools are expected to reach it, and its settings set `permissions.blockWritesOutsideWorkingDirectories`, which is expected to keep Claude Code's file tools inside the clone, until T061's (124) probe records both (slice 28-5c-7a-2) | `mkdir` 0700 | With its folder |
| `~/.factory/claude-token`, the sessions' login | The Owner, from `claude setup-token`. Read only when a regular file of the Owner's with mode 0600, never a symlink, holding one token; only a missing file reads as not there. The token goes into the environment of the session's `claude` spawn alone, never the shell check's or `claude --version`'s, and is never written; sandboxed shells are denied `CLAUDE_CODE_OAUTH_TOKEN`; the hooks and the MCP server, claude's own children, have it | By the Owner | The Owner |
| `~/.factory/claude-token-refused` | Launcher, when a session's stream says Claude Code refused the login: the token file's device, inode, modification time and size as read before that spawn, never its content | A `wx` 0600 temporary file renamed into place | Never by the factory; a new token file no longer matches it |
| `shell-check/` | Launcher, before the shell check, which runs in it, as does `claude --version` (slice 28-5c-6b) | `mkdir` 0700, empty | With its folder |
| `box/`, with `box/config/` and an empty mount point for each of `session.json`, `settings.json` and `mcp.json` | Launcher, with the session's folder and before the spawn (slice 28-5c-7c-1). Inside the session's box `box/` is mounted over the session's folder, those three files bound read-only into it and `config/` writable, so the box can neither write nor create the launcher's files (`group.json`, `ended`, `not-spawned`, `result.json`, the session record, the settings, the scratch folders of the hand-over); what a hook writes at `<id>/passed.json` or `<id>/events.jsonl` inside the box lands in `box/` | `mkdir` 0700; `writeFileSync` `wx` for the mount points | With its folder |
| `passed.json`, `events.jsonl`, as hooks write them inside the box | The session's hooks: the start check's record (removed at each check, renamed into place when it passes) and the session's own log, which the launcher reads for a failed start and a full context; a start that passes creates the log, empty, before `passed.json`, and one it cannot create blocks the start, so a missing log means the start never passed; any writer that creates it first, a refusal's event included, creates it 0600. Code outside the box reads and appends to them only at `box/passed.json` and `box/events.jsonl` (`boxedPassed`, `boxedEvents`): the live check, the failed-start and full-context reads, the hand-over and its events commit, and Intake's per-item file; the passed record through `hasPassed`, never following a link nor waiting on a FIFO, at most 4 KiB, the log through the safe readers and `appendEvent`. Code that runs both inside the box and outside it, the station check, keeps `<id>/` inside | Rename; append, 0600 | With its folder |
| `~/factory-work/<owner>/<repo>/<name>-<id>`, the session's clone; `<name>` is `main` or the branch without `claude/` | Launcher, after the session folder: `git init`, a fetch from the dispatcher's clone of main and the branch at the heads step 6 fetched, a checkout, `git clean -ffdx`, all without the Owner's config; `/node_modules/` in its `.git/info/exclude`; then, for Define, the Builder and Test with a regular `package-lock.json`, its dependencies (step 7) | Whole for this launch, its path new with the id; a leftover at it is removed first | The launcher, when the launch fails before claude spawns, keeping the session folder and its `not-spawned` marker; a removal that fails is named in the refusal ("; its clone <path> could not be removed: <why>"). Once claude spawned, never by the factory |
| `~/factory-work/<owner>/<repo>/<name>-<id>.install`, the install folder | Launcher, after the checks: the head's `package.json` and lockfile blobs alone | `mkdir` 0700 after removing a leftover; npm writes only here | The launcher, whatever happens, once `node_modules` is renamed into the clone |
| `/tmp/factory-<item>-<random>/`, the session's temporary folder | Launcher, before the install and the session's environment, which names it as `TMPDIR`; the install's `HOME` and npm cache are in its `npm-install/`, the only part the install can write | `mkdtemp` | The launcher, at the end of the launch; not when the factory exits on a signal |
| `~/.factory/failures/<owner>/<repo>/<item>-<station>.json`, the failure record | Dispatcher: `recordIssued` before a new manifest's push; `recordSession`, the `starting()` callback the launcher calls just before the spawn, which makes Intake's (`<item>-1.json`) at its first count; `recordOutcome` after the launch returns | A `wx` 0600 temporary file, fsynced, renamed into place, then the folder fsynced, folder 0700, checked with the reader's own checks first: a reader sees the old record or the new, never half, and a power cut leaves no empty one | Never by the factory, but for Intake's, which the dispatcher deletes before any move out of `new`, a failed delete stopping the pass with the item still in `new`; `recordIssued` replaces it at a new manifest. The Owner, to start the count again |
| `~/.factory/alerts/<owner>/<repo>/<hash>.json`, the alert record; `<hash>` is SHA-256 over kind, urgency and text | The factory (`alert`: the dispatcher, `factory run`, `factory approve`, `factory new`), once an alert's post has succeeded, before an urgent one's email trigger: kind, urgency, text, the posted id, and for an urgent one `email: pending`, rewritten without it once the trigger succeeds. `alertOnce` and `pass-threw` read it, never the inbox's comments (T030, slice 28-5c-5b-1) | A `wx` 0600 temporary file, fsynced, renamed into place, folders 0700 | Never by the factory. The Owner, when an error names it, or to have an alert posted again |
| `~/.factory/alerts/<owner>/<repo>/email-failing`, a failing spell: the id of its alert | The factory, once the spell's `email-failing` alert is posted and recorded (slice 28-5c-5b-2) | As the record | The factory, at the next trigger that succeeds. The Owner, when an error names it |
| `refs/factory/build/<branch>`, the issued ref | Dispatcher, in its own clone, after a Build manifest's push succeeds | `git update-ref` | Never by the factory. The Owner restores it with the command a `manifest-held` alert names |
| `refs/factory/test/<branch>`, the Test ref | Dispatcher, in its own clone, after a Test manifest's push succeeds (T181) | `git update-ref` | Never by the factory. Verify's Test session has ended only when this commit is in the tip's history, is not the tip, and the issued ref, if any, is its ancestor, never by a commit subject; missing or older, Test runs once more; a git failure reading it, other than exit 1, stops the pass |
| `refs/factory/sessions/<id>`, the session's head | The launcher's hand-over, in the record's `project` (slice 28-5c-7b-2; the Stop hook takes the work, by the same steps, into a bare repository in the session's folder that borrows the clone's objects and is removed after each stop, and writes nothing to the clone), once the head passes the pack checks (slice 28-5a): git in the factory's bubblewrap, the clone read-only and nothing writable, with `protocol.allow=never`, sends a full pack of what the session added since the record's head on its stdout, read with a 64 MiB cap; `index-pack --strict` indexes it in a quarantine under the session's own folder, the factory's clone's objects its alternate; there the head must be a commit of that pack, its history back to the record's head whole (`rev-list --objects --missing=error`) and that head its ancestor; only then does the pack move into the factory's clone. Every git call is bounded at 120 s, killed with SIGKILL | `git update-ref`, before the output check. For Spec, the Planner, Test, the Reviewer and Security, which commit nothing, it names the factory's own commit of their output in the factory's clone (slice 28-5b), or the record's head when their files change nothing | Never yet: 28-6c's clean-up rule. It can name a failing or an old head: the passing head is kept apart, below, and 28-6a never pushes this ref |
| `refs/factory/passed/<id>`, the passing head | The launcher's hand-over alone (the Stop hook writes none, slice 28-5c-7b-2), in the record's `project`, only once the station's check passes on the head it read, a Spec or Plan that only waits for the Owner included, and only for a session whose start the launcher saw pass at an assistant message: it goes by that live check, which reads `passed.json` at the first assistant message; the hand-over never reads it again | `git update-ref`, naming the events commit on the head the check passed, whose one parent is that head and which only appends the session's log lines to the work's event log; none when it cannot be made, a git failure, which fails the session, or a log on the branch that is not a regular file, which is the check's finding (slice 28-5c-3b); lines that are not events, a missing log and what passes 4 MiB, or 48 MiB for the log, become factory lines, and the head is kept (slice 28-5c-4a); `update-ref -d` of one already there, only when `rev-parse --verify -q` finds it, before the check | Never yet: 28-6c's clean-up rule. The head 28-6a pushes, checked again |

The record's repo is exactly `owner/name` in GitHub's name characters, neither part `.` or `..`,
both lower-cased; any other is an error. Its fields, and nothing else:

| Field | Meaning |
|---|---|
| `head` | The dispatcher's own manifest commit the record counts at, 40 or 64 hex; absent in Intake's record alone, told by its name, since main moving never resets it: a head there, or none in another, is malformed |
| `factory` | The installed factory's hash when the record was last counted: SHA-256 over `dist/` (or `src/` under the tests) and `factory/`, taken once when `factory dispatch` or `factory run` starts, in the same walk that keeps `factory/`'s files, which the launcher's policy, role files and settings are read from for the whole run |
| `count` | Attempts at `head` (at Intake, for the item) under that hash, each counted when it starts, before the spawn |
| `session` | The id of the last session started at `head`, whose group tells whether it still runs |
| `outcome` | `failed` or `ended`, for the last attempt that settled; absent while one runs or when none was recorded |
| `last` | The last failure's text, session text through `visible()` once; kept across attempts; never in a prompt |
| `finding` | What the check found in that failed attempt's work, through `visible()`, the login token redacted, then cut to 2,000 characters saying how much was cut (slice 28-5c-7b-2): the next attempt's prompt gets it in one factory line, fenced; never in a new manifest's record (slice 28-5c-7b-1) |
| `context_full` | For a failed attempt, true or null only: true when its log has a blocked PreCompact event, null covering both not full and unknown, a missing or unreadable log or a line that does not parse; `result.json` keeps false, an empty log or one with no blocked PreCompact, apart from null |

A missing record is no record. Any other read failure, text that is not JSON, or a record that
fails these checks stops the pass, naming the file and "delete it, by its path, to start its
count again"; it never reads as none. `recordSession`, at step 9, refuses the launch for such a
record instead of stopping the pass.

Each pass also reads the laptop's copy of the Owner key, `~/.factory/keys/approve_ed25519.pub`, at
its start, for every check in it; only a missing file means no copy, and any other failure to read
it stops the pass, naming it (slice 28-5c-5c-2a).

## 2. States

**The session folder** (`sessionRunning`), read for the record's last session by the evidence and
for every folder under `~/.factory/sessions/` by the launcher before every launch. Any entry there
that is not a folder, and any marker that cannot be `lstat`ed for a reason other than its absence,
stops the pass, naming it.

| # | `group.json` | `not-spawned` | `ended` | `session.json` | Reads as |
|---|---|---|---|---|---|
| 1 | yes | — | yes | any | Ended, with no `/proc` scan |
| 2 | yes | — | — | any | `/proc`, read once per launch for every folder (`ProcScan`): on the same boot, running while the leader, the bwrap, with its recorded start time lives, or, the leader gone, a live member of its group (zombies not counted); a process of another user whose stat cannot be read, EPERM under hidepid=1 (hidepid=2 hides it), is skipped, while the leader's, any other read failure, a stat that cannot be parsed and a boot id that cannot be read stop the pass naming the file; else ended. An unreadable or malformed `group.json` stops the pass |
| 3 | — | yes | any | any | Ended: nothing spawned |
| 4 | yes | yes | any | any | Error naming the folder: stops the pass |
| 5 | — | — | yes | any | Ended: the run returned (only the tests' fake runner gets here) |
| 6 | — | — | — | no | Ended: never counted, never spawned |
| 7 | — | — | — | yes | Unknown (`SessionUnknown`): stops the pass, naming the session id, both causes (a stop after `session.json` is written, before claude spawns, or after it spawns, before `group.json`), the `ps` check and removing the folder |

No folder at all reads as ended. Running, to the evidence, makes the tip running; to the launcher,
it refuses the launch with an urgent `session-running` alert naming the group and how to stop it.

**The tip** of the item's branch, in local mode at stations 2–6 (`tipState`):

| Record | The record's session | Tip | What follows |
|---|---|---|---|
| None, or naming another commit | — | New | The station's evidence decides; a session it needs gets a new manifest |
| Names the tip | Its group runs (row 2) | Running | The item waits: no session, no Build round, tick or conflict |
| Names the tip | None recorded, or not running | Spent | Below |

The count read is the record's under the same installed hash, else 0, with nothing written.

**Intake** (`intakeBound`), in local mode, read only while Intake's output is incomplete; a
duplicate marker counts toward that output only from the account `gh api user` returns for the
token in use and never through an App (slice 28-5c-5c-1). The record's last session is read
through `sessionRunning`, in all seven states:

| Last session | Record | Leads to |
|---|---|---|
| — | None | An Intake session |
| Running (row 2) | — | The item waits: no session |
| Row 4 or 7 | — | Stops the pass, naming it |
| Ended | `failed` with `context_full` true | Hold: `context-full`, under any installed hash |
| Ended | Count past `R` under this hash | Hold: `retry-limit`, naming the last session and how it ended: failed with its failure, ended well with what Intake's output still lacks, or no outcome recorded |
| Ended | Otherwise | An Intake session, counted, after one that ended well too |

**A spent tip** (`spentTip`), checked in this order:

| Outcome | `context_full` | Count | Manifest at the tip | Leads to |
|---|---|---|---|---|
| `ended` | — | any | — | Wait, silently, until 28-6's push gives a new head |
| `failed` | true | any | — | Hold: `context-full` |
| `failed` or none | not true | > R | — | Hold: `retry-limit` |
| `failed` or none | as above | ≤ R | Readable, naming the item, the station and the branch | Relaunch on the same commit, no new manifest |
| `failed` or none | as above | ≤ R | Unreadable, or naming another | Hold: `manifest-unreadable` |

The manifest is read by `pendingManifest`: the tip's subject `Dispatcher: station <n>`, its first
changed path exactly `specs/<issue>-<slug>/.station.json`, a 100644 blob of at most 64 KiB read by
the oid `ls-tree --literal-pathspecs` gave, a JSON object naming a station 1–7 and a role. A git
failure there stops the pass. A relaunch takes from the manifest only the role, the task, the
files and the failure line; the rest of the prompt, the Owner's signed answers included, is
rebuilt as for a first attempt.

## 3. One launch, in order

| # | Step | A crash or refusal here leaves | The next pass reads |
|---|---|---|---|
| 1 | Evidence: the branch fetched, the record and the record's session folder read, the spent tip decided | Nothing | A bad record, `group.json`, row 4 or 7 stops every pass until fixed (`pass-threw`) |
| 2 | Holds alerted; `needsSession` and no `pause:<station>` make a target; `available()`, whose `claude --version` runs in an empty `~/.factory/version-check-<random>/`, made for the call and removed after it, a failed one included | Nothing | The same |
| 3 | `createItemBranch` (only when missing), `ensureDraftPr` | A branch or draft PR | The same evidence |
| 4a | New: `writeStationManifest` makes the commit on the fetched tip; `recordIssued` reads the record, refuses when it names that tip (`StackRefused`), else writes count 0 at the new commit | Refused: nothing pushed, the item held. Write or hash failure: nothing pushed, the pass throws | Refused: held again, alerted once. Failure: the same tip, new |
| 4b | The push, fast-forward only; at Build `update-ref` of the issued ref | Before the push: a record naming an unpushed commit; a rejected push the same, and the pass throws. After the push, before `update-ref`: the manifest at the tip, the ref older | The old tip, new: a new manifest, its record replacing. The manifest spent with count 0: relaunched. At Build the older ref only steers the round: the open task may be issued again, counted in Build's cap |
| 4c | Relaunch: no commit; the attempt is on the record's head | Nothing | The same |
| 5 | The prompt rendered from the pinned release, read from the factory clone | Refused (`ReleaseIncomplete`, alerted as `release-incomplete`, its reason opening with `release <tag> (<sha12>): `) when the factory clone lacks the pinned commit, the release lacks the file, or a template is not correct (`$ARGUMENTS` outside its input block, a placeholder with no value): no session, the item holds and the pass goes on. Any other git failure, in the factory clone or reading the Owner's answers or Verify's changed files from the project, which are read before the prompt: an error, and the pass throws | Spent, count unchanged: tried again, alerted once per pin and head |
| 6 | Launcher: the request (session branch, feature folder, a `starting()` at stations 1–6), the still-running scan, the login (`available()` asks for it too, at step 2, before any branch or manifest), the fetch of main and the branch, the history and guardrail checks, config, gh token | Refused (`LaunchRefused`) or an error; no folder | Not counted: tried again. A refusal tied to the item, a protected path in the branch's own commits, holds it, once per branch head, and the pass goes on; any other refusal alerts once per branch head, or once per text before the fetch, and ends the pass; an error throws the pass |
| 7 | The session folder, the clone at the fetched head, the clone's checks, the install, environment, PATH, shell check, `claude --version`. The install: for Define, the Builder and Test with a regular `package-lock.json`, first the checks with no npm: no `node_modules` of any kind and no `npm-shrinkwrap.json` in the clone; `package.json` and the lockfile regular files at the clone's head, read as blobs (a git failure there is an error); the lockfile JSON v2 or later, every entry under `node_modules/`, none a link, each resolving to the registry's tarball of its name and version and, unless bundled, with an integrity. Then the two blobs alone are written to `<clone>.install`, beside the clone, and `npm ci --ignore-scripts --git=<the factory's git> --registry=https://registry.npmjs.org/ --replace-registry-host=never --install-links=false --strict-ssl=true` runs there in the CI sandbox's bubblewrap, the clone not bound at all, only that folder writable beside the install's home and cache, no credential, network only through pasta, under a 10-minute timeout that stops the whole sandbox; its `node_modules` is renamed into the clone and the folder removed whatever happens | Refused or an error, `not-spawned` written and the clone removed (a refusal tied to the item: no role file or no allowed model in the clone, hooks the installed factory refuses in a release the branch kept from its merge base, and Test's failed install). An install sandbox that cannot start, bubblewrap's probe or `attached()` refusing, ran no npm: a refusal that ends the pass. A check that fails or npm's non-zero status is a failed install: Test is refused, after a check with "close the item and file it again", since nothing at Test makes a new head, after npm's status held until the registry or the network, most likely, is back; the Builder and Define start, with one factory line in the prompt: after a check, the first finding fenced and what to change, never "run npm ci"; after npm's status, to run it; never npm's output. A timeout: an error. A crash: a folder with no `session.json`, and the clone | Row 3 or 6: ended. Not counted |
| 8 | `settings.json`, `mcp.json`, `session.json` | A crash after `session.json`: no marker | Row 7: unknown, every pass stops until the Owner removes the folder; never counted |
| 9 | `starting(id, head)` → `recordSession`: at stations 2–6 the record must name the manifest and the clone must be at it, else refused; at Intake the record is made at the first count and the clone is not compared; the count + 1 (from 0 under a new hash) and the id, by rename. A record that cannot be read or written refuses too: an info `LaunchRefused`, never a thrown pass | Refused, `not-spawned`, the record unchanged; the item holds and the pass goes on; a crash after the write: counted, no marker | Refused: not counted; a moved branch reads as a new head. Crash: row 7 until removed, then spent with no outcome: relaunched, the attempt counted |
| 10 | Before it, the nested probe (Claude Code's sandbox inside the factory's bubblewrap, 30 s) and the boot id, either failing a refusal that ends the pass, uncounted; then claude spawned, detached with stdin ignored, in the session's box (`boxArgs`, slice 28-5c-7c-1): the host read-only; home, `/home`, `/root`, `/mnt`, `/media`, `/srv`, `/run`, `/tmp` and `/var/tmp` empty, but for the path to the host's resolver file where `/etc/resolv.conf` resolves under one of them, such as `/run/systemd/resolve/stub-resolv.conf`, which is bound read-only, a `/dev` of its own with `/dev/tty` bound (Claude Code's sandbox binds it from its parent; no process in the box has a controlling terminal, since the spawn is detached, and there is no `--new-session`); of the factory's clone only its `.git` folder and each object folder its alternates name, read-only (a missing alternate, a link or file where a folder belongs, or a clone outside the folders the box hides is refused with the way out), never its working tree; every folder the box shows empty read-only; the session's clone and temporary folder writable, `GH_CONFIG_DIR` among the session's own folders in it; the session's folder as above; and read-only only what the session runs and the host does not show, Node's folder, the installed factory's `dist` or `src`, `factory`, `node_modules` and `package.json`, and the folder of each program on the session's PATH it needs; one that lies under or holds a key folder, without holding home, or is a hidden folder, is an error naming the step, which stops the pass and `factory run`, never a hold. The network is still the host's until slice 28-5c-7d. Its own process group, a PID namespace of its own: every Bash command, in a session of its own, a background task's and a nested bwrap's included, ends when the namespace's first process does, which ends with that bwrap, the factory side SIGKILLed or the bwrap alone. A signal to the factory sends SIGTERM to every member of the group but the bwrap, which would end the namespace at once, and SIGKILL to the group after a 3 s grace; `group.json` | Spawn failure: counted, `not-spawned`, the pass throws; a signal to the factory during a spawn that throws still ends it, and a child with no output pipes (EMFILE, ENFILE) is killed and is a spawn failure. A crash: `group.json` alone | Spawn failure: spent, no outcome, relaunched. Crash: running while the group lives, then spent, relaunched |
| 11 | The session, under its turn, wall-clock and silence caps, the wall-clock's at most 1,440 minutes in `roles.yaml`; a cap that comes while the exited session's output drains, 2 s, does not count, and the run settles as the drain does | — | — |
| 12 | Settle: `ended` once the group is gone, `context_full` from the log, `result.json` | A group still alive: no `ended` | Row 2: running until it goes |
| 12b | Hand-over (slice 28-5c-7b-1), only for a session that ended well at a station with a check (not the Integrator's): the launcher removes the passing head, requires that its live check saw the passed record at an assistant message and that nothing of the group it holds in memory remains, and that the clone is still a real folder at its own path; then, by its own record, never `session.json` or `passed.json`, and under the Stop hook's 540 s deadline (slice 28-5c-7b-2), takes the output into its own clone (64 MiB pack cap, `index-pack --strict`, or its own commit for the roles that commit nothing), runs the station's check, makes the events commit and records the passing head. A Spec or Plan that only waits for the Owner is complete and gets a passing head (slice 28-5c-7b-2) | Incomplete output or a refused pack: `session-failed`, its `finding` kept, no passing head, no events commit. The session ref and the objects read for the check stay. A failure of the factory's own (disk, git, gh), no assistant message or a process still running: `session-failed` with that reason, no `finding` | Failed: relaunched up to `R`, then held |
| 13 | `recordOutcome`: a failure (`SessionFailed`, `SessionCapped`) keeps `last`, `finding` and `context_full`; a success records `ended` | A failure alerted; a failure to record it is named in that alert and throws. A crash, or a failed `ended` write: no outcome | Failed: hold or relaunch. No outcome: spent, relaunched, one more counted session even after one that ended well |

A hold lets the pass go on to the next target: a `StackRefused`, a spent tip's hold read with the
evidence, a prompt refusal, and a `LaunchRefused` tied to one item (`item`: a protected path in the
branch's own commits, no role file, no allowed model, hooks the installed factory refuses in a
release the branch kept, Test's failed install, `recordSession`'s refusals). A held item is
alerted once per head, the head the launcher refused at or else the branch's as fetched (main's for
Intake), and tried again each pass, uncounted. Any other `LaunchRefused`, one that hits every item,
and a failed session end the pass: `startSession` returns, and `dispatchOnce` returns from its
target loop, so no later item is tried that pass.

A new head (anyone's commit at the tip), a newly installed factory hash or a deleted record ends
the count: a new head or a deleted record gets a new manifest, one commit per reset; a new hash
reads count 0 and relaunches on the same commit, though a `context-full` hold stays.

## 4. Bounds

| Bound | Rule |
|---|---|
| The items read | One REST page of at most 100 open issues and pull requests per `owner:` label; a full page halts the pass |
| The count | Attempts at one manifest commit under one installed hash, each counted at step 9, before the spawn, so a factory stopped mid-session still has it counted |
| `R` | One meaning everywhere: a first try and `R` more. A manifest holds once its count is past `R`, after `R` + 1 sessions; Build holds once a task's Build manifests on the branch since main are past `R` (`buildIssues`, T174) |
| Build | (`R` + 1) × (`R` + 1) Builder sessions per task, 16 at 3: each red-CI round is a new manifest with its own count. The conflict session counts the same way, as the task-less manifests. T096 replaces both counts with one retry policy |
| Stations 2, 3, 5, 6 | `R` + 1 sessions per manifest. A new manifest needs a new head, which before 28-6 only another commit or a deleted record gives; past that, T096 and T097's per-item budget |
| Intake | `R` + 1 sessions per item, whatever their outcome, main moving or not; a deleted record, a newly installed hash (but not a `context-full` hold) or a move out of `new` starts the count again |
| Not counted | A `LaunchRefused`, a `StackRefused` hold, a prompt refusal and any error before step 9: no session ran, nothing was spent, and a fix outside the branch (PATH, pin, installed factory, token) takes effect with no new commit. Define, and cloud mode |
| Counted with no session | A claude that fails to spawn after step 9: what was attempted, so the hold comes instead of a retry every pass |
| Hooks | Each has a timeout, a tool call's hooks and the tool together under `SILENCE` (720 s); every program one stop starts, git, `gh` and bubblewrap's probe, takes the time left on one 540 s deadline under its 600 s timeout, never 0, none started once it has passed; a test proves it over every station's stop in its rows (slices 28-5c-1, 28-5c-2) |
| `factory run` | Stops on a failed session, a refusal, a halt, or a pass that starts nothing, and after 20 passes: a relaunch needs another `factory run` or `factory dispatch` |
| One dispatcher | Assumed until 28b. The launcher's `running` flag is per process, the still-running scan sees another factory's session only from its `group.json`, and the cap is checked at step 1 while `recordSession` adds one without checking again: two processes can each relaunch one spent manifest, over the cap by at most the number of processes (deferred (29)). 28b's lock, from before the evidence is read, closes it |

## 5. Holds and alerts

Every alert below is posted once per kind, text and urgency, against the laptop's alert record
(section 1), never the inbox's comments, so "once per" is what the text holds. Only a missing record
means not yet posted: any other failure to read one, or a malformed one, stops the pass, naming the
file and the way out, delete it; for `pass-threw` it is posted anyway, why going to stderr. A failed
post records nothing, so the next pass posts it.

An urgent alert's email is the run of `owner-alert.yml` (slice 28-5c-5b-2). A trigger that fails
leaves the record pending and stops nothing; every pass tries each pending one once at its start,
before it reads the inbox or verifies main, so also when the line is halted or paused, and never
posts the comment again. A record that cannot be listed or read, a failed post of the spell's
alert, and a spell file that cannot be read, written or removed stop the pass. A record that cannot
be written still sends the email, then stops the caller. `factory approve` and `factory new` send
without deduplication, and the next pass on this laptop retries theirs.

Not every text carries `#<issue>`: the holds start with it, a failed
session names `<repo>#<issue>`, and a refusal names the repository and, after the fetch, the
branch and its head, but no issue. A refusal tied to one item holds it, alerted as `#<issue>
holds: <refusal>; <branch> is at <head>`, keeping the refusal's kind and urgency, and the pass goes
on; any other refusal ends the pass.

| Kind | Urgency | Raised when | Once per | Way out it names |
|---|---|---|---|---|
| `retry-limit` | info | A spent tip's count is past `R`; at Intake, the item's | Head (with the count, the last failure, the record's path); at Intake, the item and its last session, with how that session ended | Delete the record, push a new head, or install a new factory release; at Intake, delete the record |
| `context-full` | info | A spent tip's failed attempt had a full context; at Intake, the last session's | Head and last failure; at Intake, the item and its last session | Split the item, then delete the record |
| `manifest-unreadable` | urgent | The record names the tip and its manifest cannot be read as the item's | Tip and record | Reinstall the pinned release, or delete the record |
| `manifest-held` | info | `recordIssued` refuses a manifest on the record's own spent one | Parent head; at Build, the issued ref's state | Delete the record; at Build also `git -C <the dispatcher's clone> update-ref refs/factory/build/<branch> <sha>` when the ref is missing or elsewhere |
| `session-failed`, `session-capped` | info, urgent for an urgent failure | A session that spawned failed or hit a cap; nothing of it is pushed | Its text: role, item, failure | The failure's own; the item relaunches or holds as above |
| `email-failing` | info | An urgent alert's email trigger fails and no spell is open | Spell, until a trigger succeeds; it sends no email | Check that `owner-alert.yml` is on the default branch and enabled, and that `gh` can run it |
| `admission-full` | urgent | A page of 100 open issues and pull requests carries an `owner:` label | The label | Close them or remove the label until fewer than 100 are open; the pass halts |
| `session-running` | urgent | The still-running scan finds a live group | Session and group | `kill -TERM -<pgid>` if no factory runs it, then run again. The pass ends there |
| `launcher-unavailable`, `tampering` | info, urgent | A `LaunchRefused` with no kind of its own, `recordSession`'s refusals included; `available()`'s refusals too, unless they carry a kind of their own | Text and branch head; a refusal before the fetch carries no head, so once per text | Its own: run the factory again for a moved branch; for a protected path in the branch's own commits, a role file or model the branch's release lacks, or hooks the installed factory refuses in a release the branch kept, close the item and file it again (on main: re-pin main to a release that has it); for Test's failed install: after npm's status, waiting until the registry or the network is back; after a failed check, close the item and file it again; tried again each pass. A refusal tied to one item holds it; any other ends the pass |
| `release-incomplete` | info | The factory clone lacks the pinned commit, or the release lacks the station's prompt or commands or has one that is not correct | The pin, its tag and sha, and the head | Fetch the factory clone; pin a release on main that has the file; or, for a template, pin a release on main with a correct `factory/<path>`. The reason through `visible()`. The item holds and the pass goes on |
| `pass-threw` | urgent | `factory run`'s pass throws: a bad record or `group.json` read with the evidence, rows 4 and 7, a record `recordIssued` cannot write, no hash, a spawn failure, an unrecorded outcome | Main's head, the error's kind and first line, with no temporary path, id (but row 7's), pid or time | The error's own: delete the record, remove the folder after `ps`, reinstall the release, free the disk |
| `checks-unreadable` | info | CI's `build-test` at the Builder's head, or Verify's required checks, cannot be read | Head and reason | None but waiting: the item waits until they can be read |
| `build-failed` | info | Build's cap, or a conflict git does not find | Head and task | Close the item and file it again, until T096 |
| `tampering` | urgent | The issued ref's manifest is not in the branch's history | Text | Close the item and file it again |
| `claude-token` | info | A session's login was refused: an assistant line with `authentication_failed` or `oauth_org_not_allowed`, or a result with API status 401, and no successful result (from Claude Code's documentation; (124) records the real stream). No session starts until the token file changes, so no item is relaunched for it | The token file's modification time: the failed session's alert and every later refusal are the same text | Create a token with `claude setup-token` and save it in the file. A missing or unfit token file alerts as `launcher-unavailable`, naming the same way |
| `session-tools`, `claude-version` | info | A session ran without a role's tool, or on another Claude Code version | Text | Set the expected tools from T125's part (7); re-run T125's A8 |

`factory dispatch` runs one pass and alerts nothing when it throws; only `factory run` posts
`pass-threw`. A held item is alerted before the station-pause check, so it alerts during
`pause:<station>` too (deferred (32)); a hold never starts a session and the pass goes on to the
next item.
