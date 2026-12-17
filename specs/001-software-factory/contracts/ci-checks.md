# Contract: CI workflows installed in every project

All are guardrail files under `.github/workflows/`, rendered from the TypeScript profile.

**What CI can and cannot prove.** A `pull_request` run uses the workflow files of the pull
request itself, so CI results count only after `factory merge` has confirmed on the laptop
that no protected file changed (data-model § Pull request merge checks). Even then, the
PR's code runs inside CI, so every job is built to depend on nothing the PR controls:

- Each workflow checks out the **factory repository at the pinned commit** (`<sha>` from main's
  `.factory/config`, not the PR's) and builds the `factory` CLI from it; dependency installs
  use `npm ci --ignore-scripts`. **Exception:** for an upgrade PR (head
  `factory/upgrade-<tag>`), workflows build the CLI from the PR's own pin, because the new
  release's workflows may call checks the old CLI lacks. This is safe because CI results count
  only after `factory merge` has verified the tag's signature and that the PR equals the
  release manifest. An item PR cannot use this path: `factory merge` accepts items only from
  `claude/<issue>-<slug>` and refuses any config change from them.
- Jobs call `factory ci <check>`, never `npm test` or other `package.json` scripts, and use the
  configs, thresholds and test-path patterns shipped in that release
  (`factory/profiles/typescript/ci/`), never the project's own configs.
- Every diff is the safe diff (`safeDiff`): changed files from
  `git diff-tree -r -z --no-renames <base> <head>`; lines from blob-to-blob
  `git diff --text --no-ext-diff --no-textconv`; file types and append-only on the raw blob
  bytes. A plain `git diff`, even with `core.attributesFile=/dev/null`, still applies the pull
  request's `.gitattributes` from the working tree. Every git call runs without the global and
  system config (`GIT_CONFIG_GLOBAL=/dev/null`, `GIT_CONFIG_NOSYSTEM=1`) and without any inherited `GIT_*` variable,
  with `--no-color`,
  `--diff-algorithm=myers` and an explicit `-U`.

- Nothing in the pull request can silence a tool. Test, lint, scan and the type check run on a
  tree written from raw blobs that leaves out every tool config and ignore file the project
  could supply, at any depth (`tsconfig*.json`, `eslint.config.*`, `.eslintrc*`, `.eslintignore`,
  `.semgrepignore`, `.semgrep*`, `.gitleaks.toml`, `.gitleaksignore`, the Vitest and Vite
  configs), and get the release's configs explicitly. Inline suppression is off: ESLint runs with
  `noInlineConfig`, so an `eslint-disable` comment silences nothing and is itself reported, and
  `ban-ts-comment` fails every `@ts-ignore`, `@ts-nocheck` and `@ts-expect-error` (tsc itself
  honours them, so for a type error hidden that way it is `lint` that fails).
- Outside GitHub Actions, the pull request's install and tests run only inside a bubblewrap
  sandbox (`sandboxed()`, T164): no home folder, no agent sockets, an empty environment, no
  network for the tests and only the run's temp folder writable. Without a working bubblewrap
  the check refuses to run them. `factory merge` and `factory approve` always sandbox.

`semgrep` and `gitleaks` come from PATH; each must report the version pinned in the release's
`tools.json` (`--version`), or the check refuses, and a missing tool fails it. Every `scan`
finding names the `finding:<rule>@<path>:<line>` waiver that would cover it.

What remains: test files are PR code. A test can assert nothing, or fail at the base for an
irrelevant reason, and still count. Test code runs with the job's permissions (on the laptop, the
sandbox's), so it can also reach and rewrite the results files the checks read (accepted,
2026-10-09). On the laptop the install step shares the host network, so the pull request's
`.npmrc` can point npm at a service on localhost; npm only sends package GET requests there, and
no pull request code runs with the network on (accepted, 2026-10-09). The independent
review is the control for test quality (spec Risks).

