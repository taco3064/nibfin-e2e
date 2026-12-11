# Nibfin e2e reference

How to set up and run the suite, its modes, providers, coverage and the gate. The
previous suite is no longer used; its last state is commit `cdcb146`.

## Setup

Node 24 or later. No build step: Node runs the TypeScript sources directly.

```sh
npm ci --ignore-scripts
npm run verify        # typecheck, lint and unit tests (the CI entry point)
```

## Running

Every mode prints one JSON document to stdout; logs go to stderr.

```sh
# Report only, never runs anything (default selection: --all)
npm run e2e -- --list --section 5
npm run e2e -- --uncovered

# Run a selection: --rule and --section are repeatable and combine as a union
npm run e2e -- --rule R5.13 --rule R5.14 --section 3 --gh-nibfin-commit <40-hex sha>

# Run everything (pre-release); adds a gate that needs 100% coverage
npm run e2e -- --all --gh-nibfin-commit <40-hex sha>

# The full run before a release: also the real-AI smoke scenarios, with real Claude
npm run e2e -- --all --real-ai --gh-nibfin-commit <40-hex sha>
```

Only scenarios for the current platform run. Each provisioning step, scenario and
teardown reports `passed`, `failed` or `waiting` (the Proposal is ahead of the
implementation) with a reason. The result's `meta` records the gh-nibfin commit
and the Nibfin image digest `init` pinned (`imageDigest`, `null` when no step
resolved it).

A scenario entry may also carry `samples`: raw output the scenario read, kept so a
unit-test fixture can be refreshed from a real run. Each sample has `name`, `source` (the
command or origin), `text` and, when it was cut, `truncated: true`. A scenario records one
through the optional `ctx.sample(name, source, text)`. The harness hides token patterns,
`#proof=` fragments and the host's secret values in the text and the source before it cuts the
text at 64 KiB, keeps one copy per name (the last), and ignores a call after the scenario's
outcome. A failure while recording is logged and drops the sample; it never changes a
verdict. `status-views` records `status-text` (the person `status` text, with its
`registered:` lines) and `status-json` from one measuring round; `dashboard` records
`help:<command path>` for every leaf command; `config-rejections` records
`light-stage-job` when a light-stage Job, or one without a git workspace, paired an attempt:
the watch's allowlisted container projection (credential variable names only), its start
event, the commit read and its result, and the pending comment that paired it.
Unit-test fixtures made from these samples, and how to refresh them, are in
`test/fixtures/real/README.md`.

Exit codes: `2` usage or validation error, `1` a scenario or a teardown failed
or the `--all` gate did not pass, `0` otherwise.

### Providers and real AI

