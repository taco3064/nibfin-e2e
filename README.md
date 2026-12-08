<p align="center">
  <img src="assets/nibfin-logo.png" alt="Nibfin" width="360">
</p>

<h1 align="center">Nibfin e2e</h1>

<p align="center">The release gate of Nibfin: end-to-end checks of the product against its Proposal.</p>

<p align="center">
  <a href="https://github.com/taco3064/nibfin-core">Core</a> ·
  <a href="https://github.com/taco3064/gh-nibfin">gh nibfin</a> ·
  <a href="https://github.com/taco3064/nibfin-e2e"><b>e2e</b></a> ·
  <a href="https://taco3064.github.io/gh-nibfin/">Website</a> ·
  <a href="https://taco3064.github.io/gh-nibfin/live/">Live</a>
</p>

## Nibfin

Nibfin delivers software from a Proposal without anyone watching: it opens Issues for
the rules, designs and builds each change, reviews and merges it, and checks the result
end to end against the Proposal. All state lives in Git and GitHub.

| Repository | Role |
| --- | --- |
| [nibfin-core](https://github.com/taco3064/nibfin-core) | Delivery engine: the Scope, Shape, Deliver and Accept roles, the stages, the workflows and the Job image |
| [gh-nibfin](https://github.com/taco3064/gh-nibfin) | `gh nibfin`, the GitHub CLI extension: runners, repository setup, status and the Dashboard |
| [nibfin-e2e](https://github.com/taco3064/nibfin-e2e) | End-to-end acceptance of Core and gh nibfin against the Proposal |

## This repository

e2e is the release gate. Its scenarios are written only from the Nibfin Proposal and
drive the product through its public interfaces (`gh nibfin`, GitHub, Issues and
labels) on a real host and real repositories. When a check fails or a rule has no
check yet, it asks for a request, which Nibfin Plus opens, so Nibfin fixes the gap
itself.

## Documentation

Usage, setup and how Nibfin works are on the [website](https://taco3064.github.io/gh-nibfin/).
Details for contributors, such as how to run the suite, its modes and the coverage map,
are in [docs/reference.md](docs/reference.md).

## Requests file (`--requests-out`)

The gate decides which `request` Issues a run opens and writes none of them; Nibfin
Plus writes them from the files in the run's `requests` and `requests-<os>` artifacts
(Proposal R13.4, R8.20). `npm run gate -- report` and `report --leg` take
`--requests-out <file>` and write there, as JSON, every request the run decided on.
Without the flag they only print the verdict.

```json
{
  "version": 1,
  "run": {
    "id": "123",
    "attempt": 1,
    "url": "https://github.com/taco3064/nibfin-e2e/actions/runs/123",
    "marker": "<!-- nibfin-e2e:run 123 -->"
  },
  "leg": null,
  "requests": [
    {
      "title": "Scenario failed: dashboard-opens",
      "body": "…",
      "legs": {
        "platforms": ["linux", "macos"],
        "markers": {
          "linux": "<!-- nibfin-e2e:run 123 leg linux -->",
          "macos": "<!-- nibfin-e2e:run 123 leg macos -->"
        },
        "texts": [
          { "platforms": ["linux"], "text": "…" },
          { "platforms": ["macos"], "text": "…" },
          { "platforms": ["linux", "macos"], "text": "…" }
        ]
      }
    },
    { "title": "Coverage gap: R5.14", "body": "…" }
  ]
}
```

- `version`: the format version, `1`. It changes only when a field changes meaning or
  goes away.
- `run`: the workflow run (`id` is `GITHUB_RUN_ID`), its attempt, its link, and
  `marker`, the hidden line the filer puts first in every body and comment it writes for the
  run, so a re-run attempt is recognized.
- `leg`: `{ "runner": "<RUNNER_NAME>" }` for `report --leg`, which lists only that leg's
  own requests; `null` for the final report, which also lists `Job failed` and
  `Coverage gap` requests.
- `requests`: every request the run decided on, in the order to file them, and nothing
  else. Rows the gate only lists (waiting scenarios, scenarios listed in another
  `Scenario failed` request, work an interruption left undone, jobs a delivery's retest
  cancelled) are not in it. A run with nothing to file writes `"requests": []`.
  - `title`, `body`: the request's title and the body of a new request.
  - `comment`: present only when a comment on an open request with the same title
    differs from `body`; otherwise the comment is `body`.
  - `legs`: present only for a failure built from leg results (`Scenario failed`,
    `Provisioning failed`, `Teardown failed`). `platforms` are the legs it contains,
    `markers` the hidden marker the filer adds for each of them, and `texts` the text for
    every non-empty subset of `platforms`: each subset in the order of `platforms`, the
    subsets by size and then by position, so the single platforms come first and the whole
    list, equal to `body`, last. A filer that finds some legs already marked on an Issue
    with this title uses the entry for the rest.
  - `assignee`: present only when the gate found one, for a `Scenario failed` request:
    the login of the first Assignee of the delivered Issue whose rules selected the failing
    scenario, or a scenario listed with it, the last delivered one when several did. The
    texts name that Issue. When it is absent, the filer applies the fallback to the e2e
    repository's owner (Proposal R8.20).

`body`, `comment` and `texts` carry no markers; the filer writes
`run.marker` on the first line and, for a leg-built request, the `legs.markers` of the
legs it contains at the end. The texts are public text, posted as they are, with
untrusted reasons capped and fenced; the file holds no credential.

The file is written once, whole, after the decisions. A failed write is a
`requests file` `failed` row and exits `1`. No
file is written on a usage error (exit `2`, which an empty `--requests-out` also is) or
when a GitHub read the decision needs (the run or its jobs) fails (exit `1`). A run
interrupted while writing can leave a truncated file, which is not valid JSON; treat it as
no file. A re-run attempt rewrites the file with its own `attempt`.

## License

[FSL-1.1-ALv2](LICENSE.md): free to use, change and share for any purpose except
offering a competing commercial product or service. Each version becomes Apache 2.0
two years after its release.