| Workflow / job | Trigger | Passes when | Spec |
|----------------|---------|-------------|------|
| `ci / build-test` | PR, push to `claude/**` | `factory ci test <head>` (the factory's tsc with the release's `tsconfig.json`, then the factory's Vitest with the release's test paths and coverage of every file under `src/`; it writes `coverage/lcov.info`, with repository-relative paths, and `coverage/vitest-results.json`) and `factory ci lint <head>` (the factory's ESLint with the release's `eslint.config.mjs` on every TypeScript file outside `node_modules/` and `dist/`, which the type check covers too; every message counts, and any `.js`, `.mjs`, `.cjs`, `.jsx` or `.tsx` file there is a finding: the profile takes TypeScript only, without JSX) green | QG-1, QG-4 |
| `ci / coverage` | PR | `factory ci coverage` ≥ the stricter of the release's floor and `coverage_min` in main's config, on changed lines | QG-3 |
| `ci / red-green` | PR | Every checked acceptance criterion (below) has at least one test tagged with its `AC-###` that fails against the code at the merge base and passes at the head (for a changed test, its head version is run against the base code). Skipped when the diff touches only the release's test code (`paths` in `test-paths.json`), apart from the item's own feature folder, `specs/<issue>-<slug>` for the branch `claude/<issue>-<slug>` given as `--branch` (T170). A tagged test is red at the base when it fails or its file fails to load, never when skipped; it must pass at the head on its first try and not in `fails` mode. A refactor passes only with a verified `gate:red-green` waiver whose `head` is the current head | FR-042, AC-012, AC-089 |
| `ci / weakened` | PR | No test that passed at the merge base (base tests on base sources) is skipped, todo or missing at the head (head tests on head sources), or there runs in `fails` mode or passes only after a retry; each finding names its `test:<path>#<title>` target, a deleted test file its `test:<path>` | AC-061 |
| `ci / ac-map` | PR | Every checked acceptance criterion has a passing tagged test | QG-2 |
| `ci / size` | PR | Changed lines ≤ the stricter of the release's limit and `size_limit_lines` in main's config | QG-6 |
| `ci / formal` | PR touching `formal/**` or tier 3 | TLC / Dafny checks pass. Not in this release yet (T165): until it is, `factory merge` refuses a tier 3 item and a PR touching `formal/**` with "the formal check is not in this release" | QG-7 |
| `security / semgrep` | PR, weekly on main | `factory ci scan semgrep <base> <head>`: the release's rules (`semgrep.yml`, and its `semgrepignore` as each tree's only `.semgrepignore`, so `tests/` is scanned) with `--disable-nosem` and `--no-git-ignore`, on raw-blob trees of the merge base and the head that hold no `.gitignore`; a match is new when its rule, path and matched text appear more often at the head than at the base. And `factory ci scan markers <base> <head>`: no added line outside `specs/` and Markdown holds `gitleaks:allow`, `nosem`/`nosemgrep`, `eslint-disable`, `@ts-ignore`, `@ts-nocheck` or `@ts-expect-error` | FR-049 |
| `security / npm-audit` | PR | First the lockfile identity rule, shared with `licences`: every package entry of the head's `package-lock.json` but the root and `link: true` ones resolves to exactly `https://registry.npmjs.org/<name>/-/<unscoped name>-<version>.tgz` for a valid npm name and semver version, or the check fails naming the entry. Then `factory ci scan audit <base> <head>`: the pinned npm's `npm audit` against registry.npmjs.org, on the `package.json` and `package-lock.json` of the merge base and the head, each alone in a temp folder with npm's user and global config disabled; fails on an advisory at the release's level (`audit.json`: high and critical) whose ID and package name are not at the merge base; a failed run or lookup fails; a lockfile unchanged since the merge base is not audited (T169) | FR-049 |
| `security / gitleaks` | PR, weekly full history | `factory ci scan gitleaks <base> <head>`: the release's config, with `--ignore-gitleaks-allow` and an empty ignore path, over every commit from the merge base to the head: each commit's added lines (for a merge, only those new against every parent, as `--cc` shows them), in order, as `<sha>/<path>`, and again as `<sha>/<n>`, since the default config's global path allowlist (lockfiles, `node_modules`, any path containing `gitleaks.toml`) cannot be switched off and the pull request names its files; no secrets | FR-049 |
| `security / licences` | PR (with `package-lock.json` unchanged since the merge base it looks nothing up and passes) | `factory ci licences <base> <head>`: every package whose name and version at the head are not at the merge base has, on registry.npmjs.org for that version, a licence the release's `licences.json` allows (an SPDX `OR` needs one allowed side, an `AND` both); a missing licence or a failed lookup fails (T169) | FR-049 |
| `security / new-deps` | PR adding deps | Gate checks pass; job stays failed until a signed Owner waiver for the dependency | FR-050, AC-045 |
| `guardrail-change` | PR | Item and Define PRs: no protected path, `.gitattributes`, `.gitmodules`, `CLAUDE.md`, `CLAUDE.local.md`, `AGENTS.md` or `.factory/config` touched, and an item PR not `.factory/brief.md`, which only Define's may change (no waiver can allow it). Upgrade PRs: protected set equals the manifest of the signed release named in the PR | FR-048, AC-020, AC-086 |
| `append-only` | push to `claude/factory-log`, PR touching `events.jsonl` | No existing line edited or deleted; new lines only at the end of existing files; on `claude/factory-log`, every path under the allowed log paths and only regular text files | FR-028a, AC-065, AC-081, AC-082 |
| `owner-alert` | `workflow_dispatch` | Always fails, so GitHub emails the Owner | FR-034a, AC-075 |
| `review-trigger` | PR opened | (Routine/GitHub trigger) starts Reviewer session | FR-033, AC-031 |

**Checked acceptance criteria** (red-green and ac-map). Tier 2–3: the `AC-###` IDs in the
`spec.md` whose blob hash the verified `spec-approved` record names. Tier 1 (no spec approval):
every `AC-###` ID that ever appeared in `spec.md` in any commit on the branch, so an agent
cannot pass the checks by deleting criteria; removing one needs a `gate:ac-<id>` waiver.
An empty checked set fails both checks, and so does a criterion line without an ID (FR-042,
AC-097). Criterion lines are found by the one parser in `src/stations/checks/spec.ts`, which
the Specify check, ac-map and red-green share: every list item under Acceptance Scenarios or
Edge Cases, and elsewhere each line with two or more of Given/When/Then or any one in bold.
`factory merge` repeats both checks.

`guardrail-change` and `append-only` give early feedback only; `factory merge` repeats both
checks on the laptop and trusts only its own result.

**Verify reads these jobs too** (T168). No agent writes CI, coverage or scan results: the
dispatcher's `verifying → integrating` evidence takes the jobs `required-checks.json` lists for
the `item` kind and the PR's changed files, from the release pinned on main, each from GitHub
Actions workflow runs at the PR's head, as `factory merge` does; every one must be green.
`reports/verify.md` holds only the Review line and its blocking findings, and
`reports/security.md` holds Security's triage. Like every CI result, these count only as far as
CI can be trusted before the merge; `factory merge` reads the jobs again on the laptop.

The release workflow of the **factory** repo only attaches `guardrails.manifest.json`,
`allowed_signers` and `revoked_keys` to a tag the Owner has already signed with
`factory release`; CI never creates or signs a tag.
