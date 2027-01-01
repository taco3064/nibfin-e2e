# Nibfin e2e reference

How to set up and run the suite, its modes, providers, coverage and the gate. The
previous suite is no longer used; its last state is commit `cdcb146`.

## Setup

Node 26 or later. No build step: Node runs the TypeScript sources directly.

```sh
npm ci --ignore-scripts
npm run verify        # typecheck, lint and unit tests (the CI entry point)
```

`npm run lint` (part of `verify`) also runs the dead-code check, `npm run deadcode`, in two passes:

- the whole repository: files, exports and packages nothing uses;
- production only, from `src/cli.ts` and `src/gate/cli.ts`: code that only tests reach.

Every exception, with its reason, is written in `knip.jsonc` at the repository root.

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

A failed scenario's result may list `failedRules`: the rules of its failing checks, written only
when every failing check is a verdict on the product for exactly one rule. A `waiting` scenario
that has `failedRules` ran and failed only on waiting rules (see [the plan](#release-gate)).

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
station's `NIBFIN_MODEL`, R6.26), and host-memory-check sets `jobMemory`, the station's estimate of
what one job needs, to `1024g` (R6.3). Both put `providers` and `jobMemory` back as they were and restart nibfin-host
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
login-volume (the CLI home the observed Shape's agent probes), and
login-command and dashboard-login-relay (the real CLI login guide). They run only with
`--all --real-ai`; then observed-job and model-choice switch the Runner slots to
`claude` for their Jobs and back to `scripted` afterwards. `--real-ai` is a usage error
with any other selection: retests and rule or section runs never use real AI. Without it
those scenarios are left out, and the rules only they cover (R5.34, R6.11, R6.12,
R6.16, R6.26–R6.28, R7.6, R7.11) are listed as `notInMode` (`not run in this mode`) in `--list`,
the result and the gate's plan and report: never a coverage gap, never filed, and coverage
still counts them. A selection whose rules are all real-AI-only runs nothing. An `--all`
run without real AI fails the release check (R8.16) with `N real-AI smoke rules are not run
without real AI; a release needs a full run with real AI`.

The full run with real AI also collects [AI feedback on the MCP tools](#ai-feedback-on-the-mcp-tools),
which is not a scenario and decides nothing.

model-choice runs four Shape Jobs one after the other, first without a model in the station's
provider setting and then with one. Both sandboxes have the Repository variable
`NIBFIN_MODEL=haiku`, which must choose nothing (R6.28):

| Station's `NIBFIN_MODEL` | `models` in `.nibfin/settings.json` | The Shape must run |
| --- | --- | --- |
| not set | `claude.shape: sonnet` | Sonnet (R7.11) |
| not set | `claude.deliver: sonnet` | Opus, Core's default (R6.27, R7.11) |
| not set | no `.nibfin/settings.json` | Opus, Core's default (R6.27) |
| `sonnet` | `claude.shape: opus` | Sonnet (R6.26) |

It ends the work earlier scenarios left in both sandboxes before it switches the slots to
`claude`, so none of that work runs on real Claude.

Scenarios that change a Runner's provider put it back on `scripted`, and a failed restore
fails them as run state: model-choice (with its model) and
dashboard-operations' station cycle (it moves the slots to `claude` to remove them, and its new
slots get `claude`; restored whether the cycle
passed or failed, before its pause and resume part and the later Dashboard scenarios).
host-memory-check changes no provider, but a failed restore of its `jobMemory` fails it the same way.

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
platform (`selection.scenarios: { windows, linux }`, written only for a retest of interrupted runs),
the run executes only the listed scenarios on its platform; coverage and the rules without a
scenario on the platform still come from the whole rule selection. A scenario whose selected
rules are all waiting is reported `waiting` and not run. A scenario that did run and failed is
also reported `waiting`, and files nothing, when it has `failedRules`, every rule there is in the
plan's waiting list (selected or not) and it has no `causedBy`; its reason names each rule's
`scope` Issues and keeps what was observed (Proposal R8.20). Any other failure stays `failed`
with its full reason, and an `--all` run does not pass with either kind of `waiting` scenario. A
step or scenario held back by a required step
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

A used-up Cloudflare quota stops the whole run at once (R8.40). The harness reads the output
of every `gh nibfin` command (also the collaborator's), every answer of the staging Worker it
requests itself and the answers of the Dashboard's API. It recognises `gh nibfin`'s
`worker_quota_exceeded`, the Worker's `CLOUDFLARE_QUOTA_EXCEEDED` (also as the MCP error's
data) and a failed answer with Cloudflare's error 1027. It does not read Dashboard pages
opened in a browser or the production Worker. On the first report:

- The work in progress fails with `stopped: the Cloudflare quota is used up; it recovers …`
  and has 2 minutes to unwind. No later step or scenario starts; each is `failed` with
  `not run: the Cloudflare quota is used up; it recovers …`.
- Teardown runs as usual. A report first seen during teardown does not skip the other
  teardowns.
- The result has `quotaStop: { source, where, message, recovery, seenAt, during, reason }`.
  It has no `interrupted` field unless the run was also interrupted. The `--all` gate fails
  with `stopped: …` as its first reason, and the harness exits `1`.
- The final `report` then files nothing: its requests file is empty, no existing Issue is
  commented on, and it fails with a `Cloudflare quota` row that names the recovery time.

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
- Jobs in the Worker, which keeps a job until a host reports it done. A started job stays with its
  host while that host is offline, until the offline limit (`offlineRequeueMinutes`, default 60
  minutes); it does not stop the [automatic job count](#the-runner-add-setup-scenario). A host of a
  later run can receive a job after the reset deleted its Issue, and then holds it
  (see [Held jobs of deleted Issues](#held-jobs-of-deleted-issues)).

The gate runs no collaborator step. Where the kept
[collaborator step](#collaborator-scenarios-kept-for-a-manual-run) ran, the same holds for the
collaborator's station: it is registered with the staging Worker, as the Owner's is, and the
`sandboxes` guard does not read it; see
[after an interrupted manual run](#after-an-interrupted-manual-run).

An `interrupted` result has `interrupted: { reason, notRun: { provisioning, scenarios,
teardown } }`. Its `provisioning`, `scenarios` and `teardown` hold only what finished;
scenarios waiting without having run count, since they are known up front. Everything else selected on the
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

The check before [`station add --jobs auto`](#the-runner-add-setup-scenario) follows this rule too.
It also leaves out the Worker's entry for such a job, and a job queued behind it.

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
  `§` sections the Issue cites as its authority (below), and the decisions say so. A
  nibfin-e2e Issue also selects from the files its merged PRs (branches
  `nibfin/issue-<n>` and `nibfin/issue-<n>-cd-<k>`) changed: a `scenarios/**`
  file selects the rules of the scenarios defined in it or in a file importing
  it; `src/**` outside `src/gate/`, or `sandbox-template/**`, selects every rule;
  docs, tests, gate code and configuration select nothing. An
  Issue not closed with `delivered` selects nothing. For the fallback, an Issue's
  citations are read only from the text under a `## Authority` heading (up to the
  next `## ` heading) and from a paragraph that starts a line with `Authority:` or
  `Authority (…):` (up to the next blank line or `## ` heading); ids mentioned
  elsewhere in the body do not count. A selected rule is `waiting` only when an open
  `scope` Issue in nibfin-core or gh-nibfin lists it in its `Proposal rules:` line
  (from the first column: comma and space separated ids without ranges). An Issue
  with a single approved Shape is read from the Shape's line instead. A missing,
  malformed, repeated or `none` line marks nothing waiting, and so does an Issue
  with more than one Shape; no other part of the body is read. The decision names
  each Issue and whether its line came from the Issue or its Shape. The plan's
  `waiting` list also holds every other rule those lines list, selected or not; it
  changes no scenario the run selects or skips. Selected rules
  without a scenario are `gaps`; other uncovered rules (every one in `--all`) are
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
  its own, also when its cause is only marked `waiting`. A `waiting` scenario files
  nothing and is listed as `waiting, listed only`, or as `waiting after it ran, listed
  only` when it has `failedRules`. An invalid `failedRules` makes the result file
  unusable. With `--requests-out <file>` it writes every request it decided on to
  `<file>`; see [Requests file](../README.md#requests-file---requests-out). It files
  nothing itself (see below).
- An `interrupted` result is a usable result in both `report` and `report --leg`
  (Proposal R8.28). Its recorded failures are decided with the same titles and
  grouping as any other. The steps, scenarios and teardowns it
  did not finish are listed as `not run: interrupted, not filed`: never a failure, never
  a coverage gap. The `result used` decision gives the interruption's reason and the job's
  state. Whether `Job failed: <job>` is also requested depends on GitHub's record of the job,
  never on the result. In the final report it is left out only when the job's conclusion
  is `cancelled`. In leg mode, where the job has no conclusion yet, it is left out only
  when one of the job's ended steps is `cancelled`. A `failure` or `timed_out` job, for
  example a crashed harness or a budget that did not hold, still requests `Job failed`; its
  body says the harness did not reach its end and how many scenarios did not run. A
  cancelled leg whose interrupted result recorded no failure decides nothing to file.
- `report --leg --results <dir>`: the final step of one `run` leg, so that
  leg's failures are collected when it ends instead of after the other leg. It needs
  `RUNNER_NAME` and takes no `--plan`; it reads this run's `plan` artifact only to
  name each request's `assignee` (Proposal R8.20), and goes without one, saying why,
  when it cannot. It lists the root failures of the leg's
  results with the same titles, or, when the leg has no usable result,
  `Job failed: <job>` for its own job (found by `RUNNER_NAME`, still in
  progress) with the steps that failed so far. Other jobs, plan gaps and the
  coverage check are left to the final `report`, which still runs after both
  legs and files every failure of the run, including what no leg reported (a leg
  whose step did not run or crashed, a job that never reached it). The leg lists its
  decisions and exits `1` only for the leg's own failures, a failed `--requests-out`
  write or a failed GitHub read, but it files nothing: with
  `--requests-out <file>` it always writes an empty list there (see
  [Requests file](../README.md#requests-file---requests-out)).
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
  - the new round runs what they left unfinished (`interrupted.notRun`, scenarios
    `waiting` without `failedRules`, and a leg's whole selection when that leg left no result and every leg job
    has completed), with only the rules that run had selected, plus the impact of the
    Issues delivered since the newest interrupted run that made a plan was queued;
  - a scenario they finished (passed, failed, or `waiting` after it ran) is not run again
    unless a later delivery affects it; `resumed.leftOut` and a `not rerun` row name the
    run that finished it, and that run reported its failures;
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
  gh-nibfin's `scripts/build-release.sh <version> <digest> <dir>`, plus the workflow's
  `gh-nibfin_<version>_provenance.intoto.jsonl` attestation bundle), and then writes in this order, stopping at
  the first failure:
  1. gh-nibfin tag `<version>` on the evidence commit (`POST git/refs`);
  2. gh-nibfin **draft** Release;
  3. each file of `--assets` (the executables and the attestation bundle) as an asset of the draft;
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

`.github/workflows/release.yml` is a protected path, so the Owner applies it. Nothing is published before
the Owner approves on GitHub (R8.35): only the `publish` job holds write credentials, and it runs in the
GitHub Environment `release`, whose required reviewer is the Owner. The build runs in a job
without credentials, because gh-nibfin's build executes its `npm ci` and `go build`. The `attest` job then
signs the built executables with a GitHub artifact attestation (it holds only the OIDC token and
attestation write, and runs no gh-nibfin code) and adds the bundle to the assets, so every Release
carries a signature file that OpenSSF Scorecard's Signed-Releases check counts.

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
          node-version: '26'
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
  # Signs the executables with a GitHub artifact attestation: SLSA build
  # provenance in a Sigstore bundle, also stored on this repository's attestations
  # (`gh attestation verify <file> --repo taco3064/nibfin-e2e`). It runs apart from
  # `build`, whose gh-nibfin npm ci and go build must not hold the OIDC token. The
  # bundle is uploaded with the executables as gh-nibfin_<version>_provenance.intoto.jsonl,
  # the name OpenSSF Scorecard's Signed-Releases check reads.
  attest:
    needs: build
    runs-on: ubuntu-24.04
    timeout-minutes: 15
    permissions:
      contents: read
      id-token: write
      attestations: write
    steps:
      - uses: actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333 # v8.0.2
        with:
          name: release-assets
          path: release-assets
      # The public Sigstore transparency log can answer 500/502 for a moment (nibfin-core
      # Image runs 48747491950, 48798410709): attest once more after 5 s; only the second
      # attempt fails the job.
      - id: attest1
        uses: actions/attest@1e69f48acb82d1966a394da916b4c1698aa569d6 # v4.2.2
        continue-on-error: true
        with:
          subject-path: release-assets/gh-nibfin_*
      - if: steps.attest1.outcome == 'failure'
        run: |
          echo "nibfin: attest failed; retry 1 of 1" >&2
          sleep 5
      - id: attest2
        if: steps.attest1.outcome == 'failure'
        uses: actions/attest@1e69f48acb82d1966a394da916b4c1698aa569d6 # v4.2.2
        with:
          subject-path: release-assets/gh-nibfin_*
      - env:
          VERSION: ${{ inputs.version }}
          BUNDLE: ${{ steps.attest2.outputs.bundle-path || steps.attest1.outputs.bundle-path }}
        run: jq -c . "$BUNDLE" > "release-assets/gh-nibfin_${VERSION}_provenance.intoto.jsonl"
      - uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2
        with:
          name: release-assets
          path: release-assets
          if-no-files-found: error
          overwrite: true
  publish:
    needs: attest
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
          node-version: '26'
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
| `sandboxes`    | Needs `gh-nibfin`. Refuses, before any write, when `gh nibfin status --json` lists no installation of the staging App on the sandbox owner (except when it lists only the staging Worker with no installation, no owner and no error: the step then confirms the owner's installation of the staging App with `GET /user/installations` and `E2E_APP_USER_TOKEN`, goes on with `hostsCounted: false`, records the installation id as `emptyInstallation`, and refuses when that installation is not listed or the read fails) or when another host stays online on the staging Worker for 5 minutes; then resets both sandboxes and reads them back. Without this machine's station the Worker lists no hosts, so none are counted (recorded as `hostsCounted: false`). An offline host's registration and jobs neither delay nor refuse the reset, and the step does not remove them |
| `nibfin`       | In a clone of the execution sandbox: records the host state (`hostBefore`; on Windows it first adds a `[wsl2]` section with the default `nestedVirtualization=true` when `.wslconfig` has none), then `gh nibfin station add claude --jobs <n> --yes` (4 on Linux, 2 on Windows, recorded as `runnerCount`), run in the host user's home directory (recorded as `runnerAddDir`) because registering the host must not depend on a Repository (R5.29; the step fails when git finds that directory in one, and writes nothing there), which installs the station's nibfin-host; reads the image digest from `status --json`; puts the station on `scripted` (recorded as `provider`; with a restart, recorded as `providerRestart`, when nibfin-host is running, else written before it starts); `init` on execution then peer, both in the clone, which registers them and starts a nibfin-host not started yet. It then checks that the Worker lists both sandboxes (`registered`) and that `init` left no pull request and no commit (R5.35), and records each sandbox's `main` head and tree as its baseline and the station as `nibfinHost` |
| `observed-job` | Runs one fixture on the execution sandbox through Shape, Deliver and Review (on the `scripted` defaults; with `--real-ai` on Claude) and records what its Jobs ran with (container projection, probe output, log facts, login volume facts, how the PR ended) for the scenarios that read it. It fails when a job of its fixture Issue stays held for 5 minutes, naming the job, its code and, when status gives one, its reason                                                    |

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
    (Proposal R3.58, R5.76, R7.16). The template has no `.nibfin/settings.json`, so the provisioning `init`
    and the rerun over a seeded ruleset must add no required check. The scenario then writes
    `.nibfin/settings.json` with `{"waitForCi": true}` to the execution sandbox's `main`, where `init` must
    require the CI job, and, in that mode, also removes `ci.yml`, where `init` must require none
    (R5.77). Before each of these two steps it closes the execution sandbox's open Issues and ends
    the runs and Job containers earlier scenarios left, and the step does not start if an Issue is
    open after that. After each of these steps `main` goes back to the baseline and `init`'s default-mode
    ruleset is re-created.

  A classic token reaches every Repository its account can access, which is accepted for a dedicated
  test account; the harness writes only to the two sandboxes. It sends the token only in its own
  GitHub API calls and as `GH_TOKEN` to `gh` and `gh nibfin`. No other variable name is
  read for it.
- `E2E_CLAUDE_TOKEN`: the output of `claude setup-token`. It reaches the login
  volumes (the Owner's, and in the kept collaborator step `e2epeer`'s) only through a helper
  container's stdin.
- `E2E_APP_READ_TOKEN`: the run's own `github.token`. No scenario reads it now; it is still redacted
  like the other tokens and reaches no child process.

The harness needs no Cloudflare Secret: the staging Worker is deployed by the Owner's release flow,
and no scenario signs in to Cloudflare.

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

The collaborator scenarios (Proposal R5.57–R5.61, R5.75, R5.87) are run by hand: they are not part
of the automatic retest or the release gate, and CI stores no token of the collaborator's account
(R8.32). The collaborator is Nibfin's own development account with the test profile `e2e`: it uses
the same staging App and Worker as the Owner, with its own station, and acts only on the private
sandbox. It runs `station add`, then `init` (R5.87), then handles the assigned Issue on its station,
and `station remove` ends only its own station (R5.61, R5.75). The gate's registry lists none of these scenarios, `--all`,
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
- runs the Owner's `station add`, which installs the test owner's station, and removes it again in
  the teardown;
- creates the OS user `e2epeer` with subordinate ids and linger, and its own station. The user
  stays after the run.

### What to set up first

- **Tools:** those the [Owner steps](#host-provisioning) use (Node 26 or later, Git, Go, `gh`,
  rootless Podman with a systemd user manager), with `gh`, `git` and `podman` installed system-wide,
  so that `e2epeer` runs them too, and `sudo` without a password.
- **gh login:** `gh auth login` on this machine as the development account, with the scope `repo`
  (`gh auth refresh -h github.com -s repo` adds it). The harness reads it with
  `gh auth token --hostname github.com`, ignoring an inherited `GH_TOKEN` or `GITHUB_TOKEN`, and asks
  `GET /user` for its login and scopes. A token without it is refused.
- **Access:** that account is a collaborator with the role Write, not Admin, on the private sandbox.
  The harness invites nobody and changes no access.
- **The `e2e` profile:** it uses the staging App and Worker (Proposal R8.30), as the Owner does. The
  admin (the test owner) has installed the staging App on the private sandbox, which approves it
  (R5.57). There is no variable for the installation: the scenarios read its id from the Owner's
  `gh nibfin status --json`. The installation must select its repositories ("Only select
  repositories") and have both sandboxes. GitHub refuses to remove an installation's last
  repository (documented for organizations); if it refuses here, also select another repository of
  the Owner's that the scenarios do not use. With `E2E_OWNER_TOKEN`'s scope `repo`,
  `collaborator-withdraw` removes the private sandbox from the staging App's installation on the
  test owner's account and adds it again (R5.61); until it does, the Owner's work on that sandbox
  stops too.
- **The collaborator's App user token (R5.104):** the first `gh nibfin` command of the collaborator
  without one (`station add`) starts the device flow of the staging App. The harness shows only its
  two prompt lines in the log (`open https://github.com/login/device` and `enter code <CODE>`, with
  `as e2epeer (<login>): authorize the staging Nibfin App:` before them). Authorize the code as the
  development account, the same as the gh login; the run waits until gh's device code expires.
  Another account is refused, and the step then fails with gh's own output. gh-nibfin keeps the token
  in `e2epeer`'s home (`~e2epeer/.config/nibfin/auth/<development account id>-e2e.json`), the
  harness never reads it, and a later run reuses it. To remove it, delete that file, and revoke the
  authorization under the development account's Settings, Applications.
- **The Owner's variables**, in the environment at run time (see
  [Host provisioning](#host-provisioning)): `E2E_OWNER_TOKEN`, `E2E_CLAUDE_TOKEN`,
  `E2E_APP_USER_TOKEN`. `E2E_APP_READ_TOKEN` is not needed.

### The account and the profile

Without a gh login, without the scope `repo` (or with a token whose OAuth scopes GitHub
does not report), with a token GitHub rejects, or with a login that is the test owner, the run exits
`2` with `{"error":{"kind":"account",…}}` and the next step, before any step runs or anything is
written.

The token is held only in memory, as `HostServices.collaborator`, and is redacted from reasons and
facts like the harness's other secrets. The harness sends it in its own GitHub API calls as that
account and as `GH_TOKEN` to `e2epeer`'s `gh`, on the first stdin line of the `sudo` wrapper: never
as an argument, and never stored in the repository, `.e2e-work/` or `e2epeer`'s home. The clone of
the private sandbox uses it too: for that one command git asks only `gh` for the credential.

Every command that runs as `e2epeer`, so every `gh nibfin` command of the collaborator, has
`NIBFIN_PROFILE=e2e`, as the Owner's have, whatever the shell that starts the run sets; the two
stations belong to different OS users and GitHub accounts, which tell them apart (R5.75). With the
profile gh-nibfin suffixes every name of the set (R8.30): the collaborator's nibfin-host container
and unit are `nibfin-host-<id>-e2e` and its settings directory is `nibfin/host/<id>-e2e`. Its Worker
is the staging Worker, as the Owner's is.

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
stations of this machine keep running with their slots on `scripted`, registered with the staging
Worker. The `sandboxes` guard refuses neither: it does not count this machine's own host. Remove
both before you start again. If the run stopped while `collaborator-withdraw` had removed the private
sandbox from the installation, the next `collaborator-issue` or `collaborator-withdraw` adds it
again; otherwise the Owner adds it on the installation's Configure page.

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
  `cd ~/sandbox && gh nibfin station remove claude --yes`. Then delete
  `~/.config/nibfin/auth/<development account id>-e2e.json` and revoke the authorization of the
  staging App under the development account's Settings, Applications.

The same two steps for the Owner's station and token file apply after an interrupted automatic leg on
a machine that keeps running.

### Steps and scenarios

The `collaborator` step requires `gh-nibfin`, `podman` and `nibfin`:

| Step | What it does |
| --- | --- |
| `collaborator` | Linux only. Before any write, checks that the token belongs to the given login and that this account has write (not admin) access to the private sandbox. Creates the OS user `e2epeer` (subordinate ids, linger and its user manager); installs the built gh-nibfin for it; clones the private sandbox into its home with the collaborator's token on stdin; writes its `nibfin-home-claude` volume; checks that its `gh` is signed in as that account. Then, as the collaborator, `station add claude --jobs 1` in its home, outside any Repository (R5.29), installs its own station (`nibfin-host-<id>-e2e`) beside the Owner's, after the device flow of R5.104 when it has no App user token yet (R5.57, R5.75, R8.30); the slot goes to `scripted`, and `init -R <private sandbox>` registers the private sandbox with the staging Worker (R5.58, R5.87). It reads back the collaborator's host, Worker and that registration, and that the Owner's station is as before |

Four scenarios judge the collaborator's side, in this order. Each can also run alone: it needs only
the `collaborator` step. Each declares that it runs after the ones before it.

| Scenario                | What it does                                                                                                                                                                                                                                                                                               |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `collaborator-register` | Deletes the label `request` of the private sandbox, runs the collaborator's `init` again and checks that it exited 0 and changed no setting, opened no pull request and printed no install link (the staging App is installed there, R5.87); checks the private sandbox's registration with the staging Worker and both accounts' hosts side by side; puts the label back |
| `collaborator-issue`    | Opens an Issue on the private sandbox whose only Assignee is the collaborator, gives consent as that account when Nibfin asks for it, and follows it to `shaped`: that only the staging App (`nibfin-staging[bot]`) wrote, that the Worker is the staging one, that the collaborator's host and Podman ran the Shape (with which login volume and commit), that the collaborator reads its job record (R5.60) and that the Owner's host ran no agent stage of it |
| `collaborator-withdraw` | Removes the private sandbox from the staging App's installation, checks for 5 minutes that an Issue assigned to the collaborator gets no comment, label, job or container, then runs the collaborator's `init` (it must stop with `app_not_installed`, the one install link of the staging App and the "ask an admin" wording, and write nothing, R5.87), installs the App again and requires the same Issue to be picked up|
| `collaborator-remove`   | Runs the collaborator's `station remove claude` and checks that only its own station ended: the Owner's station is unchanged and the Owner's registration with the staging Worker still lists the private sandbox, whose branches are the same. It is the last of the four and leaves that station removed|

They do not show that no credential is shared anywhere, only who writes, which Worker and host are
used, and that the collaborator's outputs and the Job's log hold no known secret. They do not show
that a third account cannot read the job records, or that the installation token covers only the
collaborator's registrations (R5.59, R5.60): the Owner is the installation's admin and may read them. They look at one
sandbox, not at every repository outside the installation, and the slot runs on `scripted`, so no
real AI login of the collaborator is used. A label, an installation or a fixture Issue that could
not be put back fails its scenario as run state. If a run is killed while the App is removed, the
next `collaborator-issue` or `collaborator-withdraw` installs it again; without one, the Owner adds
the private sandbox on the staging App's Configure page.

Commands as `e2epeer` run through `sudo -u e2epeer -H` (passwordless on hosted
Linux runners), so they get none of the harness's environment. In `e2epeer`'s home the
harness reads and replaces only nibfin-host's `settings.json`, through fixed scripts that run as
`e2epeer`; it never reads the `host-key` or a private key. A failed command as `e2epeer` names
the user, its `HOME`, the whole command and the end of its output.

A scenario reaches the collaborator through `peer()` of its context (requires `collaborator`): its
login and id, home and clone, `ghNibfin(args)` in that clone, its own `github` client,
`runnerHost(kit)`, its nibfin-host for the shared Runner helpers (pass them `PEER_RUNNER_COUNT`), and
`kit(kit)`, the scenario's kit with every command run as `e2epeer` while its GitHub client stays the
Owner's. `facts('collaborator')` has the output of its `station add` and each `init` (`commands`),
its `nibfinHost` and the private sandbox as `registered` with the staging Worker.

The step's teardown must run before that of `nibfin` and the second reset of the sandboxes. It ends
the collaborator's nibfin-host in the same three parts as the Owner's, with the collaborator's own
commands (up to 2 minutes for the work left on the private sandbox). It then checks that the
collaborator has no slot and no running service left, and that the Owner's nibfin-host is as it was
right before this teardown. The staging Worker keeps the private sandbox registered, as it keeps the
sandboxes for the Owner. Without the account the teardown touches nothing and reports that.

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
  [held jobs of deleted Issues](#held-jobs-of-deleted-issues)), no job queued or running
  in the Worker on any host (except the Worker's running entry, on this machine, of such a
  deleted Issue's job), no unpaused `scope` or `request` Issue other than the fixtures, and no
  open pull request in the execution sandbox. nibfin-host's own container always runs and does not count. A source that cannot be read is not quiet.
  It waits up to 5 minutes for containers and jobs to end. It stops waiting at once when all
  the Worker's remaining work is held for another, offline host, or queued behind such work:
  the Worker keeps that work until its offline limit, so run again once that host reconnects
  or the Worker has taken the work back.
  Otherwise, or after that time, it fails with a precondition reason naming what is still
  active, and asserts nothing about the product. For the Worker it gives the queued and
  running counts and each listed job (state, stage, Repository with Issue or commit, host and
  waiting reason), and says when the counts or the list are missing or incomplete; a stop for
  held work names those jobs without the counts. Repositories other than the two sandboxes
  appear as `<owner>/another-repository` in this Worker text.
- `dashboard-updates` creates fixture E only when every concurrent job of the station is idle on
  `scripted`. The start and end of E's job are those of its container in Podman's
  events. If the job ends before the checks of a busy station are done, the scenario
  fails as a harness failure with both times and asserts nothing about the product.
  While E runs, the Station view, marked Live, shows without reload or navigation at least 1 busy in
  its Concurrent jobs card, a Running jobs item for E with its Shape stage and a time, the item's
  local log and a Last 24 hours peak of at least 1 (R9.5, R9.23); afterwards it shows `0 busy of
  <total>` and no item for E. R9.24's "other people's stations" is not exercised in the gate, which
  has no second person's station: R9.24 is judged on the GitHub-side change of the fixtures.
- `dashboard-operations` starts its station cycle from the idle `scripted` jobs. It
  moves them to `claude` in `settings.json`, because `station remove` takes one named
  provider and the Dashboard offers no `scripted`. It runs `station remove` in the Claude
  section of the Station view through preview, confirm, progress and read-back, checks that the
  Dashboard then opens on the Station view with the guide `setup → station add → init`, adds the
  provisioned job count again with `station add` (the guide's "Add Claude…") and reads each step
  back from `gh nibfin status --json`; with a station it opens on the person view again. Then the
  station goes back to `scripted`.
- `dashboard-views` judges the Station view (R9.5, R9.17) and the Station summary tile (R9.1) against
  `gh nibfin status --json`, read before and after the view; the view or tile passes when it agrees
  with one of the reads:
  - the Concurrent jobs card shows `<busy> busy of <total>` equal to `nibfinHost.shared`, Automatic or
    Fixed as `jobsAuto` says, and `Offline` exactly when the Dashboard counts the station offline, that
    is unless its service is `active`, `activating` or `reloading` and its link is `connected`
    (gh-nibfin's `hostOnline`).
    That is looser than the harness's `downProblem`, which counts `activating` and `reloading` as down
    because it asks whether jobs can run now; the preconditions keep using `downProblem`;
  - the Running jobs list has one item for each running job outside `route`, `finish` and `verify`
    (R5.94), with its Issue, stage and a time, and no other;
  - the memory meter is labelled Memory budget, shows the budget's limit at one decimal and names its
    kind (the slice, dedicated host, podman machine or not limited), or is labelled Host memory with the
    total when status has no budget; a failed read shows its code and no meter (R6.2, R9.34);
  - the Last 24 hours card states the peak of the first Worker's records of this station plus the
    running jobs (R4.58), or says why the records are unread; the peak is recomputed from status;
  - the Station tile shows `<total> concurrent jobs · <busy> busy`, `· offline` by the same rule, and the
    limit of the memory budget (or `No station on this machine` without a station).
  It also judges that the page shows the Worker in nibfin-host's `settings.json`, with its connection,
  queue and job records, read through the station (R5.90).
  The third view is judged by its name Station (R5.103, R5.19). The Dashboard on a machine without
  nibfin-host is not exercised: a second one would disturb the shared host's Dashboard.
- `dashboard-views` judges R9.14 by the three views existing and by who the person view holds: the open
  Issues with `scope` or `request` assigned to the test owner, grouped by repository. The assigned
  fixture with only `pause` and the closed one must be absent. The sandbox Issues the view draws are
  compared with `is:issue is:open label:scope,request assignee:<login>`, read in full; Issues of other
  repositories are not compared, as other work of the test owner changes them during the run.
  - The view is read at most three times. Before each further read the scenario waits 15 s, searches
    again and clicks the page's Refresh button, waiting up to 90 s for it to be enabled and up to 90 s
    for it to be enabled again. A search also follows every read. A read with no difference ends the
    comparison, without a refresh when it is the first; the later checks use the last read's list.
  - Missing from the view: an Issue either search returned, open with `scope` or `request` when read
    from GitHub, but not drawn. It is suspect when both searches around the read returned it, and
    unjudged when only one did. A closed or relabelled Issue is not reported.
  - Listed in the view: a drawn Issue that is closed or has neither label. It is suspect when neither
    search around the read returned it, and not reported when either did.
  - A suspect difference is unjudged when the list cannot be relied on: the page says that the Issue
    search failed, the status could not be read, the refresh failed or the Issues are still being
    read, the refresh did not end, or the sandbox Issue links or the page's notes changed while the
    list was read. For a missing Issue this includes a page saying that the list is truncated. A read
    whose search by the scenario failed is not taken as compared.
  - R9.14 fails only when the same Issue is suspect on the same side in all three reads. Any other
    difference left at the third read ends as `precondition not reached`; with both, the failure comes
    first.
  - Accepted limits: an index that drops the same Issue from three separate product searches while every
    search of the scenario returns it fails falsely; a real fault that meets one unjudged read ends as
    `precondition not reached`; and a note the Dashboard rewords is no longer recognised.
- `dashboard-views` judges the two numbers of the person view's Needs you tile and their filters
  (R9.1, R9.52), each read as the number directly before its words:
  - `waiting for you` counts the listed Issues with `pending` that are not shown as being repaired by
    Nibfin (自動排除中). An Issue shown so counts as waiting all the same when it may not be shown so
    (no Nibfin `pending` comment, or a resolution record older than the Dashboard's lag);
  - `paused` counts the other listed Issues with `pause`. An Issue with both labels is in one number
    only: waiting, or paused when it is shown as being repaired. No fixture has both labels; unit tests
    cover that case;
  - the repair states and the tile are re-read together for at most 60 s, until both numbers agree, as a
    repair can start or end between two reads. While the repair Dashboard's delivery gate is set, the
    states are not read and every `pending` Issue counts as waiting;
  - `Show waiting` and then `Show paused` are each turned on and off again. Under each, its own Issues
    must be listed, those of the other number and those with neither label must not, and all must be
    listed again afterwards. Issues being repaired that have no `pause` are not judged under a filter.
    An Issue named only as a blocker inside another Issue's entry does not count as listed.
- `dashboard-views` judges the person view's `pending` marker (R9.2, R9.52) on each fixture with that
  label: a badge whose whole text is `Pending` or names a repair state (`Repairing`, `Waiting for your
  choice`, `Needs your action`, or their Chinese names) passes. The reason sentence, the title and links
  never count. Which state is right is judged by `dashboard-resolution`. A failure quotes the element's
  text.
- `dashboard-views` reads a run that ended `ISSUE_CLOSED` as a neutral stop, not a failure
  (R9.76, R4.58). The stopped wording is 「已停止：Issue 已關閉」 or an English text that says it
  stopped and the Issue closed:
  - the Nibfin run light has neither success nor failure wording when the latest job ended that way;
  - the run list shows the finished job by its stage with the code or the stopped wording;
  - the run statistics never count it as failed, and a row that names the stop with failure wording
    fails R9.1. The other buckets may together exceed the run strips by at most the number of such
    runs, since no rule says where they are counted.
  `issue-closed-run` creates such a run, after `dashboard-views` in the run order, and judges it
  (below); the readings here cover a record an earlier run left, and are unit tested.

### What `live-page` judges about stations

- **The data (R9.57), on the staging Worker.** The station data is judged on the summary that the
  staging Worker (`STAGING_WORKER_URL`) returns on its public `GET /live`, read once without a credential,
  because a new Worker is deployed to staging first and to production only after the gate passes
  (R8.39). It must say how many concurrent jobs the station has and how many are busy
  (`shared`; the others are idle), give the numbers of queued and running jobs, and give for each busy
  job its Repository, Issue number, Issue title and stage. A job of a commit has no Issue, so it is
  judged for Repository and stage only. The per-provider `slots` repeat the shared count and are not
  judged or added up. A `busy` above `total`, or more jobs than busy cells, is no failure. Only the
  content of the data is tested, not that it comes from the Owner's installation. The production Worker
  being absent or behind never fails this part or leaves it unjudged.
- **Run state on staging.** When the summary is missing or incomplete, the staging Worker's build on `/live`
  is compared with the nibfin-core commit of GHCR `:main`. A Worker shown to be behind, or a `/live` with
  no station summary (the Worker names no Owner installation; `NIBFIN_LIVE_INSTALLATION` on staging is
  operator setup, not set by e2e), is reported as `precondition not reached`, not an R9.57 verdict; other
  failures of the run are still reported before it. A current Worker (or one that cannot be placed) whose
  summary lacks or malforms station data, or a `/live` that cannot be read, is an R9.57 failure. Each reason
  names the staging URL, what `/live` answered, its commit, the latest image and its commit, and what was
  missing.
- **The data on the production page.** The same judgement runs on the snapshots of the production Live
  page. Malformed data is a failure, a title that is blank or no string included. What an older build may
  not send is judged only after the production Worker (`PRODUCTION_WORKER_URL`) is placed against the
  latest image: the station fields, and a job's Issue title (the key is absent or null). When the Worker
  is behind or answers 404, these are not judged: a passing result says so, names the production
  placement and what was lacking (for a title, the job), and they do not fail the scenario. When it is
  current or cannot be placed, each is an R9.57 failure. A job's other missing facts (Repository, Issue
  number, stage) fail whatever the placement.
- **The grid (R9.57).** The page's "Capacity" region must show one cell for each concurrent job, as
  many of them busy as the data says. It has 10 seconds a try to agree with the latest data, and passes
  when any read agreed. A page without that region fails. While the stored data is old, the page keeps
  the region's content but does not show it until a check answers. A try does not start while the
  content is hidden, and a hidden read is no mismatch. After the watch, the last try waits up to 10
  seconds for the content to be shown; an area that was never shown fails, saying it stayed hidden.
- **The busy cells (R9.11).** When the latest data has a job, the Capacity region has 10 seconds, while
  the page shows its content, to show those facts in one busy cell. A hidden read is no missing job, and
  a try that ends on one leaves the jobs still waiting to a later try. A job that leaves its cell or
  takes another stage meanwhile is no failure. The page gives its busy cells the jobs in list order, so
  only the first jobs, as many as there are busy cells, are judged on the page.
- **Names (R9.11).** No station or host name may be in the staging summary, the production data or on the page. The Owner's names are
  not public, so what is checked is that no station, host or machine key of the data has a value and
  that no self-hosted runner name of the Nibfin job records appears. An unknown station name in other
  text would not be found. A name that is only part of an Issue title or a job's Repository is no leak.
- **No busy cell.** This is an exception to the rule that
  [an unexercised situation fails](#issue-fixture-kit-scenarioslibissue-kitts): e2e must not give the Owner's stations
  work (R8.29), so when no cell is busy while the scenario watches, it can pass, and its result says that
  the busy part was not seen. The result also says when jobs were seen but the page was not judged.
- A failure names the Repository, Issue number and title only of jobs of the R9.40 Repositories (nibfin-core,
  gh-nibfin, nibfin-e2e and nibfin-plugin).

## AI feedback on the MCP tools

The MCP scenarios judge whether the tools follow the rules, not whether a description misleads a new
user or two tools contradict each other. So a full run with real AI (`--all --real-ai`) also lets a real
Claude use the staging Worker's MCP tools and report what misled it (R8.48–R8.50). The report is for
the Owner only. Code: `src/mcp-trial/`, and `src/gate/mcp-feedback.ts` for the report.

**When.** On the Linux leg, after the last scenario and before the teardown. Rule or section runs,
retests, runs without real AI, the Windows leg and `--collaborator` do not start it, and `--list` does
not name it. It has a limit of its own of 12 minutes, so that with the 2 minutes to unwind and its
cleanups it stays within 15. It is skipped when the run was interrupted, the Cloudflare quota is used
up or less than 15 minutes are left before the work limit, and it gives a reason instead of feedback
when `E2E_APP_USER_TOKEN`, the Claude login, the image digest, the list of the account's repositories or
the Worker's `/mcp` is missing.

**How.** The harness starts a forwarder on `127.0.0.1` and the Claude CLI of the Nibfin image (by the
digest `init` pinned) in the container `nibfin-e2e-mcp-trial`, with the login volume, the user mapping
of a Job, host networking and a Podman `--timeout` of 13 minutes. The CLI has no built-in tool, only the
forwarder as MCP server, and no skills, connectors, artifacts server or memory files. If its `init`
event names another tool or server (`EndConversation`, which only ends the session, is allowed), it is
stopped. The tasks (`tasks.ts`) are in a user's words and name no tool: what needs me now, the state of
the execution sandbox and of one of its Issues, the stations, and a small piece of work planned up to
the preview of its Issues.

**Writes.** The forwarder adds the App user token, which the container never gets. It passes on a tool
call only when the tool has `readOnlyHint: true`, or has a `yes` or `confirm` input and the call sets
neither (or sets it to `false`); `import_proposal` with `part` is always refused. A refused call is
answered with a note that writes are off in this trial, and is never sent.

**Result.** The Linux result has `mcpFeedback`, either
`{ findings: [{ tool, problem, expected }], unfinished: [{ task, why }], omitted? }` or `{ reason }`:
at most 20 findings, 10 unfinished tasks and 600 characters a text, `omitted` counting what was cut.
Token patterns, the harness's secrets and the names of the account's other repositories are hidden.
Until the trial ends, checkpoints and interrupted results hold a reason. The final `report` shows it in
its `summary`, after the decision table, under "AI feedback on the MCP tools, for the Owner (does not
count for the gate)"; a malformed value reads as `missing: malformed` and leaves the result usable.
Coverage, the gate's verdict, exit codes, requests and the release check are the same with or without
it. Only a used-up Cloudflare quota still stops the run, as everywhere else.

## MCP scenarios

e2e calls the Nibfin MCP tools directly on the staging Worker's `/mcp`, with the test owner's App user
token or, for what the Worker serves without sign-in, without any credential, and judges only the data
the calls return (Proposal R14.27, R14.32, R8.15). The in-chat card UI, the Claude client and its
authorization flow are not tested.

**The client** (`createMcpClient`, `scenarios/lib/mcp.ts`) gives `initialize`, `listTools`, `callTool`
and, for one message (also with another Bearer), `post`. It sends one JSON-RPC 2.0 message per `POST /mcp`
(MCP Streamable HTTP, asking for protocol version `2025-06-18`):

- headers `Content-Type: application/json`, `Accept: application/json, text/event-stream`,
  `Authorization: Bearer <token>` and `User-Agent: nibfin-e2e`; after `initialize` also
  `MCP-Protocol-Version` and, when the server gave one, `Mcp-Session-Id`;
- a client made with a `null` token sends no `Authorization` header at all, unless `post` is given a
  Bearer;
- an answer's `WWW-Authenticate` header is returned when it has one;
- an answer that arrived but is not accepted (a status other than 200, a JSON-RPC error of a request
  other than `tools/call`, a refused notification) is thrown as `McpAnswerError`, which carries the
  answer, so a scenario can tell it from a failed or unreadable read;
- an answer as `application/json` or as `text/event-stream`;
- 60 s for each call, answer included; no redirect is followed; a URL that is not the bare origin of a
  `workers.dev` Worker is refused before anything is sent;
- every error about an answer names the call, the HTTP status (or why no response came) and the start
  of the answer, at most 200 characters;
- the token is never logged or sampled: it goes only into the header, and it is taken out of every
  error and returned value;
- a tool refusal and a JSON-RPC error of `tools/call` are returned for the scenario to judge.

**The credential** is `E2E_APP_USER_TOKEN`, [the owner's App user token](#the-owners-profile-and-app-user-token).
It does not expire, and the client sends it to the staging Worker only. The client makes no GitHub call.

**`mcp-auth`** (Linux, R14.27) reads only and needs no provisioning step:

- with the token, `initialize` and `tools/list` succeed, the list names `whoami` and `view_hosts`, and
  `whoami` reports the test account and an installation on it;
- a malformed Bearer and a random, well-formed `ghu_` token each get HTTP 401 (the body is not judged);
- `view_hosts` for `taco3064/nibfin-core`, whose owner `whoami` does not list among the token's
  installations, is refused with `NOT_INSTALLED` and shows no station, queue or record. This is the
  installation scope of R14.1 that R14.27 inherits. When the token does reach that account, the check
  is a precondition not reached.

Its reason always ends with a note that the expired-token half of R14.27 was not exercised, which is
not a pass of that half. While the Worker does not implement R14.27, the token gets 401: the scenario
fails under R14.27, quoting the status and the start of the answer, and the [gate](#gate) reports the
rule `waiting` while an open nibfin-core `scope` Issue lists it in its `Proposal rules:` line
(or its Shape's).

**`mcp-anonymous`** (Linux, R14.32) reads only and needs no provisioning step. It uses one client
without a token and one with the App user token. The signed-in one is initialized once, on first need;
it reads the tool list and the resources to compare with, and calls the unsupported method:

- without sign-in, `initialize`, `notifications/initialized`, `ping` and `tools/list` are answered;
- that `tools/list` names the same tools, with the same definitions, as the signed-in one. The card link
  `_meta.ui` is ignored: the Worker adds it only while it can read the in-chat view, so two correct
  reads can differ in it. When the lists differ only there, the reason says so;
- without sign-in, `docs_search` for `nibfin` returns results and `docs_read` of the first one (or of
  the website's root without one) returns page content. `mcp-docs-usage` judges what they say;
- without sign-in, `resources/list`, `resources/templates/list` and `resources/read` are answered, and
  their `resources`, `resourceTemplates` and `contents` arrays equal the signed-in ones. Only the first
  page is read. `resources/read` reads the first resource that `resources/list` named, or
  `ui://nibfin-e2e/none` when it named none, which still shows whether the method is open. Two answers
  that differ are read once more at once, and only a second difference counts: one failed fetch or a new
  publication of the view between the reads breaks no rule. When the signed-in `resources/read` is
  refused, its contents are not compared and the reason says so;
- the unsupported method `nibfin-e2e/unsupported` gets the JSON-RPC error `-32601` (method not found),
  without sign-in and with the App user token;
- without sign-in, `tools/call whoami` gets HTTP 401 with a `WWW-Authenticate` `Bearer` challenge whose
  `resource_metadata` is on the staging Worker's origin, at
  `/.well-known/oauth-protected-resource/mcp` or `/.well-known/oauth-protected-resource`, and that does
  not carry `error="invalid_token"`. The URL is not fetched and the body is not judged;
- with a random, well-formed `ghu_` token, `initialize`, `notifications/initialized`, `ping`,
  `tools/list`, `docs_search`, `docs_read`, the three resources methods and the unsupported method each
  get HTTP 401 (only the status is judged).

A verdict on R14.32 is recorded only when the answer shows the rule is broken:

- for an open call, a 401, a 403 or a JSON-RPC error (for `resources/read`, only `-32601`; another error
  is compared with the signed-in answer), or a resources answer that differs twice;
- for the unsupported method, a result or another JSON-RPC error, and without sign-in a 401 or 403;
- for a call that must be refused, any other 2xx or 4xx answer; for `whoami`, also a 401 without that
  challenge or marked `invalid_token`.

A 5xx, 408, 429 or redirect of a refused call, the JSON-RPC error `-32603` (also a used-up quota), no
response, an unreadable answer, a tool refusal or an unexpected result of a doc tool, a resources answer
without its array, and a signed-in answer that is needed but cannot be read or is refused with 401 or
403 are not judged, so the outcome has no `failedRules`. Its reason always ends with a note that the
expired-token part of R14.32 was not exercised. While the Worker refuses every request without a Bearer
and the other reads succeed, every failure is a verdict, and the [gate](#gate) reports the rule
`waiting` while an open nibfin-core `scope` Issue lists it in its `Proposal rules:` line (or its
Shape's).

**`mcp-status`** (Linux, R14.17, R14.19, R14.23, R14.37, R14.38, R14.39, R14.40) calls `view_person` and `view_repo` (for the execution
sandbox) and judges the data they return. It needs the `nibfin` step.

It files these fixture Issues, assigned to the test owner, and closes them as not planned at its end:

| Fixture | Labels | Expected `stage` | Needs the user |
|---|---|---|---|
| `none` | — | `null` | no (control) |
| `request` | `request`, `pause` | `scope` | not judged |
| `no-scope` | `shaped`, `delivered` | `null` | no (control) |
| `shape` | `scope`, `pause` | `shape` | no, paused |
| `deliver` | `scope`, `shaped`, `pause` | `deliver` | not judged |
| `done` | `scope`, `shaped`, `delivered`, `pause` | `done` | not judged |
| `pending` | `scope`, `pending` | `shape` | yes, `pending` |
| `failed` | `scope` | `shape` | yes, failed latest job |

It also files manual Issue fixtures without any label, so no Job starts for them, and makes native
Blocked by edges:

| Fixture | How it is made | Under `manualIssues` |
|---|---|---|
| `blocking` | plain body | listed: `openBlockers` 0, `blocking` 2, `ready` true |
| `sections` | the headings `What to do`, `Why a person` and `When done`; Blocked by `blocking` and `closed blocker` | listed: `openBlockers` 1, `blocking` 0, `ready` false |
| `closed blocker` | Blocked by `blocking`, then closed | absent |
| `deliver` (above) | also Blocked by `blocking` and `closed blocker` | absent |
| `none` (above) | neither waited for nor with the sections | absent |

Before the views, GitHub's own search, asked with `advanced_search=true` (without it `is:blocking` finds
nothing), is read every 15 s for up to 3 min until it returns `blocking` and `sections`.

`view_person` lists those with `scope` or `request`; it is read again every 15 s for up to 3 min until
they all appear, as GitHub's search may lag, together with the manual fixtures the search found.
`gh nibfin status --json` is read immediately before and after each view for the Worker's records of the
last 24 hours.

The `failed` fixture's `nibfin-script` fails every `shape-author` and `repair` run on the `scripted`
provider (R8.26), and is filed only when every Runner slot is on `scripted`. The scenario waits up to
30 min until it has stopped: open with `pending`, no job of it running or held, no queued or running job
of it in the Worker's job list on any host, its newest record (`gh nibfin status --json`), successful
`route` jobs left out, failed, and all of that still so 2 min later. Queued work of other Issues, commits and Repositories does not count. A
queue that cannot be read, or a job list that is missing or names fewer jobs than the Worker counts, is
not taken as no job of the fixture. A timeout's reason lists the fixture's remaining jobs apart from the
Worker's other work, naming no Repository but the sandboxes.

- **R14.17:** each answer is compatible with gh-nibfin's `schema/status.schema.json` (R5.47): every
  field the schema has keeps its definition; added fields are allowed; of the view's required fields only
  those that are not about the local machine are required (`repos`, `truncated`, `nibfinRepos`, or
  `repo`, `issues`, `permission`, `nibfinRepos`), and `status.Issue`'s all are. There is no top-level
  `host` or `latestImage` and no `memory` or `image` field at any depth. A refusal or JSON-RPC error of
  either tool, or a tool `tools/list` does not name, also fails this rule.
- **R14.23:** every Issue of both answers, not only the fixtures, has the `stage` its labels give,
  `runs: null` and no `runs…Error` field; each fixture has the stage of the table.
- **R14.19:** `summary.open` and `summary.stages` agree with the Issues returned, each `summary.issues`
  entry has its Issue's `stage` and `repair.state`, and the station (`summary.stations`) and queue
  (`health.worker.queue`) numbers, when returned, are non-negative integers with busy ≤ total and online ≤
  total stations. In both answers `summary.needs_you` counts the listed Issues labelled `pending` whose
  `repair.state` is not `repairing`, one whose pending state was not read (it has no `repair`) included, and
  `summary.paused` the other listed Issues labelled `pause`, so an Issue with both labels is in one count
  only: waiting, or paused while `repairing`. The `pause` fixture has `pause: true` and `pending: false`; the `pending` one has `pending: true` outside
  `repairing`; the `failed` one has a failed newest job agreeing with the Worker record and `latestRun`
  `failed`; the controls have neither label and no failed `latestRun`.
- **R14.37:** in both answers, `summary.repeated` is an array naming exactly the listed Issues, not only
  the fixtures, without `delivered` whose Worker records hold at least two `deliver` jobs with the result
  `success`. Each entry has its `repo` and `number`, that count as `delivers`, the Issue's `url` and the
  newest of those records' end time, compared by the whole second, as `lastDeliverEndedAt`; the order is not
  judged. The scenario makes no Issue go through Deliver twice, so the list is usually empty.
- **R14.38:** `view_person` lists `blocking` and `sections` once each under `manualIssues`, with GitHub's
  title and URL and the counts of the table, and none of the other fixtures. No entry has `scope`,
  `request` or `delivered`; every `ready` is true exactly without open blockers, `pending` and `pause`; no
  ready entry follows one that is not; and no listed manual Issue is also under `repos` or in
  `summary.issues`. An absent `manualIssues`, or `null` without `manualIssuesError`, fails.
- **R14.39:** in both answers, every listed Issue has a `summary.issues` entry whose `nextJob` fits the
  answer's `liveJobs`: `running` when a job of it runs; otherwise `queued` when its first one waits for
  `NEXT_EVENT` and `waiting` for any other code; and `null` without one or with `jobsError`.
- **R14.40:** in both answers, each Issue has at most one entry under `jobs`, which matches the newest
  Worker record of it, `route` jobs with the result `success` left out, by stage, result and end second
  (any of those sharing that second); none is shown without such a record, also when only successful
  `route` records exist, or missing with one. R14.37 still counts all records. In `view_person`, every `blockedBy` entry is `OPEN`, and
  `deliver`'s names only `blocking`.

An answer that agrees with the records read before or after it is right for R14.37 and R14.40. A difference
is a failure only when both reads hold the same records of that Issue. Issues of another owner, whose records
this station cannot read, are not compared with them; a note counts them, and the other checks still apply.

A check is a precondition not reached, never a pass, when the slots are not all on `scripted` or the
`failed` fixture does not stop in time; when a fixture is closed or relabelled during the run, or a manual
fixture's open counts are no longer as set up (or `closed blocker` is still open); when a manual fixture could not be filed or an edge not made;
when GitHub's search does not return a manual fixture in time (its absence is then not judged); when
`manualIssues` is `null` with `manualIssuesError`, or a fixture is missing while `manualIssuesTruncated` is
true; when a fixture is missing from a list that says it is `truncated` or has an `issuesError`; when the
`pending` state or the jobs were not read; when the sandbox owner's records were not read, or changed around
a view while the answer disagrees; and when the schema cannot be read. A fixture missing from a whole list
is a failure.

The `view_person` sample keeps only the sandboxes' `manualIssues` entries.

A reason of a run that reached the views ends with notes: the admin/member scope difference of
R14.17 is not exercised (the gate has only the test account, R8.32); the card UI and its five-Issue
cap are not judged (R8.15); and, when no listed Issue had a running or queued job, only the "no next job"
case of R14.39 was exercised. While the Worker does not implement R14.27, `initialize` gets 401: the
scenario is a precondition not reached, quoting the status, and writes nothing.

**`mcp-hosts`** (Linux, R14.21, R14.22) calls `view_hosts` for the sandboxes' account and judges the data
it returns. It needs the `nibfin` step.

It runs three fixture Jobs in the execution sandbox on the `scripted` provider (R8.26), and closes their
Issues as not planned:

| Fixture | How it is made | Record of its `shape` Job | Issue at the views |
|---|---|---|---|
| failed | a `scope` Issue whose script fails `shape-author` with `AGENT_RUN_FAILED`; `pause` once the failure is recorded | a failure code | open |
| success | a hold of 90 s (`startHold`, `finishHold`), which leaves it paused | `success` | open |
| stopped | a hold whose Issue is closed while it runs (`closeWhileRunning`, `stoppedRecord`) | `ISSUE_CLOSED` | closed, not planned |

It then waits until no fixture job runs or is held, the Worker's job list names no queued or running job
of a fixture on any host and no new fixture record appears for 1 min; other work does not count, and an
unreadable queue or an incomplete list is judged as for `mcp-status`. After 10 min without that it closes
the failed fixture, waits up to 5 min more, and ends its reason with a note naming what remained; that
fixture is then expected closed. A timeout without a failed fixture to close is noted too.

The views are called unfiltered, with each filter (`repo`, `jobStage`, each result class, the failed
fixture's code, and repository, stage and result for each fixture) and unfiltered again. When the
`summary` of the two unfiltered answers differs, all are read again, up to 3 times.

- **R14.22:** the answer has `hosts`, `jobs`, `queue.queued`, `queue.running`, `recordsTotal` and `repos`
  with the sandbox among them; `recent` holds the newest 20 records (or all); `records` is newest first,
  50 with a `next` cursor or all without one; without filters no record is a `success`, and with filters
  every record matches them; the `summary` does not change under filters; every record of an Issue has
  its `issueUrl`. The first list with a `next` cursor is followed to its end, and the pages must be in
  order and hold `recordsTotal` records.
- **R14.21:** `summary` counts `success`, `failed` and `ISSUE_CLOSED` apart, and each count is the
  `recordsTotal` of its filter (the unfiltered total is `failed` + `ISSUE_CLOSED`); every record of an
  Issue has `issueState` `open`, or `closed` with `issueStateReason`, or else `issueStateError`.
- **Fixtures:** each is listed where its result belongs (the success one not in an unfiltered list, the
  stopped one not under `failed`), with the state and close reason that GitHub's REST API reads for its
  Issue right after the views.

A check is a precondition not reached, never a pass, when the slots are not all on `scripted` (the
existing records are still judged) or a fixture could not be set up; when the `summary` changed on every
try (the filtered summaries and totals are then not compared); when the registered Repositories or a
fixture's Issue state could not be read; and when someone else changed a fixture Issue's state. A
reason ends with a note when no list had a second page, so the cursor was not followed, and when every
Issue state was read, so the unread mark was not exercised.

The cursor walk is tried up to 3 times, until the unfiltered `summary` read after it equals the one on
the first page of the walked list; a retry reads that first page again. When the `summary` changed
during every walk, the walked count is not compared with `recordsTotal`: this is not a precondition not
reached, and the reason ends with a note naming the paged call, the number of walks and the summaries
before and after the last walk. A page-order or cursor problem is an R14.22 failure on the walk that
shows it.

Names of the account's other repositories are hidden in reasons and samples. While the Worker does not
implement R14.27, `initialize` gets 401: the scenario is a precondition not reached and writes nothing.

**`mcp-issue-card`** (Linux, R14.20, R14.41) judges the data behind the MCP App's Issue card and the answer it
writes. As the card does, it reads `view_repo` for the execution sandbox and answers a waiting choice
through `exclusion`: a preview with `option` or `reply`, then the same with the preview's `ref` and
`yes: true`. The `answer` tool is not used: it refuses an Issue that has an exclusion record, which a
waiting choice always has. It needs the `nibfin` step and, before any write, a session whose `tools/list`
names both tools and every Runner slot on `scripted`.

It files these fixtures, assigned to the test owner, and closes them as not planned:

| Fixture | How it is made |
|---|---|
| blocker-open, blocker-closed | no labels, so no Job runs; the second is closed |
| blocked | `scope` and `pause`, with a `blocked_by` edge to each blocker |
| choose-option, choose-words | the [product-decision fixture](#dashboard-and-site-scenarios) of `dashboard-resolution` (`decisionFixture`, `decisionBody`, `awaitDecisionStop`), each with its own title and code file, waited for until its record is finished (`awaitRecord`) |
| auto | the same fixture with its scripted repair held 20 min, filed after the two records are finished, so it stays 自動排除中 |

- **The card's data:** `view_repo` gives each fixture (the blockers apart) GitHub's title and URL and the
  stage its labels give. Every Issue's `openBlockers` is the count of `OPEN` entries in its `blockedBy`,
  and the blocked fixture's is 1 with both blockers listed. The two choices and the auto fixture have
  their `jobs` newest first, the newest one equal to the Worker's newest record
  (`gh nibfin status --json`), `route` jobs with the result `success` left out, and none when only those
  exist; the held repair is in `liveJobs` with `latestRun` `running`.
- **The options:** `view_repo` (`repair.state` `choose`, with the record's URL) and the `exclusion` read
  (with a `ref` and `can_answer`) list the two scripted options with only the first
  recommended.
- **The state names (R14.41):** the `exclusion` read's `state` is the name `view_repo` uses:
  `choose` for a waiting choice and `repairing` for the auto fixture.
- **自動排除中:** shown as `repairing` with its reason and no options. An answer is refused with
  `NOT_WAITING_FOR_CHOICE` and writes nothing. The fixture is then closed, which stops its held Job.
- **The answers:** one choice is answered with the recommended option, the other in words unique to the
  run. A preview writes nothing and shows the decision comment and the removal of `pending`. After the
  confirm, GitHub has that comment by the test owner and no `pending`, and the tool's `read_back` agrees.
  Each answered fixture is then paused.

A check is a precondition not reached, never a pass, when the slots are not all on `scripted`; when a
`blocked_by` edge does not read back; when a choice does not reach a finished record with options; when
the auto fixture is not seen in 自動排除中, or its record finishes early; when the Worker's records or the
running jobs were not read or changed around the view; and when someone else changed a fixture. A reason
of a run that reached the views ends with two notes: 需要你處理 is not exercised (its content-only display
shares the refusal above, and its fixture needs an invalid `.nibfin/settings.json` on `main`), and the
refusal below write access (R9.56) is not exercised (R8.32). It also names any fixture job still running
5 min after the fixtures were closed. While the Worker does not implement R14.27, `initialize` gets 401:
the scenario is a precondition not reached and writes nothing.

**`mcp-operations`** (Linux, R14.3) judges the tools for the `gh nibfin` commands and Dashboard
operations. It needs the `nibfin` step. It reads `tools/list` before any write; each operation needs its
tools:

| Operation | Tools |
|---|---|
| the three status views | `view_person`, `view_repo`, `view_hosts` |
| `init` | `init` |
| `setup`'s install link | `setup` |
| station list, code and revoke | `stations`, `station_code`, `station_revoke` |
| `pause` / `resume` | `pause`, `resume` |
| exclusion | `exclusion` |
| answering `pending` | `answer` |
| opening `request` | `request` |
| publishing planned Issues (R14.18) | `publish_plan`, `publish_apply` |
| Proposal read, search, edit, export, versions and import | `proposal_read`, `proposal_search`, `proposal_edit`, `proposal_export`, `proposal_versions`, `import_proposal` |
| doc tools (R14.24) | `docs_search`, `docs_read` |
| token usage | `usage_summary`, `issue_usage` |
| delivery trend (R14.28) | `view_delivered` |

`pause` and `resume` must take no `confirm` or `yes` argument, and `request` must take `confirm`.

It files three fixtures in the execution sandbox and closes them as not planned. None has `scope` or
`request` when filed, and the one that gets `request` keeps `pause`, so no Job runs:

| Fixture | Labels when filed |
|---|---|
| pause-a | none |
| pause-b | `pause`, `pending` |
| request | `pause`, no Assignee |

- **`pause` and `resume`:** one `pause` call on pause-a adds `pause`; one `resume` call on both removes
  `pause` and `pending`. Each applies without a preview or a confirmation, and the answer's `paused` and
  `pending` agree with the labels GitHub then reads.
- **The changing tool** is `request`: its change stays in the sandbox and goes away by closing an Issue.
  It is called with the title GitHub returned for the request fixture, so it takes that open Issue of
  the user's instead of filing one. Without `confirm` the preview names the fixture, the `request` label
  and the Assignee it would add, and nothing changes. The confirm is sent only when the preview reuses
  the fixture, which is still open with `pause`. It adds `request` and the test owner, answers
  `existing: true`, and its read-back agrees with GitHub. Should the confirm take another Issue (the
  fixture was closed just before it), that Issue is paused and closed at once, and the run fails.

A check is a precondition not reached, never a pass: when `tools/list` lacks `pause`, `resume` or
`request` (the list itself then fails), when someone else changed a fixture, when a GitHub read fails,
and when the preview offers a new Issue or another one. A run that opened the session ends with three
notes: a new `request` Issue is not filed (it would start Scope, R3.2); no tool is checked for R14.30
or R14.31, for which nibfin-core names none yet; and each other tool's own behaviour belongs to its own
scenario. While the Worker does not implement R14.27, `initialize` gets 401: the scenario is a
precondition not reached and writes nothing.

**`mcp-planning`** (Linux, R14.18) judges what the server owns of planning in a chat. It needs the
`nibfin` step. It reads `tools/list` before any write, which must mark `scope_guide`, `repo_tree`,
`repo_read`, `code_search`, `issue_search` and `publish_plan` `readOnlyHint: true` and `publish_apply`
`false`.

- **The guide:** `scope_guide` has non-empty `scope_skill`, `shape_investigation`, `writing_rules` and
  `chat_steps`. When `build` is a commit, the first is `skills/scope/SKILL.md` of nibfin-core at that
  commit exactly, and the second the lines of its `skills/shape/SKILL.md` from
  `## Investigation for Scope` up to the next `## ` heading. Only `build` and the four lengths are
  sampled.
- **The valid manifest** has a manual Issue `a` and an automatic Issue `b` blocked by it, both in the
  execution sandbox and assigned to the test owner, under the plan id `e2e-mcp-planning-<tag>`. `b`'s
  `## Outcome and ownership` has the line `Proposal rules: none` (R3.74); the manual `a` has no such
  line. `b` gets `scope` but stays blocked by the open `a`, so no Job starts.

Each refusal is one `publish_plan` call on a manifest with one fault, which must answer `refused` with
the code of that fault naming the culprit, and with no other check code (`PLAN_LOOKUP_INCOMPLETE` is
never one by itself):

| Case | Change from the valid manifest | Code |
|---|---|---|
| sections | `b` without `## Estimate and disclosure` | `SECTION_MISSING` |
| assignee | `b` assigned to `octocat` | `NOT_ASSIGNABLE` |
| repository | `a` in an unregistered repository | `REPO_NOT_REGISTERED` |
| cycle | `a` also blocked by `b` | `CYCLE` |
| blocker | `b` also blocked by a paused fixture Issue (`hold`) | `BLOCKER_NOT_IN_DELIVERY` |
| duplicate | after publication, a new plan with only `a`'s title | `PLAN_CONFLICT` |

The unregistered repository is the first of the owner's own (`GET /user/repos?affiliation=owner`) that
is not archived, has Issues, can be pushed to, is no sandbox and is not among `view_hosts`'s `repos`.
The duplicate case requires `PLAN_CONFLICT`, which the Worker finds by listing the owner's Issues, and
tolerates `DUPLICATE_ISSUE` beside it, which needs GitHub's search to have indexed `a`. Names of the
owner's repositories other than the sandboxes are hidden in reasons and samples.

- **Publication:** the preview lists `a` before `b` and the steps to create both, add the edge and add
  `scope` to `b`, and writes nothing. `publish_apply` is called again while it answers `partial`, at most
  4 more times. GitHub then has both Issues open with the planned titles, bodies (`{{a}}` replaced, the
  last line `Plan: <id>`), the owner as Assignee, `scope` on `b` only, and `b` Blocked by `a`.
- **Rerun:** `publish_plan` answers the same hash and URLs with nothing left, `publish_apply` answers
  `published` with those URLs, `a` gets no `scope`, and GitHub lists one Issue per title with the plan
  line.

`hold` and the published Issues are closed as not planned, `b` before `a`. A deferred sweep also closes
every open Issue of the owner whose plan line names this run, as a failed publication may not name what
it created.

A check is a precondition not reached, never a pass, when its tool is not listed; when the Worker's
`build` is no commit or nibfin-core cannot be read there (the exact guide comparison); when no
unregistered writable repository exists, `view_hosts` cannot tell the registered ones, or the Worker
answers `REPO_WRITE_REQUIRED` for the chosen one; when `octocat` can be assigned; when a GitHub read
fails; when an Issue already has a planned title; when the plan was not published (the read-back, rerun
and duplicate); and when someone else changed a fixture. A reason of a run that opened the session ends
with notes: the model's Plan, `PLAN_READY` and the client's confirmation are not judged; a publication
failing part-way is not exercised (unless an answer was `partial`); and the read tools' own answers are
not judged. While the Worker does not implement R14.27, `initialize` gets 401: the scenario is a
precondition not reached and writes nothing.

**`mcp-docs-usage`** (Linux, R14.24, R14.25) judges the doc tools and the token usage tools. It needs
the `nibfin` step. It reads `tools/list` before any write, which must mark `docs_search`, `docs_read`,
`usage_summary` and `issue_usage` `readOnlyHint: true`.

- **The query word** comes from the public `llms-full.txt`
  (`https://nibfin.com/llms-full.txt`, read without a credential): a word of an
  anchored section heading that the file holds nowhere but on that heading's line. The Worker scores a
  section by the word's hits in it and by the word in its page title and heading, so only that section
  can score. Without such a word, the first heading's rarest one is searched and the exact first result
  is not reached.
- **Docs:** `docs_search` answers 1 to 8 results, each with a title, URL, excerpt and a heading or
  `null`, mapping to a page and heading of the file; the word's own section is the first and only one.
  `docs_read` of that page returns the file's text line for line, with agreeing line counts. While a
  comparison differs, both calls and the file are read again every 30 s for up to 6 min, as the Worker
  keeps its copy of the file for 300 s.
- **The forged comment:** it files one paused fixture without `scope`, so no Job runs, and the test owner
  posts on it a comment in Core's usage format with a model unique to the run. It is not the App bot's,
  so it must be counted nowhere (R4.60).
- **The counted fixture:** unless a Runner slot is not on `scripted` (then none is filed), it files a
  second fixture with `scope`, assigned to the test owner, before the docs are compared. Its script makes
  the Shape Author answer blocked and the repair agent fail, so no AI runs and the Job stops by itself after
  Core wrote its usage comment with zero tokens. Before the summary, the scenario reads the fixture's
  comments every 15 s for up to 8 min after filing, until a usage-marked comment shows.
- **Periods:** `usage_summary` refuses 7 days and 1 s with `INVALID_ARGUMENT`, and answers exactly 7 days
  with the documented fields, token counts only. An incomplete answer is followed by its cursor, at most
  3 times. Neither the forged model nor the fixture appears in it.
- **One Issue:** `issue_usage` for the fixture answers state `OPEN`, `usage: null`, `delivered: null` and
  lists the forged comment under `skipped.other_author`. `issue_usage` for the first of `top_tokens`
  returns usage whose total matches the summary's. When Core's usage comment was seen and every followed
  answer is complete yet counts no Issue, that is a failure of R14.25.

The fixture is closed as not planned. A check is a precondition not reached, never a pass, when its tool
is not listed; when the public file cannot be read or the Worker's results lie off the public site (the
fields are still judged); when no heading word is unique to its line; when the forged comment cannot be
written or someone else changed the fixture; when the counted fixture was not filed (slots not all `scripted`, or the filing failed), was closed by
someone, or got no usage comment within 8 min of filing; when the summary stayed incomplete and named no
Issue; or when a Job updated the counted Issue's usage comment in between. A reason of a run that opened the session ends with notes: the
guidance to the model is not judged (R14.26), and the over-limit cursor is not exercised, as no
deterministic trigger exists (unless a summary was incomplete). While the Worker does not implement
R14.27, `initialize` gets 401: the scenario is a precondition not reached and writes nothing.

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
   outcome as `precondition not reached`, so they never count as a pass. `withNote` appends a
   `; note: <text>` to a reason and keeps the status, for the few rules that are
   [not exercised in a passing scenario](#issue-fixture-kit-scenarioslibissue-kitts).

2. Import it in `scenarios/index.ts` and add it to the list `createScenarios`
   returns and its id to `OTHER_IDS` (a scenario that needs the host's processes takes the
   `HostServices`),
   or list it directly in `src/registry.ts`, as the installation and management,
   Dashboard and site scenarios are. Registry order is run
   order. Set `concurrent: true` to let a scenario overlap its neighbours: each
   run of consecutive concurrent scenarios starts together and is awaited
   together, and every other scenario runs alone.
3. List its id under each of its rules in `coverage-map.json`.

A failed outcome's `failedRules` lets a waiting rule hold back its request (Proposal R8.20), so
record as a verdict only what shows the product broke that one rule. When the check could not be
made (a caught error, a failed read, a situation that did not happen, a precondition, time),
record it as not judged: `check.unjudged(rule, problem)` or a fourth `true` to `check.that`
(`Check`, `check.ts`), a fifth `true` to `hold` (`Checks`, `checks.ts`), or `notExercised` and
`runState` (`Checks`, `analysis.ts`). When in doubt, use not judged: the failure is then filed. A
failure tied to no single rule, a thrown error and an outcome built without `failedRules` are
filed too.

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
  settings, such as `withModel`, `withJobMemory` and `withImage`. Call it inside `withRestoredSettings(host, body)`,
  which puts `providers` and `jobMemory` back after the body however it ends. It writes them and
  issues the restart before it waits for anything, so a scenario that was cut off restores them too.
  A change of the image also needs the quadlet, so `host-image.ts` makes it inside `withRestoredHost`,
  which puts back the whole settings file, the quadlet and the running image.
- `slotsToClaude(host, keepScripted)` (`runner-env.ts`) moves the slots in the settings file to
  `claude`, all but `keepScripted` of them, without a restart.
- The helpers that read GitHub runner registrations or per-slot services serve only scenarios not yet
  rewritten for nibfin-host.
- `readWorkerLive` (`worker-live.ts`) reads the Worker's public `GET /live` once and returns how many
  hosts are online and registered. It sends no credential, refuses any URL but the bare origin of a
  `workers.dev` Worker or the production Worker `https://mcp.nibfin.com` and follows no redirect. After `runner remove` has revoked the host key, status can no
  longer read the Worker's hosts; the registered count is then the independent read.
  `readLiveBuild` makes the same call and returns the commit the Worker was built from;
  `readLiveSummary` returns the call, the start of the answer, the build and the whole JSON object, which
  `live-page` reads the staging station summary from.
- `createMcpClient` (`mcp.ts`) calls the staging Worker's `/mcp` with the App user token or without
  any credential; see [MCP scenarios](#mcp-scenarios).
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
  It also gives the Worker's count of queued jobs and the status read itself, whose Worker job list
  `issue-queue.ts` uses to tell the jobs of the fixture Issues from the Worker's other work.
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
  nibfin-host's jobs, slots and Worker link and the Worker's queue and job records in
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
  "not exercised", never `passed`. The exceptions are situations the gate cannot make:
  - the busy cell of [`live-page`](#what-live-page-judges-about-stations);
  - R5.36's install link in [`init-settings`](#the-init-settings-scenario), because the gate cannot
    uninstall the staging App.

  The last one ends its reason with `; note: <text>` (`withNote`, `scenarios/lib/check.ts`) and
  passes when everything else passes.

### The `status-views` scenario

`status-views` reads `gh nibfin status` and `gh nibfin status -R <execution sandbox>`, each as JSON
and as text, and compares them with what else shows the same facts:

| Rule | Compared with |
| --- | --- |
| R5.42 | Both sandboxes on GitHub and nibfin-host's `settings.json` before and after the calls. A change while a sandbox job overlapped is measured again, up to three times. [Held jobs of deleted Issues](#held-jobs-of-deleted-issues) are no overlap |
| R5.43 | `settings.json`, `systemctl --user is-active` and `nibfin host status` on the host; in the text output the `station:` line must show the JSON's concurrent job count and busy count |
| R5.44 | The fixture's blockers, the Worker's record of its `route` job and that container's exit code in Podman's event log |
| R5.46 | The Worker's registrations in the same output, and `GET /repos/{owner}/{repo}` with the same login |
| R5.49 | The fixture Issues, and the newest of the Worker's records of the Repository |
| R5.50 | The sandboxes, registered without a Nibfin workflow file, and a public Repository that is not registered, chosen at run time: one of their owner, or, when the owner has none, `octocat/git-consortium` of another owner |
| R5.90 | With nibfin-host, `nibfin.source` is `host`, every listed Worker is the one in `settings.json`, the owner's installation is among them and its job records are read. Without one, only data that needs no station key, and the guide to `station add` |
| R5.93 | The commit the Worker reports on `GET /live`, read before and after `status -R` as JSON and as text: `nibfin.build` is one of the two, and the text's Worker line shows it |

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

### The `issue-closed-run` scenario

`issue-closed-run` (`scenarios/dashboard/issue-closed.ts`, Linux) checks that `gh nibfin status` and the
Dashboard show a run that stopped because its Issue was closed as the neutral 「已停止：Issue 已關閉」
(or an English text that says it stopped and the Issue closed), without failure colour or wording and
outside the failure count (R9.76).

**How the run is made, without a real AI.** A hold (`scenarios/lib/hold.ts`) of 240 s opens a fixture
Issue on the execution sandbox whose `scripted` Shape only waits, and adds `pause`. While that job runs
the harness closes the Issue, opens the Dashboard, waits for the job to end and reads the Worker's record
of it. After the light it opens the Issue again (`pause` stays, so no stage starts) to read the views that
list open Issues, and closes it at the end, also when the scenario is cut off.

**Not a verdict.** `precondition not reached`, naming what was read, when a slot is not on `scripted`
(nothing is written then), the job no longer ran after the close, or the Worker's record of it is missing
or has another result than `ISSUE_CLOSED`. A product that does not yet record `ISSUE_CLOSED` for this run
ends here.

**What is judged.**

- `gh nibfin status -R <execution>`: the `shape` job line under the Issue, and the `last job:` line when it
  names this run. A bare `ISSUE_CLOSED` does not show the run as stopped.
- The person view: the bar of the Issue's run strip and the row of its run list, in wording and in colour.
  The colours of their text, background and borders must not equal the one the page's "Run colors" list
  gives to "Failed".
- The Runs tile: its failed count is not above the number of real failures in the listed Issues' run lists.
  A lower count is left to `dashboard-views`.
- The repo view's Nibfin run light, only while `status` and the Dashboard's own read still give this job
  as the latest one. Closing the Issue and adding `pause` queue `route` jobs behind the held job, and their
  record soon takes that place, so the light is often not exercised; the reason then says so in a note,
  without failing.

A line, bar, row, count or "Failed" colour that is missing is `precondition not reached` for that part;
problems found in the other parts are still reported.

### The `config-rejections` scenario

`config-rejections` (Linux) checks what happens to the settings files the user writes, `.nibfin/settings.json` and
`.nibfin/Containerfile`. Each case writes
its files to the execution sandbox's default branch, opens a fixture Issue and judges what the Job
that read them leaves on it. It goes on as soon as the Issue shows a rejection that can be paired
with a Job, whether or not an agent-stage Job starts, and otherwise after the first agent Job.

Every case but four must be rejected: the Issue gets `pending`, Nibfin's pending comment names the
rejected item, and no agent runs.

| Rule | Rejected |
| --- | --- |
| R7.1 | top-level `provider`, `token`, `workflow` and `scripts` keys |
| R7.2 | a JSON syntax error |
| R7.2 | only the old root `.nibfin.json`, with no `.nibfin/settings.json`: its comment must name both paths, the old file and where to move it |
| R7.4 | the removed `allowedDomains` |
| R7.5 | a wrong role name under `skills` |
| R7.7 | a skill path outside the workspace, a symlink escape, a missing file |
| R7.10 | the removed `writerBackend` |
| R7.13 | an unknown provider or item under `models` |
| R7.15 | a `verify` stage's `timeoutMinutes` that is not a positive integer (`0`) |
| R7.18 | a `.nibfin/Containerfile` with `COPY`; with a second `FROM` (a multi-stage build); with `RUN --mount`; with an `ENV` other than `JAVA_HOME`, `RUSTUP_HOME`, `CARGO_HOME`, `GOPATH` or `PATH`; over 64 KiB |
| R7.23 | `checks` that is not an array of command strings (a single string) |

Each Containerfile case is valid except for the one thing under test. R7.18 sets no wording, so the
comment must name only `.nibfin/Containerfile` and the instruction it breaks (`COPY`, `FROM`, `RUN` or
`ENV`; for the oversize file, only the path), never Core's exact sentence.

At most as many cases run at once as there are Owner Runners, and the next case is written only after
the previous attempt's rejection was attributed, its wait for one ended or the attempt ended. A case
is judged on the Job whose checked-out commit that case wrote, whichever case's Issue started it. A
Job whose container has no git workspace (a light stage) is paired with main's only case commit not
yet paired, which holds because the next case is written only after the previous attempt paired. A
Job that ran no container at all is paired the same way: nibfin-host rejects an invalid Containerfile
before it starts any container, so there is no commit to read. Such a job is recognised when the
pending comment names a job that `gh nibfin status --json` no longer lists and whose container the
scenario never saw; the attempt's own commit is then used while it is still main's last written case
commit, and the check detail says so. A failed status read is logged and pairs nothing; the next
re-read tries again. A Job that cannot be paired this way is retried, up to three attempts, and then reported as
`run state`, not as a failure of a rule.

**The `verify` accepted case** is one of the exceptions R7.1 names (R7.15); the Containerfile accepted case (R7.18) follows it. It declares:

```json
{ "waitForCi": true, "verify": { "test": { "workflow": "ci.yml" }, "e2e": { "run": "npm test" } } }
```

With `waitForCi: true`, `verify` has no effect (R7.16), so no verification line runs in the sandbox.
It passes, under R7.1 and R7.15, when the Issue has no `pending`, no pending comment names `verify`,
`workflow` or `run`, and an agent ran (`shaped` or a Shape comment). The Issue opened for it gets
`pause` as soon as its agent Job starts, so the Shape finishes (R4.12) and no later stage follows. The
verification line itself is not tested (R3.61–R3.68, R8.15).

**The accepted Containerfile case** writes `FROM nibfin` and `RUN true` (R7.1, R7.18). It passes, under both
rules, on the same terms: no `pending`, no rejection comment names `.nibfin/Containerfile`, `FROM` or
`RUN`, and an agent ran. Its Job builds a project environment, which can take a while (R7.19); the build,
its cache, the environment inside the Job, image equality and build failure are not tested (R7.19–R7.22,
R8.15). So two outcomes are `run state`, not an R7.18 failure: the agent bound passes while nibfin-host
still lists a job of the Issue that never had a container, and the Job stops with
`STAGE_IMAGE_BUILD_FAILED`.

**The accepted `checks` case** declares `{ "checks": ["true", "echo ok"] }`, one of the exceptions R7.1 names (R7.23).
It passes, under R7.1 and R7.23, on the same terms as the other accepted cases: no `pending`, no
rejection comment names `.nibfin/settings.json` or `checks`, and an agent ran. Its Issue is paused at
its agent Job, so no later stage follows. The rejected `checks` case's comment must name only
`.nibfin/settings.json` and `checks`, never Core's exact sentence. The commands running, their
exit-code result and the pre-merge rerun are not tested (R3.59, R8.15).

**The accepted `timeoutMinutes` case** adds a wait limit to each `verify` stage (R7.15):

```json
{ "waitForCi": true, "verify": { "test": { "workflow": "ci.yml", "timeoutMinutes": 1 }, "e2e": { "run": "npm test", "timeoutMinutes": 30 } } }
```

`waitForCi: true` is there for the same reason as in the `verify` case: `verify` has no effect (R7.16),
so no verification line runs in the sandbox. The case is judged under R7.15 only. It passes when the
Issue has no `pending`, no rejection comment names `.nibfin/settings.json` or `timeoutMinutes`, and an
agent ran. Its Issue is paused at its agent Job. The rejected `timeoutMinutes` case's comment must name
only `.nibfin/settings.json` and `timeoutMinutes`, never an exact sentence. A product that does not know
the key rejects that file too, so the rejected case shows that the value is validated only when the
accepted case passes as well. The wait limit taking effect, its 15-minute default, the cancellation and
the rerun are not tested here (R3.78, R3.79, R8.15).

### The `offline-requeue-setting` scenario

`offline-requeue-setting` checks what a user sees of `offlineRequeueMinutes` in `.nibfin/settings.json`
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

### The `init-settings` scenario

`init-settings` (`scenarios/management/init-settings.ts`, Linux) reruns `gh nibfin init --yes` on the
execution sandbox. Each of these runs must exit 0 and mention no Cloudflare (Proposal R5.36), and the
scenario installs no station.

The install link of R5.36, which `init` prints when the App does not cover the Repository, is not
exercised: the gate cannot uninstall the staging App. When the owner's installation covers both
sandboxes, the reason ends with a note that says so. A sandbox it does not cover is `run state`,
because the provisioning `init` required it, and there is no note.

GitHub can read old values for a while after a write. After the scenario drifts the settings, it
therefore reads them back for up to 30 s, every 3 s, and runs `init` only once
`allow_squash_merge`, `allow_merge_commit`, `delete_branch_on_merge` and
`pull_request_creation_policy` all read as seeded. When they never do, the failure names the settings
that differ, what GitHub answered to the write, and the time and values of each read. It is a failed
setup, not a verdict on `init`. After every step the restore writes `init`'s settings without reading
them first and reads them back for the same window; settings that do not read back are named with the
other leftovers.

`init-settings` covers the part of R4.3 that users operate: `gh nibfin init` creates the `pending` label. The part where
Nibfin Plus adds `pending` to a request it opens while waiting for a person's decision, and gives the reason in the body,
is not tested by e2e: it is plugin behaviour and not part of the product (Proposal R4.3, R13.1).
The coverage map has no field for partial coverage, so this is recorded here.

### The `runner-add-setup` scenario

The scenario id stays; it judges `station add` (Proposal R5.103), the first command of the `nibfin` step.

- R5.25: the step ran `station add`, `init --yes` and `init -R <peer>` in that order, each exiting 0.
- R5.26: `station add claude --jobs <N>` printed `jobs: <N>` and `jobsAuto: false`, and `status` reports `N`
  fixed concurrent jobs. `--jobs 0` and `--jobs 65` are refused as `invalid_argument` naming `--jobs`.
  R5.103: `station add --help` lists `--jobs`, `--memory`, `--dedicated`, `--verification-jobs` and
  `--code`, and `--memory` with `--dedicated` is refused. A refused command leaves the station's job count,
  automatic flag and providers as they were.
- R5.27: `station add claude --yes` with no Podman on `PATH` fails naming Podman and changes nothing.
- R5.28 (Linux): `/etc/systemd/system` is unchanged, and `status --json` reports `host.memory.budget` as the
  `nibfin.slice` with the R6.2 default limit (total memory less max(4 GiB, 25%), within one 4 KiB page);
  `systemctl --user show nibfin.slice` gives the same `MemoryMax`. A budget of another kind (the memory
  controller is not delegated to the user manager) is reported as a not-reached entry, never as a pass.
  `--dedicated` is not exercised.
- R5.79 (Linux, last): when the station and the owner's Worker are idle and the budget is a slice or dedicated,
  it runs
  `station add claude --jobs auto --yes` and judges that `status` reports `jobsAuto` and
  `floor(limit / 2 GiB) - verification positions` concurrent jobs, from 1 to 64. The command gives the station
  `claude` beside `scripted`, so whatever the run did the scenario then runs `station add claude --jobs <N>`,
  writes the `scripted` provider and restarts nibfin-host (all issued before any wait), and waits until the
  station again has `N` fixed jobs on `scripted` alone. A step that fails fails the scenario as run state, with the
  R5.79 result kept in the reason.
  Before that, it re-reads `status --json` every 10 s for up to 15 minutes until the station has no job and no
  busy place and the owner's Worker has nothing queued or running; the first read that finds it busy is logged.
  Work that cannot run on this station does not count, and the check then runs without waiting for it:
  - a Worker job running on a host other than this machine's nibfin-host that is offline (`HOST_OFFLINE`);
  - a job this station holds for a sandbox Issue GitHub answers 410 for, and the Worker's entry for it (see
    [Held jobs of deleted Issues](#held-jobs-of-deleted-issues));
  - a job queued (`EARLIER_JOB`) behind one of these, of the same Issue, commit or verification line.

  The log names each job left out with its state, stage, Repository with Issue or commit, host and why. No
  host is revoked and no job is changed. Anything else still blocks, also one job beside leftover work: a job
  on an online host or on this station, a queued job that is not behind leftover work, a held job whose Issue
  is not confirmed as deleted, and a Worker job list that does not name every counted job.
  A budget of another kind, or no installed nibfin-host, ends the wait at once, since waiting cannot change it.
  Without an idle station and Worker or a limit to compute from, `station add --jobs auto` is not run and the
  reason says why. After a wait that ran out it gives the time waited, the last cause, the queued and running
  counts, each listed job's state, stage, Repository with Issue or commit, host and waiting reason, why a held
  job's Issue was not confirmed as deleted, and the station's state; a job list that `status` does not give,
  or gives incompletely, is said to be so, with its error. Repositories other than the two sandboxes appear as
  `<owner>/another-repository`.
- R5.29, R5.13 (Windows), R5.15 and R6.33 are unchanged.

### The `confirm-preview` and `wording` scenarios

`confirm-preview` (Proposal R5.21) runs `station add claude` without `--yes` under a pseudo-terminal, because gh-nibfin
shows its plan and asks "Apply this plan?" only on a terminal (it refuses with `confirmation_required` through a
pipe). On Linux the harness runs the command through util-linux `script -q -e -c` (output to `/dev/null`, so no file
is written), answers each cursor-position query (`ESC[6n`) that gh's prompt library makes with a position report
of its own (never joined with the answer, because the library drops the bytes that follow a report), and sends "n"
in its own write once "Apply this plan?" has appeared, every query has been answered and the output has been
quiet for a short time. The run has a time bound (90 s); a child that does not end is
stopped with its whole process group and the run is reported as a failure naming the timeout, whether the answer
was written (and when) and how many cursor queries were seen and answered. The terminal control
sequences and carriage returns are stripped from the output before it is judged. The scenario requires the plan
(`station add will:` and the question) to name `station add` or `claude`, the run to end `cancelled` with a non-zero
exit, and the station (job count, automatic flag, providers, name) to be unchanged. If gh still refuses with
`confirmation_required` under the pseudo-terminal, the plan preview and the answer were not exercised and R5.21 fails
with that reason.

`wording` (R5.19) looks for the whole words Pool, Runner and slot (any case) and the term 工作槽 in every `--help`,
in the output of each `nibfin` step command and in one `gh nibfin status` text run. Field names such as
`verificationSlots` are not words. A word that is a segment of a filesystem path (joined to `/` or `\`) is not a
word either, so a printed path such as the machine user's home directory does not fail R5.19; the rest of that line
is still checked. R5.103: the root lists `station` and neither `runner` nor `host`; `station`
lists exactly `add`, `remove`, `code`, `list` and `revoke`; `station add` has `--jobs`, `--memory`,
`--dedicated`, `--verification-jobs` and `--code`; `station remove` has `--delete-login`.
`login-command` also judges R5.103: `login claude` on the scripted station, which has no claude, fails with `no_stations` and starts nothing.

### The `setup` scenario

`setup` (`scenarios/management/setup.ts`, Linux) reruns `gh nibfin setup --yes` for the test owner,
on whose account the staging App is already installed, from a directory outside any Repository
(Proposal R5.80). It must exit 0, name the owner's account, say that the App is installed on it, leave
nothing unconfirmed and, unless the installation covers all repositories, list both sandboxes. It must
create and deploy nothing, open no install page and mention no Cloudflare. Then `status --json` must
list the owner's installation with the staging Worker's URL (`STAGING_WORKER_URL`, `src/host/config.ts`).

It does not prove the first install, which needs a person on GitHub, because the gate cannot uninstall
the App. Secret values are hidden in every reason.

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
  the latest image with its settings and unit as before, that the login settings are kept, and that
  neither sandbox changed. A second `upgrade --yes` must change nothing and must not restart nibfin-host.
- **The Worker (R5.38, R5.93).** The Owner's release flow deploys it, never `upgrade`. A progress or
  read-back line of either run that speaks of the Worker, a deploy or a sign-in fails, and so does one
  that mentions Cloudflare; notes are advice and are not judged. The commit on the Worker's `GET /live`
  before and after is recorded in the reason and not judged, because a release can deploy while the
  scenario runs.
- `image-switch` checks that the running hold keeps its container and image, and that a
  second hold runs the latest image, with nothing built on or added to the host.
- **Pending App permissions.** GitHub has no API to accept them, so `upgrade` prints a note with the
  link to the page and may end with `not_applied`. That is accepted only when nothing is unconfirmed
  and the link is there.
- **Teardown.** Whatever happened, both scenarios end the command and the holds and put the two files and the running
  image back. Before that they wait up to 15 minutes for running jobs, but not for the link to the Worker or the
  slot count, which the restore itself repairs. A failed step is reported as `run state`; after a restore that
  worked, the scenario's own reason stays as it is. A scenario that was cut off writes the files and
  restarts nibfin-host without waiting for anything first.

`image-digest` runs `upgrade --yes` once more and
judges the digest it names in its output, and the one `runner add` took, against GHCR `:main` read right before and after
the command (Proposal R8.7).

The gate's `gh nibfin` is built from source at the target commit without a pinned digest, so by R8.7 it takes the
newest signed GHCR main digest; that is the part `image-digest` verifies. The part of R8.7 for a `gh nibfin`
installed from a Release (only that Release's pinned digest) is not
tested by e2e: the pre-release full run must pass before that Release exists (R8.16, R8.33), so it cannot observe it.
The coverage map has no field for partial coverage, so this is recorded here.

#### Owner maintenance change: Secrets of the gate's run

`.github/workflows/e2e.yml` is a protected path, so the Owner applies this in a maintenance PR. In
the `Run the harness` step, `env` becomes the following, with `COMMIT` as it is:

```yaml
E2E_OWNER_TOKEN: ${{ secrets.E2E_OWNER_TOKEN }}
E2E_CLAUDE_TOKEN: ${{ secrets.E2E_CLAUDE_TOKEN }}
E2E_APP_READ_TOKEN: ${{ github.token }}
E2E_APP_USER_TOKEN: ${{ secrets.E2E_APP_USER_TOKEN }}
COMMIT: ${{ needs.select.outputs.commit }}
```

The Owner's steps for the Secrets:

1. Add the scope `workflow` to `june-shoal`'s classic token, which has `repo`. Store it as
   `E2E_OWNER_TOKEN`. Until now it is stored as `E2E_PEER_GITHUB_TOKEN`.
2. After the workflow change, delete `E2E_SANDBOX_TOKEN`, `E2E_PEER_GITHUB_TOKEN`,
   `CLOUDFLARE_API_TOKEN_PEER`, `E2E_CLOUDFLARE_API_TOKEN` and `E2E_CLOUDFLARE_ACCOUNT_ID`, and
   `E2E_COLLABORATOR_TOKEN` if it exists.
3. No workflow needs a Cloudflare Secret.
4. Install the staging App on `june-shoal`, authorize it once as that account with user-token
   expiry turned off, and store the token as `E2E_APP_USER_TOKEN` (nibfin-core#974 step 2). Until
   then the `gh-nibfin` step fails naming the variable.

Until this is done, the gate stops with the name of the missing variable, `E2E_OWNER_TOKEN`, and
resets nothing.

### Run order

The installation and management scenarios (`scenarios/management/`) run
first, on the fresh host and the newly registered sandboxes; `upgrade` runs early so GHCR's main
image has little time to move after `station add`. `setup` comes before `upgrade`.
`image-switch` runs right after `upgrade`, and `image-digest` after all three, because it runs
`upgrade --yes` again once everything is current. `status-jobs` runs alone, like every scenario that is not concurrent: it puts nibfin-host on one slot and
stops it for a while, and ends only with a connected host and idle slots. `runner-always-on` follows `host-requirements`, `runner-location` and `runner-no-periodic` and adds a 5-minute idle
wait with no command running (Proposal R5.11). Their fixture Issues are left paused or without `scope`. Then come the Issue #299, site and
Dashboard scenarios. `login-command` runs alone after them: it checks that `login claude` is refused on the scripted
station, then puts the station on claude, runs `login claude` up to the CLI's own login guide (Proposal R5.34) and
samples the login container while the guide is shown (R6.11: an interactive, non-Job container from the Jobs' image
running `claude auth login`). It abandons the attempt, never authorizes it, leaves the gate's claude login in place and
restores the station to `scripted`. R5.30 (the first `station add` guiding a login) is not tested by e2e: the gate
holds only the claude login its real-AI legs need.
`issue-closed-run` runs after `dashboard-views` and `dashboard-operations`, alone, with the station on
`scripted`.
`runner-remove` comes last because it removes the station's last provider, nibfin-host's host key and the login volume,
and then restores the Owner's station.

`runner-remove` holds one concurrent job busy for 300 s with the hold fixture and runs one
`gh nibfin station remove claude --delete-login --yes` meanwhile (R5.31, R5.32, R5.16, R6.23, R6.33). The command takes only
`claude`, as `scripted` is chosen only through the station's settings (R8.26), so the scenario first moves the station to
`claude` in the settings file without a restart. The command restarts nibfin-host without providers, which takes the idle
concurrent jobs off at once while the running ones finish, waits for every running job (the held `scripted` Job too), stops
nibfin-host, revokes the host key and prints `remaining`. The scenario judges:

- **Idle first (R5.32):** while the command runs it reads `status --json` and the hold's Job every 5 s, until one read shows nibfin-host
  active with a job count not above its busy jobs while the hold's Job is `in_progress`. Reads that all show idle capacity while the
  Job runs are an R5.32 failure naming them; a status read that fails during the restart is kept as a fact, and if none succeeds, or
  the hold was not running when the command started, the check is not reached (never a pass).
- **Busy finishes first (R5.32):** the command returns only after the Job ended with `success`. A Job it stopped, or that still runs
  when it returns, is an R5.32 failure carrying the command's output, the status and settings read before it, the Job's end and
  when nibfin-host's container died.
- **Read-back and stop (R5.31, R5.32):** `remaining` adds up to 0, status shows 0 concurrent jobs, the service is not active and the
  container is gone.
- **Key (R5.32, R6.33):** the output has `[confirmed] revoke host key <station>` and `gh nibfin station list --json` no longer lists the
  station `<id>:<name>`, which it listed before. This is read from the owner's installation, so another host on the shared staging
  Worker does not change it. A station not listed before, or a list that cannot be read, is not reached.
- **Login (R6.23):** `nibfin-home-claude` is gone.
- **Start items (R5.16):** on Windows the recorded start task is gone and `.wslconfig` is unchanged. On Linux `nibfin.slice` (the R6.2
  limit) must be gone: its file under `${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user` removed and `systemctl --user is-active` not
  active. It is read before the hold, with the other stations on the host (the `nibfin-host-*.container` units in the quadlet
  directory other than this scenario's own). With another station there, or no slice before, R5.16's removal is not exercised and the
  scenario reports it as not reached, naming why. A stopped station with no unit is not seen, which is the way gh-nibfin sees it too.

Afterwards it restores the Owner's station with `restoreOwnerSlots` (the provisioned job count, on `scripted`), so the teardown after
it finds the station as before. Because `--delete-login` removed the login volume, the restore first writes the gate's Claude login
(`E2E_CLAUDE_TOKEN`) back into `nibfin-home-claude` when the volume is missing or holds no token, so `station add` finds a login and
does not wait for a login code; with a token already there nothing is written. On Windows it starts the podman machine for this and
leaves it running. A restore that fails, including a failed login write (reported naming that step), is reported as run state with
the cause; the rule verdicts stay as they were. The token is never printed.