Every sandbox Runner normally runs the test-only `scripted` provider (Proposal R8.26,
R8.27): no AI is called, and each agent role does what the fixture Issue's
` ```nibfin-script ` block says (`scenarios/lib/script.ts`, format per nibfin-core
`src/stages/README.md`, "Scripted provider"), or its default, which completes the Issue.
The harness's Runner names stand for the station's concurrent jobs (R5.79), and only nibfin-host's
own settings select the provider (R4.17). gh-nibfin offers no `scripted` option, so the harness
writes the test owner's `settings.json` itself, in the station form: the top-level `slots` (the job
count) and a `providers` object that names the one provider, whose `model` is kept, with each other
setting kept. The file is
`${XDG_DATA_HOME:-~/.local/share}/nibfin/host/<GitHub user id>-e2e/settings.json`, on Windows
inside the podman machine VM. nibfin-host reads it only at its start, so the harness then
restarts `nibfin-host-<id>-e2e.service` and waits until `gh nibfin status --json` shows its link to
the Worker connected since another time than before. Two scenarios also change other fields of that
file, with the same restart: model-choice removes and then sets `providers.claude.model` (the
Runner's `NIBFIN_MODEL`, R6.26), and host-memory-check sets `limits.enabled` to `false` and
`limits.memory` to `1024g` (R6.3). Both put `providers` and `limits` back as they were and restart nibfin-host
again, also when they fail or their time limit cuts them off. A harness that is killed leaves the
changed file behind; on a reused machine, delete it before the next run. `prepareFixture`, dashboard-updates and
dashboard-resolution check the provider of all slots before they file a fixture and stop with
`run state: the Runner slots are …; expected scripted (Proposal R8.27)` and the host's state, so
no fixture Job runs on real AI by accident.

Fixtures that need a known result carry a script: the hold fixture delays Shape, for 5 min in
upgrade and 10 min in image-switch (the linux leg's budget bounds it) so that its Job still runs while `gh nibfin upgrade` changes
nibfin-host's settings, dashboard-updates' fixture E holds
Shape for 8 min, long enough to check a busy Runner, and then ends by itself, and the dashboard-resolution fixtures script the
blocked Shape, the repair decision with its options, the Shape choice and the invalid-config
follow-up. Every other fixture runs on the defaults.

Real-AI smoke scenarios carry `realAi: true` because their rules need the real CLI:
model-choice (the model from the Job log's line `[agent] session started: <id> (<model>)`, which
Core prints when the CLI session starts, and the agent run's probe line),
login-volume (the CLI home the observed Shape's agent probes), and runner-add-login,
login-command and dashboard-login-relay (the real CLI login guide). They run only with
`--all --real-ai`; then observed-job and model-choice switch the Runner slots to
`claude` for their Jobs and back to `scripted` afterwards. `--real-ai` is a usage error
with any other selection: retests and rule or section runs never use real AI. Without it
those scenarios are left out, and the rules only they cover (R5.30, R5.34, R6.11, R6.12,
R6.16, R6.26–R6.28, R7.6, R7.11) are listed as `notInMode` (`not run in this mode`) in `--list`,
the result and the gate's plan and report: never a coverage gap, never filed, and coverage
still counts them. A selection whose rules are all real-AI-only runs nothing. An `--all`
run without real AI fails the release check (R8.16) with `N real-AI smoke rules are not run
without real AI; a release needs a full run with real AI`.

model-choice runs four Shape Jobs one after the other, first without a model in the Runner's
provider setting and then with one. Both sandboxes have the Repository variable
`NIBFIN_MODEL=haiku`, which must choose nothing (R6.28):

| Runner's `NIBFIN_MODEL` | `models` in `.nibfin.json` | The Shape must run |
| --- | --- | --- |
| not set | `claude.shape: sonnet` | Sonnet (R7.11) |
| not set | `claude.deliver: sonnet`, `codex.shape: fable` | Opus, Core's default (R6.27, R7.11) |
| not set | no `.nibfin.json` | Opus, Core's default (R6.27) |
| `sonnet` | `claude.shape: opus` | Sonnet (R6.26) |

It ends the work earlier scenarios left in both sandboxes before it switches the slots to
`claude`, so none of that work runs on real Claude.

Scenarios that change a Runner's provider put it back on `scripted`, and a failed restore
fails them as run state: model-choice (with its model) and
dashboard-operations' runner cycle (it moves the slots to `claude` to remove them, and its new
slots get `claude`; restored whether the cycle
passed or failed, before its pause and resume part and the later Dashboard scenarios).
host-memory-check changes no provider, but a failed restore of its limits fails it the same way.

`.github/workflows/e2e.yml` is a protected path, so the workflow input that turns real AI on
is applied by the Owner in a maintenance PR. Until then no workflow run uses real AI, and
every full run reports the release check as failed for that reason. The change:

1. Under `on.workflow_dispatch.inputs`, add:

   ```yaml
   real_ai:
     description: "Full run only: run the real-AI smoke scenarios with real Claude"
     type: boolean
     required: false
     default: true
   ```

2. In the `select` job's `plan` step, add `REAL_AI: ${{ inputs.real_ai }}` to `env`, and in the
   `workflow_dispatch` branch replace `[[ ${#args[@]} -gt 0 ]] || args=(--all)` with:

   ```sh
   if [[ ${#args[@]} -eq 0 ]]; then
     args=(--all)
     [[ "$REAL_AI" == true ]] && args+=(--real-ai)
   fi
   ```

   `--real-ai` is thus passed only for a manual run whose `rules` and `sections` are both empty
   (a full run); a retest (`repository_dispatch`) never gets it.

3. The `run` job does not change: the plan carries the mode (`realAi`) to `npm run e2e -- --plan`.

`--plan <path>` runs the selection of a gate plan (below) instead of
`--all`/`--rule`/`--section`. When the plan's selection also lists scenarios per leg
platform (`selection.scenarios: { windows, linux }`, written only after interrupted retests),
the run executes only the listed scenarios on its platform; coverage and the rules without a
scenario on the platform still come from the whole rule selection. A scenario whose selected
rules are all waiting is reported `waiting` and not run. A step or scenario held back by a required step
names it in `blockedBy`, and `meta.runner` records `RUNNER_NAME`. A scenario that
stops with a precondition not reached because another scenario's product in the
same run is missing names that scenario in `causedBy`; the gate accepts it only as a
registry scenario id.

`--budget-minutes <n>` (default 220, below the 240-minute job timeout) bounds a
run from the harness's start. Provisioning and scenarios stop 30 minutes before
it: the step or scenarios in progress fail with `harness budget of N min ran out
during this step` (or `scenario`), get 2 minutes to unwind, and later ones are
`failed` with `not run: …`. Teardown then runs until the budget ends; a teardown
step it cuts off fails. Each scenario also runs under a time limit of its own:
75 minutes by default, or the scenario's `limitMs` (dashboard-resolution has 90,
model-choice 120).
When it runs out first, only that scenario's signal aborts. The scenario gets the
same 2 minutes to unwind, and its cleanups run. It then fails with `time limit of N
min ran out during this scenario`, quoting its last log line and that line's time
so the failure shows where it stopped. The scenarios after it, and beside it in a
concurrent group, keep running. The result is always written, so `report` can file
requests with the rules. A wait of the issue-fixture kit also fails as soon as the sandboxes
show its goal is out of reach (`gave up waiting for …`), and after 20 minutes
without sandbox activity (`no sandbox activity for N min while waiting for …`).

`--result <path>` writes the result to `<path>` instead of stdout, and a stderr line names
the path. The harness writes a checkpoint before the first step and after each provisioning
step, scenario and teardown that finishes, then the final result. Each write goes to
`<path>.tmp` and is renamed onto `<path>`, so the file always holds one whole result. A
checkpoint is marked `interrupted` with the reason `the run did not reach its end`, so a
harness that stops early for any reason (cancelled, killed, crashed) leaves the last finished
state. The first `SIGINT` or `SIGTERM` interrupts the run through the same run-wide abort the
budget uses. The harness then writes the result so far, marked `interrupted by <signal>`,
starts no teardown and exits `1`. A second signal exits at once.

A leg interrupted after provisioning began can leave:

- The sandbox content, which the next round's reset clears (R8.19).
- Its nibfin-host, which no reset touches. When the VM ends, the host goes silent, and the
  Worker stops counting it as online 100 s after its last sign of life. This needs a Worker and
  a nibfin-host that both have nibfin-core#882, the change that stops counting silent hosts. On
  a machine that keeps running, the nibfin-host keeps running too and stays online.
- The host's registration with the Worker, which stays.
- Jobs in the Worker, which keeps a job until a host reports it done. A host of a later run can
  receive one after the reset deleted its Issue, and then holds it
  (see [Held jobs of deleted Issues](#held-jobs-of-deleted-issues)).

The gate runs no collaborator step. Where the kept
[collaborator step](#collaborator-scenarios-kept-for-a-manual-run) ran, the same holds for the
collaborator's nibfin-host and its registration on the collaborator's own Worker, which the
`sandboxes` guard does not read; see
[after an interrupted manual run](#after-an-interrupted-manual-run).

An `interrupted` result has `interrupted: { reason, notRun: { provisioning, scenarios,
teardown } }`. Its `provisioning`, `scenarios` and `teardown` hold only what finished;
waiting scenarios count, since they are known up front. Everything else selected on the
platform is listed in `notRun`, including a scenario cut off mid-run, and is never marked
`failed`. An interrupted `--all` result fails its gate with `run interrupted: …; N scenarios
not run`. A complete result has no `interrupted` field.

### Held jobs of deleted Issues

Wherever the harness requires that nibfin-host has no running or held job, or counts a held job as
overlapping work, one kind of job does not count: a held job of an Issue in one of the two sandboxes
for which GitHub answers 410 (deleted). The Issue is read with the credential of the account whose
nibfin-host lists the job, and again at each poll. Each such job is named in the log, in a line that
starts with `not counted`. The harness does not remove or finish the job.

The Runner slot such a job takes does not count either: nibfin-host counts a held job as a busy slot
of its provider, and the harness takes that slot off. A `route` or `finish` job takes no slot, so
leaving one out changes no count. Every other busy slot still counts, also one that no listed job
explains. Failure messages still show the busy count as nibfin-host reported it.

Everything else counts: a running job, a job of a commit or of another repository, and a held job
whose Issue answers anything but 410 or could not be read. The failure then says why the deletion was
not confirmed. A 404 is no confirmation, because GitHub also gives it to a reader without access.
The code is `withoutDeletedIssueJobs` in `scenarios/lib/host-status.ts`.

## Gate

`npm run gate -- <subcommand>` decides what to rerun and which `request` Issues
to open in this repository for what the Scope stage or a person must judge;
Nibfin Plus writes them (Proposal R13.4, R8.20). No agent runs in the gate and it
never reads the Proposal. Each subcommand prints one JSON document to stdout
(with a Markdown `summary` for `$GITHUB_STEP_SUMMARY`); the only file it writes
is the one `report` is given with `--requests-out`, and only `release` writes to GitHub (and GHCR),
after the Owner approves it (see Release below).

- `select --delivered <owner/repo>#<n>` (nibfin-core, gh-nibfin or nibfin-e2e),
  `select --rule … --section …` or `select --all [--real-ai]`: prints the plan, with `realAi`
  (true only for `--all --real-ai`, which the harness takes from the plan) and `notInMode`, the
  selected rules only real-AI smoke scenarios cover when the run has no real AI. A delivered Issue selects the
  ids of its approved Shape's `Proposal rules:` line; a Shape without the line,
  with a malformed line, or no single Shape falls back to the `R` ids, ranges and
  `§` sections under the Issue's `## Authority`, and the decisions say so. A
  nibfin-e2e Issue also selects from the files its merged PRs (branches
  `nibfin/issue-<n>` and `nibfin/issue-<n>-cd-<k>`) changed: a `scenarios/**`
  file selects the rules of the scenarios defined in it or in a file importing
  it; `src/**` outside `src/gate/`, or `sandbox-template/**`, selects every rule;
  docs, tests, gate code and configuration select nothing. An
  Issue not closed with `delivered` selects nothing. A rule cited by an open
  `scope` Issue in nibfin-core or gh-nibfin is `waiting`. Selected rules without a
  scenario are `gaps`; other uncovered rules (every one in `--all`) are
  `unselectedGaps` and only listed.
- `report --plan <path> --results <dir>`: reads every `*.json` result under
  `<dir>` (validated against the registry and the map; anything else counts as no
  result) and the run's jobs, then lists, in the printed verdict and the requests
  file, one request per root failure
  (`Scenario failed: <id>`, `Provisioning failed: <step>`,
  `Teardown failed: <step>`, merged across legs), per failed, cancelled or timed-out job without a
  result (`Job failed: <job>`) and per plan gap (`Coverage gap: <rule>`). A
  failed scenario whose `causedBy` names a scenario that also failed in the same
  leg's result is listed, with its rules and actual result, in that scenario's
  `Scenario failed` request instead of its own (Proposal R8.20); otherwise it has
  its own. With `--requests-out <file>` it writes every request it decided on to
  `<file>`; see [Requests file](../README.md#requests-file---requests-out). It files
  nothing itself (see below).
- An `interrupted` result is a usable result in both `report` and `report --leg`
  (Proposal R8.28). Its recorded failures are requested with the same titles and
  grouping as any other. The steps, scenarios and teardowns it
  did not finish are listed as `not run: interrupted, not filed`: never a failure, never
  a coverage gap. The `result used` decision gives the interruption's reason and the job's
  state. Whether `Job failed: <job>` is also requested depends on GitHub's record of the job,
  never on the result. In the final report it is left out only when the job's conclusion
  is `cancelled`. In leg mode, where the job has no conclusion yet, it is left out only
  when one of the job's ended steps is `cancelled`. A `failure` or `timed_out` job, for
  example a crashed harness or a budget that did not hold, still requests `Job failed`; its
  body says the harness did not reach its end and how many scenarios did not run. A
  cancelled leg whose interrupted result recorded no failure requests nothing.
- `report --leg --results <dir>`: the final step of one `run` leg, so that
  leg's failures are collected when it ends instead of after the other leg. It needs
  `RUNNER_NAME` and takes no `--plan`; it reads this run's `plan` artifact only to
  name each request's `assignee` (Proposal R8.20), and goes without one, saying why,
  when it cannot. It lists the root failures of the leg's
  results with the same titles, or, when the leg has no usable result,
  `Job failed: <job>` for its own job (found by `RUNNER_NAME`, still in
  progress) with the steps that failed so far. Other jobs, plan gaps and the
  coverage check are left to the final `report`, which still runs after both
  legs and lists every failure of the run, including what no leg reported (a leg
  whose step did not run or crashed, a job that never reached it). It exits `1`
  only for the leg's own failures, a failed `--requests-out` write or a failed
  GitHub read. It takes
  `--requests-out <file>` like the final `report`, and writes only the leg's own
  requests there (see [Requests file](../README.md#requests-file---requests-out)).
- `select --delivered <owner/repo>#<n> --since-last-retest` plans every Issue delivered
  since the baseline: the newest completed retest run of `e2e.yml` that was not cancelled
  and tested its selection. A run tested its selection when it left exactly one valid
  `plan` artifact and either that plan selects nothing to run or every leg platform it
  selects something on left a valid `result-<os>`; failed scenarios do not matter. A
  completed run that did not (for example one whose `select` job failed before writing a
  plan, or one with a leg that left no result) is passed over with a `retest run <url>`
  `not the baseline` row giving the reason, and the search goes on to older runs; so is a
  run it cannot judge (artifacts it cannot list, expired, unreadable or invalid), which
  reruns more, never less. Reads stop at the baseline. When retest runs after the baseline
  were interrupted by a new delivery (cancelled, or not yet completed) or passed over, it
  reads each one's `plan` and `result-<os>` artifacts, oldest first (Proposal R8.28):
  - the new round runs what they left unfinished (`interrupted.notRun`, `waiting`
    scenarios, and a leg's whole selection when that leg left no result and every leg job
    has completed), with only the rules that run had selected, plus the impact of the
    Issues delivered since the newest interrupted run that made a plan was queued;
  - a scenario they finished, passed or failed, is not run again unless a later delivery
    affects it; `resumed.leftOut` and a `not rerun` row name the run that finished it,
    and that run reported its failures;
  - the plan's `selection.scenarios` lists, per leg platform, exactly what runs;
  - a run with no artifacts ran nothing and is skipped. An artifact that cannot be read,
    is invalid or expired, or a leg still running, gives the plan without interrupted
    runs plus an `interrupted retest` `fallback` row naming the run and the cause.

- `select --verified <owner/repo>@<40-hex sha> --since-last-retest` plans a retest from a commit
  that passed verification instead of a delivered Issue (Proposal R3.58, R3.68). It combines
  with no other selection. With a baseline, and for interrupted runs, it plans exactly as
  `--delivered … --since-last-retest` does, and the `since` row names the commit. Without a
  baseline it takes that repository's Issues delivered in the 24 hours before the commit's newest
  successful `Nibfin · verify` status. When there is no such status or it cannot be read, the
  window ends at the current time and a `verification time` row says why.

The gate does not open or update the "Spec updated" request (titled "Proposal
updated" when opened before the rename); Nibfin Plus does (Proposal R13.5, R8.13).

`report` and `report --leg` write nothing to GitHub. Nibfin Plus creates or
comments on the `request` Issues from the requests files (Proposal R13.4): an
open request with the same title is reused with one comment per run, and the hidden
`<!-- nibfin-plus:run <id> -->` marker, with one
`<!-- nibfin-plus:run <id> leg <platform> -->` marker per leg of a failure built
from leg results, keeps a re-run attempt, the other leg or the final report from
filing the same thing twice. The covering lookup is the gate's (Proposal R8.20): in
the final report, a `Scenario failed` title with no open request, whose earlier
request an open `scope` or `request` Issue's `Origin:` chain leads to, gets
`commentOn` naming that Issue. The lookup follows only public repositories of the
same owner, at most 4 links and 40 timeline reads. `select`'s failure history counts
the `Scenario failed` requests and marked comments written by the Owner (the account
of `NIBFIN_GITHUB_TOKEN`) or by `nibfin-plus[bot]`, and no one else's; it reads
both the `nibfin-plus:run` marker and the earlier `nibfin-e2e:run` one, and both
wordings of the covering paragraph.

`report` only reads with `NIBFIN_GITHUB_TOKEN`: the run, its jobs, later retest
runs and, for the covering lookup, `request` Issues and Issue timelines. The token
needs to read nibfin-e2e's Actions; when it cannot read Issues or timelines, the
lookup is unreadable and the failure is filed as a request.
It needs `GITHUB_RUN_ID`, `GITHUB_SERVER_URL` and `GITHUB_REPOSITORY`
(`taco3064/nibfin-e2e`).

Exit codes: `2` usage or input error (no requests file), `1` a failure was found, a
selected rule has a coverage gap, the `--requests-out` write or a GitHub read
failed, the plan is missing or unusable, or the whole-map coverage check or the
release check (real-AI smoke rules not run) failed in an `--all` run, `0`
otherwise. Not-in-mode rules are listed only. In other runs (`--delivered`,
`--rule`, `--section`) unselected gaps are only listed, and the coverage check row
notes that it does not fail the run. The harness never reads `NIBFIN_GITHUB_TOKEN`
and drops it from every child's environment.

### Release (`release-check`, `release`)

A release publishes one full run's gh-nibfin commit, the nibfin-core commit its image was built
from, and its image digest under one `vX.Y.Z` (Proposal R8.33–R8.37). The Owner starts it by hand
(R8.34, R8.6); gh-nibfin never publishes itself (R8.8).

- `release-check --run <run id> --version vX.Y.Z` writes nothing. It reads the run back from
  GitHub and checks R8.33: a `workflow_dispatch` run of `e2e.yml` on `main` that is completed with
  conclusion `success`; its `plan` artifact selects every rule with real AI (the run API has no
  `workflow_dispatch` inputs, so empty `rules` and `sections` are read from the run's own plan);
  every leg's `result-<os>` is a full real-AI result that is not interrupted, has `gate.passed`, and
  records a 40-hex `ghNibfinCommit` and a `sha256:` `imageDigest`. Both legs must record the same commit and the same digest. An expired artifact
  fails ("start a new full run"). It then checks that the version is `vX.Y.Z`, that neither gh-nibfin
  nor nibfin-core has a tag or a published Release of that name (it uses the read-only `github.token`,
  so it cannot see draft Releases; `release` also checks drafts through the App token), that both commits exist, that GHCR has no tag of that name, and reads the image's `org.opencontainers.image.revision`
  (the same on every platform image of the index) as the nibfin-core commit. It needs
  `NIBFIN_GITHUB_TOKEN` (Actions read on nibfin-e2e), reads GHCR anonymously, prints
  `{ evidence, decisions, summary }` and exits `0` when every check passes, `1` when a check or a read
  fails, `2` for usage.
- `release --run <run id> --version vX.Y.Z --assets <dir>` repeats those checks itself (it trusts
  nothing from an earlier job; its checks see draft Releases through the App token), validates
  `--assets` (only regular, non-empty files named `gh-nibfin_<version>_<platform>`, which is the output of
  gh-nibfin's `scripts/build-release.sh <version> <digest> <dir>`), and then writes in this order, stopping at
  the first failure:
  1. gh-nibfin tag `<version>` on the evidence commit (`POST git/refs`);
  2. gh-nibfin **draft** Release;
  3. each executable as an asset of the draft;
  4. nibfin-core tag `<version>` on the image's revision commit;
  5. nibfin-core Release (notes: the image digest and the gh-nibfin Release);
  6. GHCR: the index's exact bytes put under `<version>`, so the digest does not change;
  7. the gh-nibfin Release is published (users' `gh extension install`/`upgrade` see it only now).

  It reads back both tags, both Releases, the gh-nibfin assets and the GHCR tag and prints
  `{ evidence, written, decisions, summary }`. On a failure the output names the failing step and every
  item already written. There is no resume: a rerun fails on the existing tag (R8.37), and the next action is the
  Owner's (remove the tag and its draft, or release a new version). It needs `NIBFIN_GITHUB_TOKEN`,
  `RELEASE_GITHUB_TOKEN` (the release App's installation token for gh-nibfin and nibfin-core) and `RELEASE_GHCR_TOKEN` (the Owner's classic
  token with `write:packages`, used only for the GHCR token exchange). No token, header or credential
  appears in its output. Exit codes: `0` only when the read-back matches, `1` otherwise, `2` for usage.

### Owner maintenance change: release workflow

`.github/workflows/release.yml` is a protected path, so the Owner applies it. Nothing is written before
the Owner approves on GitHub (R8.35): only the `publish` job holds write credentials, and it runs in the
GitHub Environment `release`, whose required reviewer is the Owner. The build runs in a job
without credentials, because gh-nibfin's build executes its `npm ci` and `go build`.

```yaml
name: release
on:
  workflow_dispatch:
    inputs:
      run_id:
        description: The full run of e2e.yml that is the evidence (R8.33)
        required: true
      version:
        description: vX.Y.Z
        required: true
concurrency:
  group: release
  cancel-in-progress: false
permissions:
  contents: read
jobs:
  build:
    runs-on: ubuntu-24.04
    timeout-minutes: 30
    permissions:
      contents: read
      actions: read
    outputs:
      commit: ${{ steps.check.outputs.commit }}
      digest: ${{ steps.check.outputs.digest }}
    steps:
      - uses: actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803
        with:
          persist-credentials: false
      - uses: actions/setup-node@249970729cb0ef3589644e2896645e5dc5ba9c38
        with:
          node-version: '24'
          package-manager-cache: false
      - run: npm ci --ignore-scripts
      - id: check
        env:
          NIBFIN_GITHUB_TOKEN: ${{ github.token }}
          RUN_ID: ${{ inputs.run_id }}
          VERSION: ${{ inputs.version }}
        run: |
          npm run --silent gate -- release-check --run "$RUN_ID" --version "$VERSION" > check.json
          jq -r .summary check.json >> "$GITHUB_STEP_SUMMARY"
          echo "commit=$(jq -r .evidence.ghNibfinCommit check.json)" >> "$GITHUB_OUTPUT"
          echo "digest=$(jq -r .evidence.imageDigest check.json)" >> "$GITHUB_OUTPUT"
      - uses: actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803
        with:
          repository: taco3064/gh-nibfin
          ref: ${{ steps.check.outputs.commit }}
          path: gh-nibfin
          persist-credentials: false
      - uses: actions/setup-go@924ae3a1cded613372ab5595356fb5720e22ba16
        with:
          go-version-file: gh-nibfin/go.mod
          cache: false
      - env:
          VERSION: ${{ inputs.version }}
          DIGEST: ${{ steps.check.outputs.digest }}
        working-directory: gh-nibfin
        run: scripts/build-release.sh "$VERSION" "$DIGEST" "$GITHUB_WORKSPACE/release-assets"
      - uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2
        with:
          name: release-assets
          path: release-assets
          if-no-files-found: error
  publish:
    needs: build
    runs-on: ubuntu-24.04
    timeout-minutes: 30
    environment: release
    permissions:
      contents: read
      actions: read
    steps:
      - uses: actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803
        with:
          ref: ${{ github.sha }}
          persist-credentials: false
      - uses: actions/setup-node@249970729cb0ef3589644e2896645e5dc5ba9c38
        with:
          node-version: '24'
          package-manager-cache: false
      - run: npm ci --ignore-scripts
      - uses: actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333 # v8.0.2
        with:
          name: release-assets
          path: release-assets
      - id: app
        uses: actions/create-github-app-token@<full commit SHA of the chosen release>
        with:
          client-id: ${{ vars.RELEASE_APP_CLIENT_ID }}
          private-key: ${{ secrets.RELEASE_APP_PRIVATE_KEY }}
          owner: taco3064
          repositories: gh-nibfin,nibfin-core
      - env:
          NIBFIN_GITHUB_TOKEN: ${{ github.token }}
          RELEASE_GITHUB_TOKEN: ${{ steps.app.outputs.token }}
          RELEASE_GHCR_TOKEN: ${{ secrets.RELEASE_GHCR_TOKEN }}
          RUN_ID: ${{ inputs.run_id }}
          VERSION: ${{ inputs.version }}
        run: |
          set +e
          npm run --silent gate -- release --run "$RUN_ID" --version "$VERSION" --assets release-assets > release.json
          code=$?
          jq -r .summary release.json >> "$GITHUB_STEP_SUMMARY"
          exit "$code"
```

The inputs go through `env`, never into a script, and the gate validates them again. The `publish` job runs on
a fresh runner, executes none of gh-nibfin's code and treats the build artifact as opaque bytes: it checks the names and
uploads them. Pin `actions/create-github-app-token` to the full SHA of a release, like the other actions.

The Owner also sets up, as manual maintenance, outside this repository's files:

- the Environment `release` with the Owner as required reviewer;
- the release GitHub App, installed only on gh-nibfin and nibfin-core with Contents write, with its client id
  (`RELEASE_APP_CLIENT_ID`, a variable) and private key (`RELEASE_APP_PRIVATE_KEY`) in the Environment;
- the Owner's classic token with `write:packages` as the Environment secret `RELEASE_GHCR_TOKEN`
  (a GHCR push token is requested with HTTP Basic auth from `ghcr.io/token`; check it on the first release);
- the `v*` tag rulesets of gh-nibfin and nibfin-core that allow only that App to create tags (R8.37).

### Owner maintenance change: interrupted runs

`.github/workflows/e2e.yml` is a protected path, so this part of Proposal R8.28 is applied
by the Owner in a maintenance PR:

1. In the `run` job's `Run the harness` step, replace the `> result.json` redirect with
   `--result result.json`:

   ```sh
   npm run --silent e2e -- --plan gate/plan.json --gh-nibfin-commit "$COMMIT" --result result.json
   ```

   Actions sends a cancelled step's `SIGINT` and `SIGTERM` only to the step's shell, which
   does not pass them to `npm` or the harness. Until this change lands, a cancelled Linux
   leg therefore leaves an empty `result.json` and still requests `Job failed`. With it,
   `result.json` always holds the last checkpoint. The upload and `File this leg's
   requests` steps copy only `result.json`, never `result.json.tmp`.

2. Let an `issue-delivered` run cancel a running retest, while manual `workflow_dispatch`
   runs are neither cancelled nor cancel others. This is the
   workflow's `concurrency` and is the part that actually interrupts retests.

## Host provisioning

Execution runs on a fresh GitHub-hosted runner (`ubuntu-24.04` or
`windows-2025`) with Git, Go, Node and `gh` installed. e2e does not verify
macOS (Proposal R8.24); macOS support is checked by hand outside e2e (R6.30).
The steps run only when a selected scenario `requires` them (directly or
through another step), in this order:

| Step           | What it does                                                                                                                                                                                                                                                                                                                                                                                                                     |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `gh-nibfin`    | Needs `E2E_APP_USER_TOKEN`, read first. Clones gh-nibfin at `--gh-nibfin-commit`, builds `dashboard/` then the binary, installs it with `gh extension install .`, and writes the [App user token file](#the-owners-profile-and-app-user-token)                                                                                                                                                                                                                                                                                                     |
| `podman`       | Linux: checks Podman. Windows: installs the pinned Podman MSI (sha256 checked) and runs `podman machine init`; `station add` starts the machine                                                                                                                                                                                                                                                                                   |
| `claude-login` | Writes the Claude token into `env` of `settings.json` in the `nibfin-home-claude` volume, keeping every other key                                                                                                                                                                                                                                                                                                                |
| `sandboxes`    | Needs `gh-nibfin`. Refuses, before any write, when `gh nibfin status --json` lists no installation of the staging App on the sandbox owner or when another host stays online on the staging Worker for 5 minutes; then resets both sandboxes and reads them back. Without this machine's station the Worker lists no hosts, so none are counted (recorded as `hostsCounted: false`) |
| `nibfin`       | In a clone of the execution sandbox: records the host state (`hostBefore`; on Windows it first adds a `[wsl2]` section with the default `nestedVirtualization=true` when `.wslconfig` has none), then `gh nibfin station add claude --jobs <n> --yes` (4 on Linux, 2 on Windows, recorded as `runnerCount`), run in the host user's home directory (recorded as `runnerAddDir`) because registering the host must not depend on a Repository (R5.29; the step fails when git finds that directory in one, and writes nothing there), which installs the station's nibfin-host; reads the image digest from `status --json`; puts the station on `scripted` (recorded as `provider`; with a restart, recorded as `providerRestart`, when nibfin-host is running, else written before it starts); `init` on execution then peer, both in the clone, which registers them and starts a nibfin-host not started yet. It then checks that the Worker lists both sandboxes (`registered`) and that `init` left no pull request and no commit (R5.35), and records each sandbox's `main` head and tree as its baseline and the station as `nibfinHost` |
| `observed-job` | Runs one fixture on the execution sandbox through Shape, Deliver and Review (on the `scripted` defaults; with `--real-ai` on Claude) and records what its Jobs ran with (container projection, probe output, log facts, login volume facts, how the PR ended) for the scenarios that read it                                                                                                                                                                                        |

After the scenarios, teardown runs for every step that ran, in reverse order:
nibfin-host, then a second reset of both sandboxes, read back to show nothing is left, and last the
removal of the App user token file.
The nibfin-host teardown has three parts: the station goes back to `claude` in `settings.json` without a
restart (`station remove claude` answers `no_stations` for a station on `scripted` alone and would leave
nibfin-host and its key), the open Issues are closed and the work left on both sandboxes is
ended (up to 5 minutes each), and `station remove claude` stops nibfin-host and revokes its key.
A problem in the first two is added to the reason and the removal still runs. The second reset
first waits up to 6 minutes for this host's station to be idle, and fails with the last state read
when it is not. [Held jobs of deleted Issues](#held-jobs-of-deleted-issues) do not count.

The gate's owner is the test account `june-shoal` (Proposal R8.19, R8.29). It owns both sandboxes
and plays the owner role on the staging Nibfin App and Worker. The gate registers no host and no
Repository with the Worker of the account Nibfin is developed with.

### The owner's profile and App user token

Every child process the harness starts has `NIBFIN_PROFILE=e2e`, whatever the starting shell sets, so
each of the owner's `gh nibfin` commands uses the staging App and Worker and its own nibfin-host,
whose names end in `-e2e` (R8.30, R8.31).

`gh nibfin` proves who it is with an App user token (R5.104). The `gh-nibfin` step writes the file
gh-nibfin reads it from, `<config>/nibfin/auth/<june-shoal's user id>-e2e.json` with mode 0600, from
`E2E_APP_USER_TOKEN`. `<config>` is `$XDG_CONFIG_HOME` or `~/.config` on Linux and `%AppData%` on
Windows. The token does not expire, so the step's teardown removes the file.

The harness needs these environment variables:

- `E2E_APP_USER_TOKEN`: `june-shoal`'s user token of the staging App, from one authorization with
  user-token expiry turned off. It reaches gh-nibfin only through the token file, never a child's
  environment or arguments, and is redacted like the other tokens. Without it the `gh-nibfin` step
  fails naming it.
- `E2E_OWNER_TOKEN`: `june-shoal`'s classic token with the scopes `repo` and `workflow`, the `gh` login. It is never sent to the Worker.
  - `repo`: the sandbox reset, fixtures, Issues, settings and rulesets, in the public and the
    private sandbox.
  - `workflow`: writes to `.github/workflows/` in the sandboxes. `init-files` adds old workflow
    files, `init-settings` removes `ci.yml` and puts it back, a reset restores the template, and
    `init` opens its cleanup pull request.

    `init-settings` judges `init`'s default-branch ruleset by the sandbox's delivery mode
    (Proposal R3.58, R5.76, R7.16). The template has no `.nibfin.json`, so the provisioning `init`
    and the rerun over a seeded ruleset must add no required check. The scenario then writes
    `.nibfin.json` with `{"waitForCi": true}` to the execution sandbox's `main`, where `init` must
    require the CI job, and, in that mode, also removes `ci.yml`, where `init` must require none
    (R5.77). Before each of these two steps it closes the execution sandbox's open Issues and ends
    the runs and Job containers earlier scenarios left, and the step does not start if an Issue is
    open after that. After each of these steps `main` goes back to the baseline and `init`'s default-mode
    ruleset is re-created.

  A classic token reaches every Repository its account can access, which is accepted for a dedicated
  test account; the harness writes only to the two sandboxes. It sends the token only in its own
  GitHub API calls, as `GH_TOKEN` to `gh` and `gh nibfin`, and in the `setup` scenario's one
  `GET /app/status` call to `june-shoal`'s own Worker (Proposal R5.88). No other variable name is
  read for it.
- `E2E_CLAUDE_TOKEN`: the output of `claude setup-token`. It reaches the login
  volumes (the Owner's, and in the kept collaborator step `e2epeer`'s) only through a helper
  container's stdin.
- `E2E_APP_READ_TOKEN`: the run's own `github.token`, an installation access token of GitHub
  Actions. The scenarios `setup` and `image-digest` use it only to read the test owner's App
  (`GET /apps/{slug}`), which it can read only while the App is public (Proposal R5.82). It is no
  user's token, so `GET /user` cannot identify it; instead a value that does not start with `ghs_`
  is refused before any read, without being shown, because a user's token such as the owner's own
  reads a private App too. Without a usable value these scenarios report `precondition not reached`
  naming the variable and do not run `setup`. It is redacted like the other tokens and reaches no
  child process. A used-up rate limit is never taken for a private App.
- `E2E_CLOUDFLARE_API_TOKEN` and `E2E_CLOUDFLARE_ACCOUNT_ID`: provisioning needs neither. Only the
  scenarios `setup`, `upgrade`, `image-switch` and `image-digest` read them, with `cloudflareEnv()`
  (`scenarios/management/setup.ts`), which fails naming a missing one. The API token reaches only
  `june-shoal`'s Cloudflare account and signs in to Cloudflare, as `CLOUDFLARE_API_TOKEN` for that
  one command, for `gh nibfin upgrade` and a `setup` rerun (Proposal R5.92). The account id is for the
  harness's own reads.

No child process gets any `E2E_*` variable, and none inherits `CLOUDFLARE_API_TOKEN`,
`CLOUDFLARE_ACCOUNT_ID` or `CLOUDFLARE_API_TOKEN_PEER` from the harness's environment. Clones and
builds go under `.e2e-work/`, which is deleted at the start of a run and ignored by Git and lint.

The sandboxes are fixed: `june-shoal/nibfin-e2e-sandbox` (execution, public) and
`june-shoal/nibfin-e2e-sandbox-peer` (private). A reset makes `main`'s tree equal
`sandbox-template/` (with a fast-forward commit), leaves `main` as the only
branch, and deletes every Issue, label, Actions secret and variable, deploy key,
ruleset and tag. It closes open pull requests, cancels unfinished workflow runs and resets the
merge and pull request settings and the visibility. Collaborators, the registration with the
Nibfin Worker and the App installation are not touched.

**Only one host at a time may use the sandboxes.** A matrix of hosts must run its
legs one after another (`strategy.max-parallel: 1`). Before the first reset the `sandboxes` step
reads which hosts `june-shoal`'s Worker has online. Only these count: a host on another account's
Worker never delays or refuses the reset. The Worker may still count a host whose VM just
ended, until 100 s after its last sign of life, so the step reads again for up to 5 minutes. That
wait must stay longer than the Worker's limit, so that such a host drops out of the count within it.

If this machine has no station yet, the Worker lists no hosts for it, so the step cannot count other
hosts and resets; the workflow's one-leg-at-a-time order is then what keeps hosts apart.

If another host is still online then, the step refuses with nothing reset. The reason gives the
Worker URL, the hosts online (by name when this machine has its own nibfin-host) and registered,
the jobs queued and running, and how long it waited. `status` cannot prove which of two causes
applies, and running jobs do not either, since a vanished host's started jobs stay:

- Another run or machine is using the sandboxes. Wait for it to end, then run again.
- A host left by an interrupted leg is still counted as online. Check that the deployed Worker has
  nibfin-core#882: `build` at `<Worker URL>/live` is the nibfin-core commit the staging Worker was
  built from. The limit also needs a
  nibfin-host that has the change; an older one counts as online until its connection closes.

A host list that cannot be read is an error, never taken for none; on a machine used before, that
happens while the `settings.json` of a removed nibfin-host is left without its key, so delete that
file first. The check catches only some overlaps; it does not make concurrent hosts safe.

## Collaborator scenarios (kept for a manual run)

The collaborator scenarios (Proposal R5.57–R5.59, R5.75, R5.87) are run by hand: they are not part
of the automatic retest or the release gate, and CI stores no token of the collaborator's account
(R8.32). The collaborator is Nibfin's own development account with the test profile `e2e`, and it
acts only on the private sandbox. The gate's registry lists none of these scenarios, `--all`,
`--rule`, `--section` and `--plan` never select them, and the coverage map records their rules as
not e2e.

### Starting the run

```sh
npm run e2e -- --collaborator --gh-nibfin-commit <40-hex sha> [--budget-minutes <n>] [--result <path>]
```

It goes with no selection or report option (`--all`, `--real-ai`, `--rule`, `--section`, `--plan`,
`--list`, `--uncovered`).

**It is Linux only, and it changes the machine it runs on.** It uses `sudo` without a person, and as
the user who starts it:

- replaces that user's `gh nibfin` extension with the build of the commit, and leaves it installed
  (to go back: `gh extension remove nibfin`, then `gh extension install taco3064/gh-nibfin`);
- writes the Owner's Claude token into that user's `nibfin-home-claude` volume;
- runs the Owner's `runner add`, which installs the test owner's nibfin-host, and removes it again in
  the teardown;
- creates the OS user `e2epeer` with subordinate ids and linger, and its own nibfin-host. The user
  stays after the run.

### What to set up first

- **Tools:** those the [Owner steps](#host-provisioning) use (Node 24 or later, Git, Go, `gh`,
  rootless Podman with a systemd user manager), with `gh`, `git` and `podman` installed system-wide,
  so that `e2epeer` runs them too, and `sudo` without a password.
- **gh login:** `gh auth login` on this machine as the development account, with the scopes `repo`
  and `gist` (`gh auth refresh -h github.com -s repo,gist` adds them). The harness reads it with
  `gh auth token --hostname github.com`, ignoring an inherited `GH_TOKEN` or `GITHUB_TOKEN`, and asks
  `GET /user` for its login and scopes. Without `gist`, gh-nibfin cannot find the account's Worker.
- **Access:** that account is a collaborator with the role Write, not Admin, on the private sandbox.
  The harness invites nobody and changes no access.
- **The `e2e` profile set:** that account's set of the profile `e2e`, its own App and Worker
  (Proposal R8.30), already set up, with that App installed on the private sandbox.
- **`E2E_COLLABORATOR_INSTALLATION_ID`:** the id of that installation, the number at the end of the
  URL of the App's Configure page (GitHub Settings of the test owner, Applications, Installed GitHub
  Apps). It is not a secret. The installation must select its repositories ("Only select
  repositories") and have the private sandbox. GitHub refuses to remove an installation's last
  repository (documented for organizations); if it refuses here, also select another repository of
  the Owner's that the scenarios do not use. Without the variable `collaborator-withdraw` reports
  `precondition not reached` and writes nothing. With `E2E_OWNER_TOKEN`'s scope `repo` that scenario
  removes the private sandbox from the installation and adds it again (R5.61).
- **The Owner's variables**, in the environment at run time (see
  [Host provisioning](#host-provisioning)): `E2E_OWNER_TOKEN`, `E2E_CLAUDE_TOKEN`,
  `E2E_APP_USER_TOKEN`. `E2E_APP_READ_TOKEN` is not needed.

### The account and the profile

Without a gh login, without the scope `repo` or `gist` (or with a token whose OAuth scopes GitHub
does not report), with a token GitHub rejects, or with a login that is the test owner, the run exits
`2` with `{"error":{"kind":"account",…}}` and the next step, before any step runs or anything is
written.

The token is held only in memory, as `HostServices.collaborator`, and is redacted from reasons and
facts like the harness's other secrets. The harness sends it in its own GitHub API calls as that
account and as `GH_TOKEN` to `e2epeer`'s `gh`, on the first stdin line of the `sudo` wrapper: never
as an argument, and never stored in the repository, `.e2e-work/` or `e2epeer`'s home. The clone of
the private sandbox uses it too: for that one command git asks only `gh` for the credential.

Every command that runs as `e2epeer`, so every `gh nibfin` command of the collaborator, has
`NIBFIN_PROFILE=e2e`, as the Owner's have, whatever the shell that starts the run sets; the two sets
belong to different OS users and GitHub accounts. With the
profile gh-nibfin suffixes every name of the set (R8.30): the collaborator's nibfin-host container
and unit are `nibfin-host-<id>-e2e`, its settings directory is `nibfin/host/<id>-e2e` and its Worker
is `nibfin-<id>-e2e`. A Worker without the suffix is not taken for its own.

### Order and result

The provisioning steps run in this order: `gh-nibfin`, `podman`, `claude-login`, `sandboxes`,
`nibfin` (the [Owner steps](#host-provisioning)), then `collaborator`. Then the four scenarios run,
and the teardowns of the steps that ran, in reverse order, `collaborator` first.

The result is the `RunResult` JSON of the other runs, on stdout or in `--result`, with the same
checkpoints, [budget](#running), signals and exit codes `0` and `1`. Its `meta.mode` is `select`, it
has no `gate`, and its `excluded` lists the rules the four scenarios declare, each with the coverage
map's reason. The `sandboxes` guard refuses to start while another run's host is online on the test
owner's Worker.

### After an interrupted manual run

No teardown runs after an interruption. Besides what [any interrupted run](#running) leaves, both
nibfin-hosts of this machine keep running with their slots on `scripted`, registered with their
Workers. The `sandboxes` guard refuses neither: it does not count this machine's own host and does
not read the collaborator's Worker. Remove both before you start again.

In each host's `settings.json`, move the station back to `claude` (give `providers` a `claude` entry
alone and keep `slots`), because `station remove claude` answers `no_stations` for a station on
`scripted` alone. Then:

- The Owner's, as the user who started the run: the file is
  `~/.local/share/nibfin/host/<test owner id>-e2e/settings.json`. With `NIBFIN_PROFILE=e2e` and
  `GH_TOKEN` set to the value of `E2E_OWNER_TOKEN` in the environment (not as an argument), run
  `gh nibfin station remove claude --yes`. Then delete
  `~/.config/nibfin/auth/<test owner id>-e2e.json`. The token in it does not expire; the Owner can
  also revoke it.
- The collaborator's, in a shell of `e2epeer` (`sudo -u e2epeer -H /bin/bash`): the file is
  `~/.local/share/nibfin/host/<development account id>-e2e/settings.json`. Then run
  `export XDG_RUNTIME_DIR=/run/user/$(id -u) NIBFIN_PROFILE=e2e`,
  `IFS= read -rs GH_TOKEN && export GH_TOKEN` (paste the development account's token) and
  `cd ~/sandbox && gh nibfin station remove claude --yes`.

The same two steps for the Owner's station and token file apply after an interrupted automatic leg on
a machine that keeps running.

### Steps and scenarios

The `collaborator` step requires `gh-nibfin`, `podman` and `nibfin`:

| Step | What it does |
| --- | --- |
| `collaborator` | Linux only. Before any write, checks that the token belongs to the given login and that this account has write (not admin) access to the private sandbox. Creates the OS user `e2epeer` (subordinate ids, linger and its user manager); installs the built gh-nibfin for it; clones the private sandbox into its home with the collaborator's token on stdin; writes its `nibfin-home-claude` volume; checks that its `gh` is signed in as that account. Then, as the collaborator, `runner add claude --count 1` installs its own nibfin-host (`nibfin-host-<id>-e2e`) beside the Owner's and registers it with its own Worker, `nibfin-<id>-e2e` (R5.57, R5.75, R8.30), the slot goes to `scripted`, and `init` registers the private sandbox with that Worker (R5.58). It reads back the collaborator's host, Worker and that registration, and that the Owner's nibfin-host is as before |

Four scenarios judge the collaborator's side, in this order. Each can also run alone: it needs only
the `collaborator` step. Each declares that it runs after the ones before it.

| Scenario                | What it does                                                                                                                                                                                                                                                                                               |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `collaborator-register` | Deletes the label `request` of the private sandbox, runs the collaborator's `init` again and checks that it changed no setting, opened no pull request and printed the install link of the collaborator's own App; checks the private sandbox's registration and both accounts' hosts; puts the label back |
| `collaborator-issue`    | Opens an Issue on the private sandbox whose only Assignee is the collaborator, gives consent as that account when Nibfin asks for it, and follows it to `shaped`: which App wrote, which Worker and Podman ran the Shape, with which login volume and commit, and that the Owner's status shows none of it |
| `collaborator-withdraw` | Removes the private sandbox from the installation of the collaborator's App, checks for 5 minutes that an Issue assigned to the collaborator gets no comment, label, job or container, installs the App again and requires the same Issue to be picked up                                                  |
| `collaborator-remove`   | Runs the collaborator's `runner remove claude` and checks that only its own nibfin-host ended: the Owner's Worker still lists the private sandbox, whose branches are the same. It is the last of the four and leaves that host removed                                                                    |

They do not show that no credential is shared anywhere, only who writes, which Worker and host are
used, and that the collaborator's outputs and the Job's log hold no known secret. They look at one
sandbox, not at every repository outside the installation, and the slot runs on `scripted`, so no
real AI login of the collaborator is used. A label, an installation or a fixture Issue that could
not be put back fails its scenario as run state. If a run is killed while the App is removed, the
next `collaborator-issue` or `collaborator-withdraw` installs it again; without one, the Owner adds
the private sandbox on the installation's Configure page.

Commands as `e2epeer` run through `sudo -u e2epeer -H` (passwordless on hosted
Linux runners), so they get none of the harness's environment. In `e2epeer`'s home the
harness reads and replaces only nibfin-host's `settings.json`, through fixed scripts that run as
`e2epeer`; it never reads the `host-key` or a private key. A failed command as `e2epeer` names
the user, its `HOME`, the whole command and the end of its output.

A scenario reaches the collaborator through `peer()` of its context (requires `collaborator`): its
login and id, home and clone, `ghNibfin(args)` in that clone, its own `github` client,
`runnerHost(kit)`, its nibfin-host for the shared Runner helpers (pass them `PEER_RUNNER_COUNT`), and
`kit(kit)`, the scenario's kit with every command run as `e2epeer` while its GitHub client stays the
Owner's. `facts('collaborator')` has the output of its `runner add` and each `init` (`commands`),
its `nibfinHost` and the private sandbox as `registered` with its Worker.

The step's teardown must run before that of `nibfin` and the second reset of the sandboxes. It ends
the collaborator's nibfin-host in the same three parts as the Owner's, with the collaborator's own
commands (up to 2 minutes for the work left on the private sandbox). It then checks that the
collaborator has no slot and no running service left, and that the Owner's nibfin-host is as it was
right before this teardown. Its Worker keeps the private sandbox registered, as the Owner's keeps the
sandboxes. Without the account the teardown touches nothing and reports that.

## Dashboard and site scenarios

`scenarios/dashboard/` starts `gh nibfin dashboard --no-browser` on the provisioned
host and drives it in headless Google Chrome through `playwright-core` (no browser
is downloaded; the host needs Google Chrome, which GitHub-hosted `ubuntu-24.04`
has). `scenarios/site/` checks the public site's Live page. Elements are found by accessible role, name and visible
text only, and the Dashboard's responses are never mocked or intercepted.

- Browser profiles, temporary files and the browser's `HOME` live under
  `.e2e-work/browser/`. The
  browser gets the host environment without any `E2E_*` variable or `GH_TOKEN`.
  Session proofs and sessions stay in memory and are redacted from every reason.
- Children (`ctx.start`, `ctx.startGhNibfin`) and browsers a scenario starts are
  stopped when that scenario ends, also when it throws: each registers its stop
  with `ctx.defer`, and the runner runs those cleanups after every scenario,
  bounded in time.
- The scenarios create fixture Issues titled `[e2e #298] Dashboard fixture …`
  with `pause` or `pending` in the create call, so none of them is dispatched;
  only fixture E (created by `dashboard-updates`) starts one local Job.
- `dashboard-updates` requires earlier work in the sandboxes to have settled:
  no running Job container of either sandbox, no job nibfin-host runs or holds (except
  [held jobs of deleted Issues](#held-jobs-of-deleted-issues)), none waiting in the Worker's
  queue, no unpaused `scope` or `request` Issue other than the fixtures, and no
  open pull request in the execution sandbox. nibfin-host's own container always runs and does not count. A source that cannot be read is not quiet.
  Otherwise it fails with a precondition reason naming what is still active, and
  asserts nothing about the product.
- `dashboard-updates` creates fixture E only when every Runner slot is idle on
  `scripted`. The start and end of E's job are those of its container in Podman's
  events. If the job ends before the checks of a busy Runner are done, the scenario
  fails as a harness failure with both times and asserts nothing about the product.
- `dashboard-operations` starts its runner cycle from the idle `scripted` slots. It
  moves them to `claude` in `settings.json`, because `runner remove` takes one named
  provider and the Dashboard offers no `scripted`. It removes them through the
  Dashboard, checks the setup guide, adds the provisioned count again and reads each
  step back from `gh nibfin status --json`. Then the slots go back to `scripted`.
- `dashboard-views` starts its main Dashboard with every Cloudflare variable empty. The page must
  show the Worker in nibfin-host's `settings.json`, which is also the one in the owner's gist, with
  its connection, queue and job records, and neither the page nor the process may show a Cloudflare
  login (R5.89, R5.90). The Dashboard on a machine without nibfin-host is not exercised: a second one
  would disturb the shared host's Dashboard.

### What `live-page` judges about stations

- **The data (R9.57).** Every snapshot message must say how many concurrent jobs the station has and
  how many are busy (`runners.shared`; the others are idle), give the numbers of queued and running
  jobs, and give for each busy cell a job with its Repository, Issue number, Issue title and stage. A
  job of a commit has no Issue, so it is judged for Repository and stage only. The per-provider
  `runners.slots` repeat the shared count and are not judged or added up. A `busy` above `total`, or
  more jobs than busy cells, is no failure. Only the content of the data is tested, not that it comes
  from the Owner's installation. A failure says whether the job list was missing or null, empty, not a
  list (always a failure) or how many entries it had.
- **No shared count or job list.** The Worker is redeployed only when it is behind the latest image
  (R5.93), so an older build may send no `runners.shared`, or busy cells with a missing or null job
  list. Then, and only then, the Owner's Worker URL is derived from the workers.dev subdomain of the
  Live socket's host and the Owner's public account id, and the commit on that Worker's public `/live`
  (read without a credential) is compared with the nibfin-core commit of GHCR `:main`. A Worker shown
  to be behind is reported as `precondition not reached` instead of an R9.57 verdict on what it did not
  send; other failures of the run are still reported before it. A current Worker, or one that cannot be
  placed (no commit, an unknown or newer commit, a failed read, no URL derivable from the socket host),
  stays an R9.57 failure. Both reasons name the `/live` commit, the latest image and its commit, the
  placement and what was missing.
- **The grid (R9.57).** The page's "Capacity" region must show one cell for each concurrent job, as
  many of them busy as the data says. It has 10 seconds a try to agree with the latest data, and passes
  when any read agreed. A page without that region fails.
- **The busy cells (R9.11).** When the latest data has a job, the Capacity region has 10 seconds to
  show those facts in one busy cell. A job that leaves its cell or takes another stage meanwhile is no
  failure. The page gives its busy cells the jobs in list order, so only the first jobs, as many as
  there are busy cells, are judged on the page.
- **Names (R9.11).** No station or host name may be in the data or on the page. The Owner's names are
  not public, so what is checked is that no station, host or machine key of the data has a value and
  that no self-hosted runner name of the Nibfin job records appears. An unknown station name in other
  text would not be found. A name that is only part of an Issue title or a job's Repository is no leak.
- **No busy cell.** This is an exception to the rule that
  [an unexercised situation fails](#issue-fixture-kit-scenarioslibissue-kitts): e2e must not give the Owner's stations
  work (R8.29), so when no cell is busy while the scenario watches, it can pass, and its result says that
  the busy part was not seen. The result also says when jobs were seen but the page was not judged.
- A failure names the Repository, Issue number and title only of jobs of nibfin-core, gh-nibfin and
  nibfin-e2e.

## Coverage map

`coverage-map.json` lists every Proposal rule, in Proposal order, by its `R` id:

- a rule to verify: `{"id": "R5.13", "platforms": ["windows"], "scenarios": ["…"]}`
- a rule e2e does not test: `{"id": "R0.1", "notE2e": "文件定位"}`, with the
  map's own reason for not testing it.

The map, not the Proposal, decides which rules e2e tests and why the others are
not tested (Proposal R8.15, R8.16): e2e tests only what users operate directly,
and Nibfin's automatic workflow is verified by Nibfin's own development
(`由 Nibfin 自我開發驗證（R8.15）`). Nothing compares a `notE2e` reason with
Proposal text. When the Proposal changes, add an entry for each new rule
(scenarios, or a `notE2e` reason) and keep ids as they are (they are never
reused). A selected rule with no entry is a coverage gap that gets a `request`
(Proposal R8.20).

## Adding a scenario

1. Write it under `scenarios/` as a `Scenario` (`src/types.ts`): an id, the rule
   ids it verifies, the platforms it runs on, the provisioning steps it
   `requires` (usually `nibfin`), and `run`. Use only public interfaces; never
   import Core or gh-nibfin source. Its context gives:
   - `ghNibfin(args, {input, env})`: runs `gh nibfin` in the execution clone;
     `startGhNibfin(args, {path, env})` and `start(argv)` run long-lived children
     (for example the Dashboard) with `waitFor` and `stop`; `path` replaces the child's `PATH`;
   - `gh(args, {env})` (with the owner token) and
     `exec(argv, {input, cwd, env})` (no token) for other host commands. Everywhere `env` adds variables after the
     credential filter and refuses `GH_TOKEN` and `E2E_*`;
   - `github`, `sandbox` names, `workDir()` and `workPath(...)` (under
     `.e2e-work/`; the gh-nibfin clone is `workPath('gh-nibfin')`),
     `browserEnv()` for a browser, and `claudeSettings()` (the login volume's
     settings.json, compared in memory only);
   - `facts('nibfin')`: the command results, the directory `runner add` ran in, nibfin-host, the registered sandboxes, image digest and
     `hostBefore`, the host state read just before `runner add` (Linux: user
     unit files, linger and `/etc/systemd/system`; without a running user
     manager the units are the globally enabled ones plus the user's own
     `.wants`/`.requires` entries; Windows: `.wslconfig` and the scheduled
     tasks), so a scenario can see what the setup changed;
   - the host operations below (Linux only);
   - `upcoming()`, which lists the scenarios the run still starts after this
     one;
   - `peer()`, the collaborator of the
     [kept collaborator scenarios](#collaborator-scenarios-kept-for-a-manual-run); it throws in the
     gate, which runs no `collaborator` step;
   - `defer(fn)`, which registers a cleanup for the end of the scenario (each
     scenario has its own, also when it runs concurrently).

   `scenarios/lib/` holds the shared helpers. The management scenarios use
   `Check` (collects every mismatch by rule, hides tokens and the Dashboard
   proof), `waitFor` (bounded polling within the run; with `rateLimits:
   ctx.rateLimits` the time its own reads spent in the sandbox client's
   rate-limit waits is added to its deadline up to `extendUntil`, and a window
   those waits used up fails as `run state:` naming each wait's method, path,
   seconds and resume time instead of a timeout; dashboard-resolution's
   pending and record waits opt in), `statusValidator` (gh-nibfin's
   `schema/status.schema.json`, draft 2020-12, strict),
   `mainDigest`/`requireCurrentImage` (anonymous GHCR `:main`), the hold
   fixture (`startHold` in `hold.ts`: a fixture Issue whose scripted Shape
   delays and which is paused once the job's host log shows the Shape Author
   under way, so it keeps one Runner slot busy; when the job ends first or the
   log does not show it within 5 minutes, it closes the Issue and fails naming
   what it read; it is refused unless every slot is on `scripted`, `finishHold` takes the job's
   result from the container's `died` event and `removeHold` closes the Issue)
   and `--help` and read-back parsing (`parseRemaining` in `gh.ts` gives the slots left per provider).
   `outcomeOf` (`check.ts`) adds the checks whose condition could not be created or read to the
   outcome as `precondition not reached`, so they never count as a pass.

2. Import it in `scenarios/index.ts` and add it to the list `createScenarios`
   returns and its id to `OTHER_IDS` (a scenario that needs the host's processes takes the
   `HostServices`),
   or list it directly in `src/registry.ts`, as the installation and management,
   Dashboard and site scenarios are. Registry order is run
   order. Set `concurrent: true` to let a scenario overlap its neighbours: each
   run of consecutive concurrent scenarios starts together and is awaited
   together, and every other scenario runs alone.
3. List its id under each of its rules in `coverage-map.json`.

Scenarios that run fixture Issues use the shared library in `scenarios/lib/`:

- `prepareFixture(kit, repo, {files, variables, ruleset, provider})` (`fixture.ts`) is the
  first call of every fixture. It closes open Issues, stops the agent stages still running with
  `podman stop` (nibfin-host then reports and acknowledges the job), waits on `podman events`
  for every Job container to end, and requires every Runner slot the `nibfin` step added idle on a
  connected nibfin-host with no running or held job
  (except [held jobs of deleted Issues](#held-jobs-of-deleted-issues)),
  and on `provider` (`scripted` unless given; `requireProvider`, `runner-env.ts`);
  then it sets or removes the one library variable, `NIBFIN_MODEL`, and deletes every `e2e-`
  ruleset. Nibfin does not read that variable: only model-choice sets it, to show that a Repository
  variable chooses no model (R6.28), and removes it at its end. Then it makes `main`'s tree
  the recorded baseline plus exactly `files` (fast-forward only); only then does
  it create the fixture ruleset. A scenario's result so never depends on what ran
  before it. The private peer has no rulesets (Proposal R3.55).
- Runner slots are read from `gh nibfin status --json` (`host-status.ts`): `readHostStatus` checks
  the fields it returns, and `hostText` puts nibfin-host's state into every failure. nibfin-host
  only counts its slots; `slotsOf(n)` (`claude-1` … `claude-<n>`) are ordinals for messages.
  `setRunnerProvider(host, provider)` (`runner-env.ts`) waits for the slots to be idle
  ([held jobs of deleted Issues](#held-jobs-of-deleted-issues) do not count), moves them all to the
  provider, reads the settings back and restarts nibfin-host; a Kit is a host, and a scenario's
  `RunContext` becomes one through `runnerHostOf` (`runners.ts`).
- `changeHostSettings(host, change)` (`runner-env.ts`) does the same for any change of nibfin-host's
  settings, such as `withModel`, `withLimits` and `withImage`. Call it inside `withRestoredSettings(host, body)`,
  which puts `providers` and `limits` back after the body however it ends. It writes them and
  issues the restart before it waits for anything, so a scenario that was cut off restores them too.
  A change of the image also needs the quadlet, so `host-image.ts` makes it inside `withRestoredHost`,
  which puts back the whole settings file, the quadlet and the running image.
- `slotsToClaude(host, keepScripted)` (`runner-env.ts`) moves the slots in the settings file to
  `claude`, all but `keepScripted` of them, without a restart.
- The helpers that read GitHub runner registrations or per-slot services serve only scenarios not yet
  rewritten for nibfin-host.
- `readWorkerLive` (`worker-live.ts`) reads the Worker's public `GET /live` once and returns how many
  hosts are online and registered. It sends no credential, refuses any URL but the account's own
  Worker and follows no redirect. After `runner remove` has revoked the host key, status can no
  longer read the Worker's hosts; the registered count is then the independent read.
  `readLiveBuild` makes the same call and returns the commit the Worker was built from.
- `readHostPorts` (`listeners.ts`) reads what nibfin-host's container publishes
  (`HostConfig.NetworkMode` and `HostConfig.PortBindings` only) and which TCP sockets listen inside it
  (`/proc/net/tcp` and `/proc/net/tcp6`). With the host's network the sockets cannot be told apart,
  so it returns none to judge.
- `readHostUnit` and `readHostContainer` (`host-unit.ts`) read the user service and the container of
  the test owner's nibfin-host, on Windows those inside the podman machine VM. They select named
  fields only, never the container environment, and a failed command throws. Each start of the
  service makes a new container, so the same container id before and after a wait shows that
  nibfin-host was not restarted in between.
- `withScript(body, script)` (`script.ts`) appends the fixture's ` ```nibfin-script ` block, the
  known results the scripted provider gives each agent role.
- `watchJobContainers` (`containers.ts`) follows the Job containers of a repository
  on `podman events`, each with its Issue, job id, stage, provider and exit code from the event.
  Given an Issue it counts only that Issue's agent stages, not `route` and `finish`. It keeps
  only an allowlisted projection of `podman container inspect`: the container environment
  holds the Nibfin token. `containerHistory` reads the past containers of a repository once,
  with the image each was created from, also those of `route` and `finish`.
- `readIssueJobs` (`issue-jobs.ts`) lists the jobs of the fixture Issues with stage, state, start,
  end and result. It reads the Worker of the repository's owner, or of the account given as its last
  argument, such as the collaborator with the collaborator's kit. It joins the Worker's job records (kept 24 hours) and nibfin-host's running and
  held jobs, both from `gh nibfin status --json`, with `containerHistory`, which gives a finished
  job its id and exit code. Records that cannot be read throw with the
  reason, and so does nibfin-host's job list when status reports an error for it or its service is
  not active; they are never taken for none. Status prints no list when the Worker was read and has none, which counts as empty.
- `readHostLog` (`issue-jobs.ts`) reads a job's log by its id with `nibfin host log` in the
  nibfin-host container of the account of the Runner host it is given, the test owner's unless that is
  the collaborator's (kept 7 days).
- `jobLog` (`joblog.ts`) waits until nibfin-host has finished a job, then returns its log and its
  record, which it takes from a new status read, and saves the log, with secrets removed, to
  `.e2e-work/logs/`; `initEvents` reads the Claude CLI's `system`/`init` events from it.
- `e2e/probe.sh` (`probe.ts`) is committed by fixtures whose Skill text asks the
  agent to paste its output; it prints names, versions and booleans only.
- Every local wait is event-driven; the deadlines are in `waits.ts`. The only
  re-reads are for state no local event reports: what a Job's stage shows on GitHub, and
  nibfin-host's jobs, slots and Worker link and the Worker's job records in
  `gh nibfin status --json`.

`npm run verify` fails when the map and the registry disagree.

### Host operations

The context also gives:

- `secretValues()`: the secrets, for in-memory absence checks only (never print
  them);
- `ownerLogin()` and `ownerId()`: the owner token's account.

`github.download(path)` downloads a job log; the redirect to the log storage is
followed without the token.

### Issue-fixture kit (`scenarios/lib/issue-kit.ts`)

`dashboard-resolution` files its fixture Issues and waits for Nibfin's stages
on them through this kit:

- Fixture titles start with `[e2e <scenario>]` and end with the run's tag, so
  fixtures of one run never collide.
- One shared observer (`observer.ts`) reads the sandboxes' Issues and pull requests
  and, through `readIssueJobs`, their jobs at most once per interval. Every wait has a deadline and fails naming the last observed
  labels, jobs and comment; a wait on an Issue also ends once the Issue is
  closed, has a `pending` the repair stage does not clear, or has a `pause` the
  harness did not add.
- A scenario pauses its open fixtures in `finally`, so a failure does not keep
  spending Runner time.
- A rule whose triggering situation did not happen is reported `failed` as
  "not exercised", never `passed`. The one exception is the busy cell of
  [`live-page`](#what-live-page-judges-about-stations).

### The `status-views` scenario

`status-views` reads `gh nibfin status` and `gh nibfin status -R <execution sandbox>`, each as JSON
and as text, and compares them with what else shows the same facts:

| Rule | Compared with |
| --- | --- |
| R5.42 | Both sandboxes on GitHub and nibfin-host's `settings.json` before and after the calls. A change while a sandbox job overlapped is measured again, up to three times. [Held jobs of deleted Issues](#held-jobs-of-deleted-issues) are no overlap |
| R5.43 | `settings.json`, `systemctl --user is-active` and `nibfin host status` on the host |
| R5.44 | The fixture's blockers, the Worker's record of its `route` job and that container's exit code in Podman's event log |
| R5.46 | The Worker's registrations in the same output, and `GET /repos/{owner}/{repo}` with the same login |
| R5.49 | The fixture Issues, and the newest of the Worker's records of the Repository |
| R5.50 | The sandboxes, registered without a Nibfin workflow file, and a public Repository that is not registered, chosen at run time: one of their owner, or, when the owner has none, `octocat/git-consortium` of another owner |
| R5.89 | The Worker URL in the owner's gist, read from GitHub: with nibfin-host it is `host.nibfinHost.worker`, without one `nibfin.workers` lists it |
| R5.90 | With nibfin-host, the Worker URL in `settings.json`, whose job records must be read. Without one, only data that needs no host key, and the guide to `runner add`. No output shows a Cloudflare login |

The person view lists what GitHub's issue search returns, and the search index lags behind new
Issues. So before it measures, the scenario reads `is:issue is:open label:scope assignee:<login>`
with the owner token every 15 s, for up to 5 minutes, until the result has the assigned `scope`
fixture and not the assigned one without `scope`. Otherwise it ends as `precondition not reached`,
without rule verdicts, naming the query, the login, the execution sandbox's Issue numbers returned
last, any error of the last read and the time waited.

A later read can still miss the fixture. So when the person text, or the person JSON without
nibfin-host, does not list it, the scenario waits for that search again and reads the view again, up
to three reads in all. These reads come after the R5.42 measurement. A view that still leaves the
fixture out ends as `precondition not reached`, without an R5.44 or R5.90 verdict for that absence,
naming the command, the number of reads, the search's last result and the execution sandbox's Issue
numbers the view listed. In the person text the fixture counts only under the execution sandbox's own
line, so an Issue of the same number in another repository is not taken for it. The `-R` view does not
depend on search: a fixture it leaves out fails the rule. A listed fixture without a job line fails
R5.44, and the reason quotes the lines under it.

Every `status` of the scenario runs with each Cloudflare variable empty. The search for a Cloudflare
login leaves out Issue titles, because a title may mention one and may be private.

For the part without nibfin-host, two more `status` calls, JSON and text, and any re-reads of the JSON
run with their own `XDG_DATA_HOME` under
`.e2e-work/no-host/` (`status-no-host.ts`). nibfin-host's files lie below that variable, so `status`
finds none, while the Owner's nibfin-host, its settings and the `gh` login stay as they are. `gh` also
keeps its extensions there, so the built gh-nibfin is linked into it. Rootless Podman keeps its storage
there too, so a `podman` script in front on `PATH` puts the host's own value back before it runs the
real one. When `status` still reports a host, or cannot tell, this part fails as `not exercised`.

Three things it cannot show: it never unregisters a sandbox, as `gh nibfin` has no command for that;
the Worker's queue count is required but cannot be checked, as nothing else shows it; and private
repositories other than the sandboxes are not requested from GitHub, so a missing one or a wrong
permission is not judged. A part that could not be exercised fails as `not exercised`.

The unregistered Repository of R5.50 is first chosen among the public ones GitHub lists for the
sandboxes' owner. When every one of them is a sandbox or registered, the scenario reads
`GET /repos/octocat/git-consortium` (`READ_ONLY_REPO` in `scenarios/lib/github.ts`, also used by the
Dashboard scenarios) and judges it the same way. It fails R5.50 as `not exercised`, with the cause,
when that read fails, when GitHub does not report the Repository as public, or when a registration
list has it. A list of the owner's Repositories that cannot be read, or registrations that are not
known, fail as `not exercised` without this fallback.

Its reasons, and the log lines of the helpers it calls, name only the sandboxes, the repositories
GitHub lists as public for their owner and, once GitHub has reported it as public and it is not
registered, that fallback Repository. `hideRepos` (`status-view-checks.ts`) replaces any other name
with `<owner>/another-repository` and keeps the code, HTTP status, message, stage and job id.

### The `status-jobs` scenario

`status-jobs` (`scenarios/management/status-jobs.ts`, Linux) checks that `gh nibfin status` lists each
queued and running job with its Repository, Issue, stage, host and waiting reason, also a job left on
an offline host (Proposal R5.43). `status-views` measures while every slot is idle, so it sees no
single job. This scenario puts nibfin-host on one `scripted` slot, keeps it busy with a
hold (`scenarios/lib/hold.ts`) of 600 s on the execution sandbox, and reads
`gh nibfin status --json` and `gh nibfin status` in three situations:

| Situation | How it is made | Expected of the job | Compared with |
| --- | --- | --- | --- |
| A job runs on this host | The hold's job | Repository, Issue, stage, this host | The fixture Issue, the stage label of the container in Podman, the host name in `settings.json` |
| A job waits for a free slot | A second fixture Issue in the peer sandbox, once its `route` container ended with exit code 0 (`route` takes no slot, R5.70) | Repository, Issue, stage `shape`, a waiting reason, no host | The fixture Issue |
| A job is left on an offline host | `systemctl --user stop` of nibfin-host while the hold runs | Repository, Issue, stage, this host, a waiting reason; the host shown offline | The fixture Issue, the container's stage label, `settings.json` |

The Worker is the one in `settings.json` (R5.90). `status` is re-read for up to 2 minutes for the
queued job, and up to 3 minutes for the offline one, until the expected job has a reason (and, offline,
the host is shown offline); the last read is judged. Each judged JSON output must match the schema of
the gh-nibfin under test; a mismatch is reported under R5.43 and names R5.47.

**One job.** A job is identified by Repository, Issue and stage, because one Issue can have two listed
jobs: `pause`, added while the hold's `shape` job runs, wakes the Issue, and that `route` job is
queued behind it. Another job of the Issue never satisfies or fails a check, and jobs of other
Repositories and of commits are ignored. Only the presence of a waiting reason is judged, as the
Proposal fixes no wording; neither is a text layout (`status-job-checks.ts`):

- **JSON.** The Worker's list is `nibfin.workers[].jobs` of its entry; of its items, those with
  `repo` and `stage` are read. The subject is `issue` (or `sha`), the host `host`, and the reason a
  non-empty value of a field whose name contains `wait` or `reason`, as the Proposal names no such
  field. A failure tells an entry without a `jobs` field (the list was not read, as from an earlier
  Worker) from an empty list and from a list without the expected job, and quotes `jobsError`.
- **No job list.** When the judged read has no `jobs` field, the scenario reads the commit the
  Worker's `/live` names (no credential) and finds the nibfin-core main commit tagged with the latest
  image's digest, once a run (Proposal R5.93). The reasons name both commits, how the Worker's stands
  and its queued and running counts. A Worker behind that commit leaves the situation as precondition
  not reached; a current one, or one that cannot be placed, leaves it an R5.43 failure, whose text
  reason names the same facts when the text shows no line of the job.
- **Text.** After the fixture titles are removed, an Issue block is a line that is about the Issue
  with the more deeply indented lines below it. A line is about the first number it writes as an
  Issue's (`#12`, `issue 12`, or after a Repository), or else its first number, so an Issue that its
  reason names later is not its own; a line under another Issue's line starts no block. The block's
  Repository is the one written with that number or ahead of it, else the nearest heading's, else one
  named later on the line or below it; one written with another number never counts. A job line is a line with a stage name on it, outside
  Repository and host names and label lists (`[scope, pause]`, `labels: …`); its stage is the first
  one. A line that starts as a waiting reason (`waiting: …`, `waits …`) is no job line, and neither
  is any line indented below a job line: it belongs to that job whatever it says, and starts no Issue
  block. When the block has one job line, of the expected stage, the whole block is the job's part;
  otherwise it is the line of that stage with the lines below it, up to a later stage name on it. The
  stage and the reason must stand in the part; the host in the part or the less indented lines above
  it. A reason is a word left after the known facts, times (also in words, as `an hour`, with the `for`, `about` or `less than` before them), the provider,
  label lists, state words, the words that label a fact, articles and words such as `this`, `and` or
  `already` are removed, or text after a word starting with `wait`. Words that only join the facts are
  removed too: a preposition such as `of`, `in`, `on` or `for` before a fact or its label (not the
  `for` or `on` after a word starting with `wait`), and `is`, `was` or `has been` said of the job, as
  in `the shape job of owner/name#12 has been queued`; elsewhere, as in `its host is offline`, they
  stay.

**Not created.** With another host online on the Worker, or without a running hold, nothing is judged
(`precondition not reached`). The first two situations need the hold to run before and after their
reads, and the queued one a second Issue without a `shape` container. The offline one still runs when
the queued one was not reached; a finished record of the hold's job on the Worker means it ended
before the host went offline (`not exercised`). A failed `status` command, or a Worker it could not
read, fails with its error, and none of these ever counts as a pass.

**Clean-up.** Both fixture Issues are closed first, so no later stage starts; a failed close is
reported as `run state`. Then nibfin-host's slots are put back, it is restarted, and the scenario waits
for the connection and idle slots; the hold ends by itself within 600 s. A deferred
`systemctl --user start` leaves the service running also when that restore fails before its restart.

Reasons and log lines name only the sandboxes. Taking work back after the offline limit is not tested
(R4.23, R8.15).

### The `config-rejections` scenario

`config-rejections` (Linux) checks what happens to a `.nibfin.json` the user writes. Each case writes
its files to the execution sandbox's default branch, opens a fixture Issue and judges what the Job
that read them leaves on it. It goes on as soon as the Issue shows a rejection that can be paired
with a Job, whether or not an agent-stage Job starts, and otherwise after the first agent Job.

Every case but one must be rejected: the Issue gets `pending`, Nibfin's pending comment names the
rejected item, and no agent runs.

| Rule | Rejected |
| --- | --- |
| R7.1 | top-level `provider`, `token`, `workflow` and `scripts` keys |
| R7.2 | a JSON syntax error |
| R7.4 | the removed `allowedDomains` |
| R7.5 | a wrong role name under `skills` |
| R7.7 | a skill path outside the workspace, a symlink escape, a missing file |
| R7.10 | the removed `writerBackend` |
| R7.13 | an unknown provider or item under `models` |

At most as many cases run at once as there are Owner Runners, and the next case is written only after
the previous attempt's rejection was attributed, its wait for one ended or the attempt ended. A case
is judged on the Job whose checked-out commit that case wrote, whichever case's Issue started it. A
Job whose container has no git workspace (a light stage) is paired with main's only case commit not
yet paired, which holds because the next case is written only after the previous attempt paired. A
Job that cannot be paired this way is retried, up to three attempts, and then reported as
`run state`, not as a failure of a rule.

**The accepted case** is the one exception R7.1 names, `verify` (R7.15). It declares:

```json
{ "waitForCi": true, "verify": { "test": { "workflow": "ci.yml" }, "e2e": { "run": "npm test" } } }
```

With `waitForCi: true`, `verify` has no effect (R7.16), so no verification line runs in the sandbox.
It passes, under R7.1 and R7.15, when the Issue has no `pending`, no pending comment names `verify`,
`workflow` or `run`, and an agent ran (`shaped` or a Shape comment). The Issue opened for it gets
`pause` as soon as its agent Job starts, so the Shape finishes (R4.12) and no later stage follows. The
verification line itself is not tested (R3.61–R3.68, R8.15).

### The `offline-requeue-setting` scenario

`offline-requeue-setting` checks what a user sees of `offlineRequeueMinutes` in `.nibfin.json`
(R7.14): `gh nibfin status` shows a diagnostic when the value is invalid. It writes three values to
the execution sandbox's default branch, one after the other, each as the file's only setting:

| Phase | Value | Expected in `status` |
| --- | --- | --- |
| 1 | `0`, an integer that is not positive | the diagnostic appears |
| 2 | `90`, valid and not the default | no diagnostic about the setting |
| 3 | `"30"`, a string | the diagnostic appears |

The valid value is in the middle. First, "no diagnostic" would also pass while the product had not
read the file; after phase 1 it passes only once that diagnostic has gone, and phase 3 starts from a
state known to be clean. The first phase that does not reach its state ends the run, and the reason
names the phases that did not run.

For each value the scenario opens an Issue with `scope` and `pause`. No agent runs, and the
Issue's `route` job is the job of the Repository. Any finished job will do: how a Job ends with such
a value is not judged. It then re-reads `gh nibfin status --json` and `gh nibfin status`, the person
view, for up to 10 minutes. A read counts only when both exit 0 and the Worker was read. An invalid
value needs the diagnostic in both outputs; the valid one needs two such reads in a row without it
in either. The JSON must match gh-nibfin's `status.schema.json`.

The Proposal fixes no wording or field, so the diagnostic is any text that names
`offlineRequeueMinutes` and is the execution sandbox's. A plain search would not do, because
`status` also lists other repositories and Issue titles:

- In the JSON, a string value that names the setting is the diagnostic when the first level outward
  from it that names a repository names the sandbox: the string itself, the `repo` field or another
  string field of the object around it, or the key it stands under. `title` values never count, and
  neither does a key that only names the setting, as a field showing the configured value does.
- In the text, a line that names the setting counts when it names the sandbox, or, when it names no
  repository, when the nearest less indented line above that names one names the sandbox.

Repository names are matched whole, so the peer sandbox is not taken for the execution sandbox. The
fixture Issues' titles do not name the setting. Reasons quote only what is the sandbox's and strings
below `nibfin` or `host`, and name no repository but the two sandboxes.

Only the diagnostic is tested. Whether and when work is taken back from an offline host after the
limit is automatic workflow, which Nibfin's own development verifies (R8.15). The scenario closes
its Issues, puts `main` back to the baseline and waits for idle slots, also after a failure.

### The `setup` scenario

`setup` (`scenarios/management/setup.ts`, Linux) reruns `gh nibfin setup --yes` for the test owner,
whose App and Worker an attended first run created. The whole gate depends on this App, whose repair
can need a person, so the scenario runs `setup` only when there is nothing to repair. It checks that
everything is in place, that the rerun changed and created nothing (Proposal R5.80, R5.82–R5.85),
that it did its Cloudflare steps with the API token and no device login (R5.92), that the test owner's
secret gist names this Worker and this App and is still the same one (R5.89), and that the Worker's
owner endpoint reports a usable App key, the App's slug, the App as installed on the test owner's
account, approved permissions and events equal to those the App declares, and a matching webhook (R5.88).

- **What it reads.** `setup`'s own read-back; the `workers.dev` subdomain and the Worker's owner and
  App variables, secret names and latest deployment through the Cloudflare API
  (`scenarios/lib/cloudflare.ts`, `GET` only, never a secret value); the App with the run's own token
  (`E2E_APP_READ_TOKEN`), which can read it only while it is public; and the test owner's gist with the
  Worker record, with the owner token (`readWorkerGist` in `scenarios/lib/worker-gist.ts`). Cloudflare, the App and the gist
  are read before and after the command and compared.
- **The guard.** `setup` runs only when `E2E_APP_READ_TOKEN` holds an installation token, and the
  Worker, its variables, both secrets and the App are there and belong to the test owner, and the test owner's Worker record gist can be read. On a broken
  account an unattended rerun could deploy to the test owner's Worker and wait for a click, and without the gist
  "the same gist" could not be judged, so the scenario fails instead, naming the item and what was read.
  Run `gh nibfin setup` by hand then.
- **The Cloudflare login.** The command gets the value of `E2E_CLOUDFLARE_API_TOKEN` as
  `CLOUDFLARE_API_TOKEN`, and every other Cloudflare variable empty
  (`ghNibfinWithoutCloudflare` in `scenarios/lib/worker-gist.ts`). gh-nibfin runs wrangler only in
  a fresh setup container, so no stored login exists. Any Cloudflare sign-in line in the output fails
  R5.92 with that line quoted, and the subdomain and Worker items must be confirmed.
  `E2E_CLOUDFLARE_ACCOUNT_ID` is only for the harness's own reads, so the token must give access to exactly
  one account; with several, `setup` stops with `cloudflare_account_ambiguous` before it writes anything.
- **The gist.** After the command, also a failed one, there must be exactly one Nibfin Worker record gist.
  It must be secret, belong to the test owner and have the same id as before. In the test owner's record,
  `workerUrl` must be the URL built from the owner id and the subdomain Cloudflare reports, and
  `app.slug` and `app.clientId` what GitHub reports for the App (`GET /apps/{slug}`). A record without
  `app.slug` fails as `not reachable`. The gist must have no field or file outside the documented record,
  no key block, no field named like a secret and no file GitHub returns truncated. The record file of
  another owner is allowed, because `setup --org` uses the same gist. A failure names a gist only by the
  start of its id and its times, because the whole id is the link to a secret gist.
- **The owner endpoint.** After the command, also a failed one, the scenario calls the Worker's
  `GET /app/status` once with the test owner's `gh` login (`scenarios/lib/app-status.ts`). The Worker's
  URL is built from the owner id and the subdomain Cloudflare reports, and redirects are not followed.
  `key` must be `usable`, `app.slug` the slug GitHub reports for the App, `installed` `true` (the App is
  installed on the test owner's account; the endpoint also reports a suspended installation this way),
  `hook.url` this Worker's `/webhook`
  URL, and `hook.secret` either `match` or `hidden` (GitHub does not show the secret; the result then
  says that the match is not proven). The approved `permissions` (name and level) and `events` must equal
  those the App declares, read with `GET /apps/{slug}`. An item that is missing or approved at a lower level
  fails as waiting for the Owner's approval (R5.40), with every such item and the page
  `https://github.com/settings/installations`. It reads the same when the endpoint reports too little,
  because only the App's own key can read the installation on GitHub. An approved item or level the App
  does not declare is a separate failure. A field of another form, on either side, is named and not
  compared. The answer must have no key block and no field named like a
  secret. A field the answer lacks fails as `not reachable`. The call only reads; the endpoint that
  writes the webhook settings is never called.
- **What it does not prove.** The repair of a wrong webhook URL or secret (R5.85, R5.88), because a
  mismatch would break the App the whole gate depends on; that the webhook secret matches, when GitHub hides it;
  that the reported installation matches GitHub, which shows it only to the App's own key, and that key
  stays in the Worker; the installation's pending-approval state, which would need a version that asks for
  a new permission and a manual click on GitHub (R5.40, R5.81); the endpoint's "not installed" answer and
  the install page `setup` then reopens (R5.85), which would need the App uninstalled and a manual click to install it again (R5.81);
  that the endpoint's answer has no secret value under an innocent name, because the harness does not
  know the values; the device login and the creation of the subdomain, which happen only in
  the first, attended run (R5.83); a rerun with neither a token nor a login, which needs a person; that a
  rerun with something to update writes it into the same gist (R5.89), because nothing is out of date;
  the gist of an organization, which the gate does not have (R5.86); and that the App private key and webhook secret are stored *only* in the Worker (R5.84).
- **What it hides.** Secret values, Cloudflare account ids and email addresses, in every reason.

### The `upgrade` and `image-switch` scenarios

Both need a nibfin-host that is behind, and every product command installs the latest image. So the
harness makes that state itself (`scenarios/lib/host-image.ts`, Linux): it finds the nearest earlier
nibfin-core `main` image whose attestation verifies, pulls it, names it in the test owner's
`settings.json` and in the quadlet `${XDG_CONFIG_HOME:-~/.config}/containers/systemd/nibfin-host-<id>-e2e.container`
(with one comment line more, so the whole file has to be aligned), reloads systemd, restarts nibfin-host and
reads the image of the running container back. The image `gh nibfin status` names comes from the
settings file and does not show what runs. A step that fails is `precondition not reached`.

`upgrade` then starts a 5-minute hold (10 minutes in `image-switch`, kept short by the linux leg's budget) and `gh nibfin upgrade --yes` beside it. `upgrade` writes the
settings and the unit first and restarts nibfin-host once it is idle, so the scenario waits until the settings name the
latest image while the hold still runs; when that was not seen, the rule is "not exercised" and fails. The reason names the hold's start and end, how long `upgrade` had run, whether and how it ended with its output tail, and what settings.json, the unit and the container named.

- `upgrade` checks that the hold ended well and nibfin-host restarted only after it, that it runs
  the latest image with its settings and unit as before, that the Worker's `GET /live` reports the
  latest image's commit and its variables and secret names are kept, that the login settings are kept, and
  that neither sandbox changed. A second `upgrade --yes` must change nothing.
- **The redeploy decision (R5.93).** `upgrade` must redeploy the Worker exactly when the commit on its `GET /live` is
  behind the latest image. The scenario reads that commit, without a credential, and Cloudflare's latest deployment before and after each
  run; every deploy makes a new one. The starting commit is placed on the nibfin-core `main` commits that were
  read to find the earlier image:
  - current: the first run must keep the deployment and the commit. The redeploy of a Worker that is behind is then not exercised.
  - behind: the first run must make a new deployment.
  - not matched (no commit, a short SHA, a commit that is not among those read, or one newer than the latest image's): the
    decision is named as not reachable in this run, and only a Worker that became current without a new deployment fails.

  After the first run the Worker must name a commit, and the second run must keep the commit and the deployment. A deploy made outside the
  run looks the same as one by `upgrade`. Not exercised: the note that asks an organization's admin
  to run `upgrade`, because the gate has no organization (R5.86).
- **The Cloudflare sign-in (R5.92).** The first `upgrade` gets the value of `E2E_CLOUDFLARE_API_TOKEN`, as
  `CLOUDFLARE_API_TOKEN`, as its only Cloudflare variable, and any device-login line in its output
  fails with that line quoted. When the Worker was not current, the read-back must
  confirm the sign-in and the Worker's redeploy. When it was
  current, a sign-in without any redeploy fails; the redeploy of an organization's Worker in the same gist is accepted.
  The second `upgrade` runs only once everything is current, gets every Cloudflare variable empty and must show no sign-in at
  all. A device login it starts by mistake ends by itself after about 5 minutes.
- **The Worker of the gist (R5.89).** The test owner's Worker in the `workers:` line of the second `upgrade` must
  be the one the owner's gist names, and the command must not print that it cannot read the gists or skips the owner's record.
  When nibfin-host's settings and the gist name the same Worker, the output cannot prove which of them supplied the URL.
- `image-switch` checks that the running hold keeps its container and image, and that a
  second hold runs the latest image, with nothing built on or added to the host.
- **The Worker is never put on an older version.** No `gh nibfin` command does that (R5.39), and every later
  scenario and run uses the same Worker. When it is already current, the redeploy with the token is
  not reached: `upgrade` can still pass, and says that this half (R5.92, R5.93) was not
  exercised in this run. A redeploy with neither a token nor a login is never exercised, because it needs a person.
- **Missing App permissions.** GitHub has no API for them, so `upgrade` ends with `not_applied` and
  prints a link. That is accepted only when nothing else is unconfirmed and the link is there.
- **Teardown.** Whatever happened, both scenarios end the command and the holds and put the two files and the running
  image back. Before that they wait up to 15 minutes for running jobs, but not for the link to the Worker or the
  slot count, which the restore itself repairs. A failed step is reported as `run state`; after a restore that
  worked, the scenario's own reason stays as it is. A scenario that was cut off writes the files and
  restarts nibfin-host without waiting for anything first.

`image-digest` runs `setup --yes` (behind the guard of the `setup` scenario) and `upgrade --yes` once more and
judges the digest each names in its output, and the one `runner add` took, against GHCR `:main` read right before and after
the command (Proposal R8.7).

The gate's `gh nibfin` is built from source at the target commit without a pinned digest, so by R8.7 it takes the
newest signed GHCR main digest; that is the part `image-digest` verifies. The part of R8.7 for a `gh nibfin`
installed from a Release (only that Release's pinned digest, and a Worker deployed only from that image) is not
tested by e2e: the pre-release full run must pass before that Release exists (R8.16, R8.33), so it cannot observe it.
The coverage map has no field for partial coverage, so this is recorded here.

#### Owner maintenance change: Secrets of the gate's run

`.github/workflows/e2e.yml` is a protected path, so the Owner applies this in a maintenance PR. In
the `Run the harness` step, `env` becomes the following, with `COMMIT` as it is:

```yaml
E2E_OWNER_TOKEN: ${{ secrets.E2E_OWNER_TOKEN }}
E2E_CLAUDE_TOKEN: ${{ secrets.E2E_CLAUDE_TOKEN }}
E2E_CLOUDFLARE_API_TOKEN: ${{ secrets.E2E_CLOUDFLARE_API_TOKEN }}
E2E_CLOUDFLARE_ACCOUNT_ID: ${{ secrets.E2E_CLOUDFLARE_ACCOUNT_ID }}
E2E_APP_READ_TOKEN: ${{ github.token }}
E2E_APP_USER_TOKEN: ${{ secrets.E2E_APP_USER_TOKEN }}
COMMIT: ${{ needs.select.outputs.commit }}
```

The Owner's steps for the Secrets:

1. Add the scope `workflow` to `june-shoal`'s classic token, which has `repo` and `gist`. Store it as
   `E2E_OWNER_TOKEN`. Until now it is stored as `E2E_PEER_GITHUB_TOKEN`.
2. Store the value of `CLOUDFLARE_API_TOKEN_PEER` as `E2E_CLOUDFLARE_API_TOKEN`, and `june-shoal`'s
   Cloudflare account id as `E2E_CLOUDFLARE_ACCOUNT_ID`.
3. After the workflow change, delete `E2E_SANDBOX_TOKEN`, `E2E_PEER_GITHUB_TOKEN` and
   `CLOUDFLARE_API_TOKEN_PEER`, and `E2E_COLLABORATOR_TOKEN` if it exists.
4. No workflow uses `CLOUDFLARE_API_TOKEN` or `CLOUDFLARE_ACCOUNT_ID` any more.
5. Install the staging App on `june-shoal`, authorize it once as that account with user-token
   expiry turned off, and store the token as `E2E_APP_USER_TOKEN` (nibfin-core#974 step 2). Until
   then the `gh-nibfin` step fails naming the variable.

Until this is done, the gate stops with the name of the missing variable, `E2E_OWNER_TOKEN`, and
resets nothing.

### Run order

The installation and management scenarios (`scenarios/management/`) run
first, on the fresh host and the newly registered sandboxes; `upgrade` runs early so GHCR's main
image has little time to move after `runner add`. `setup` comes before `upgrade`, which may redeploy the Worker; the two never overlap.
`image-switch` runs right after `upgrade`, and `image-digest` after all three, because its own `upgrade --yes` would
otherwise take the Worker's update away from `upgrade`. `status-jobs` runs alone, like every scenario that is not concurrent: it puts nibfin-host on one slot and
stops it for a while, and ends only with a connected host and idle slots. `runner-always-on` follows `host-requirements`, `runner-location` and `runner-no-periodic` and adds a 5-minute idle
wait with no command running (Proposal R5.11). Their fixture Issues are left paused or without `scope`. Then come the Issue #299, site and
Dashboard scenarios. `runner-add-login` runs alone after them: it starts a Codex
login through `runner add codex`, abandons it at the guide (Proposal R5.30),
removes what the attempt created and waits until nibfin-host serves the slots it had.
`runner-remove` comes last because it removes every slot, nibfin-host's host key and the login volume.

`runner-remove` holds one slot busy for 300 s with the hold fixture and runs two removals meanwhile.
`runner remove` takes only `claude` slots, as no option offers `scripted` (R8.26), so the scenario
moves the idle slots to `claude` in the settings file, removes them, then does the same with the
last slot. The first removal must leave one slot while the held Job runs on; slots are only counts, so
which one of them was removed cannot be seen from outside. When nibfin-host counts the held Job under `claude`, the second removal must return only after that Job
succeeded, with nibfin-host stopped, its container gone and one host fewer in the Worker's `GET /live`.
Another host registered or revoked on the same Worker between the two `/live` reads would also change
that count; the failure gives both totals. Both removals run with every Cloudflare variable empty and
must show no Cloudflare login, and before the last one the Worker that `status --json` reports for
nibfin-host must be the one the owner's gist names (R5.89). This does not show which of the two places
`runner remove` read the URL from.

Right before the last removal the scenario reads `status --json` and `settings.json`. If the held Job still runs and
nibfin-host counts it under another provider than the `claude` that `settings.json` lists (the hold runs on `scripted`
and R8.26 keeps `scripted` out of every command), `runner remove claude` could not count that slot as busy and would
stop the Job. The scenario then waits for the hold Job to end first and runs the last removal afterwards. It records
R5.32's busy wait ("the busy Job finishes before its slot is removed") as not exercised in a note at the end of the
outcome's reason, with the Job and its host, the provider and slot counts nibfin-host reported, the slots `settings.json`
listed and the R8.26 and R8.27 reason. The outcome passes when every other check passes; it is not a
`precondition not reached`. A Job that does not end with `success`, or a wait that
fails or times out, is reported as run state naming the Job's state, `started_at` and `completed_at`, not as an R5.32
failure. The other checks of the last removal (remaining slots, nibfin-host stopped and its container gone, host key
revoked, login volume deleted, no Cloudflare login) are judged as usual.

Only when nibfin-host counts the busy Job under `claude`, or the provider could not be read, does the last removal run
against the running Job. If it then stops the Job or returns while it runs, the failure carries the command's output,
the `status --json` and `settings.json` slots read right before it, the Job's end and when nibfin-host's
container died, and stays an R5.32 failure; one whose deciding fact could not be read says which. A provider mismatch
seen only after the command is still reported as run state, not as an R5.32 failure.
