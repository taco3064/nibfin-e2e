<p align="center">
  <img src="assets/nibfin-logo.png" alt="Nibfin" width="360">
</p>

<h1 align="center">Nibfin e2e</h1>

<p align="center">The release gate of Nibfin: end-to-end checks of the product against its Proposal.</p>

<p align="center">
  <a href="https://github.com/taco3064/nibfin-core">Core</a> ·
  <a href="https://github.com/taco3064/gh-nibfin">gh nibfin</a> ·
  <a href="https://github.com/taco3064/nibfin-e2e"><b>e2e</b></a> ·
  <a href="https://github.com/taco3064/nibfin-plugin">Plus</a> ·
  <a href="https://nibfin.com/">Website</a> ·
  <a href="https://claude.ai/directory/nibfin">Claude connector</a>
</p>

<p align="center">
  <a href="https://mcptry.com/servers/io.github.taco3064/nibfin"><img src="https://mcptry.com/badge/io.github.taco3064/nibfin" alt="mcptry"></a>
  <a href="https://scorecard.dev/viewer/?uri=github.com/taco3064/nibfin-e2e"><img src="https://api.scorecard.dev/projects/github.com/taco3064/nibfin-e2e/badge" alt="OpenSSF Scorecard"></a>
</p>

## Nibfin

Nibfin delivers software from a Proposal without anyone watching: it opens Issues for
the rules, designs and builds each change, reviews and merges it, and checks the result
end to end against the Proposal. All state lives in Git and GitHub.

With the [Claude connector](https://claude.ai/directory/nibfin), you can plan work and
follow delivery from Claude.

| Repository | Role |
| --- | --- |
| [nibfin-core](https://github.com/taco3064/nibfin-core) | Delivery engine: the Scope, Shape, Deliver and Accept roles, the stages, the Nibfin Worker, Nibfin MCP, the Claude Code plugins and the Job image |
| [gh-nibfin](https://github.com/taco3064/gh-nibfin) | `gh nibfin`, the GitHub CLI extension: stations, repository setup, status and the Dashboard; also the docs website |
| [nibfin-e2e](https://github.com/taco3064/nibfin-e2e) | End-to-end acceptance of Core and gh nibfin against the Proposal |
| [nibfin-plugin](https://github.com/taco3064/nibfin-plugin) | Nibfin Plus, the optional App that files alerts, upgrades and errors as Issues |

## This repository

e2e is the release gate. Its scenarios are written only from the Nibfin Proposal and
drive the product through its public interfaces (`gh nibfin`, GitHub, Issues and
labels) on a real host and real repositories. When a check fails or a rule has no
check yet, it asks for a request, which Nibfin Plus opens, so Nibfin fixes the gap
itself.

## Documentation

Usage, setup and how Nibfin works are on the [website](https://nibfin.com/).
Details for contributors, such as how to run the suite, its modes and the coverage map,
are in [docs/reference.md](docs/reference.md).

## Requests file (`--requests-out`)

The gate decides which `request` Issues a run opens and writes none of them; Nibfin
Plus writes them from the files in the run's `requests` and `requests-<os>` artifacts
(Proposal R13.4, R8.20). `npm run gate -- report` and `report --leg` take
`--requests-out <file>` and write there, as JSON, every request the run decided on.
Without the flag they only print the verdict.

The file is Nibfin Plus's public list format, version 2 (Proposal R13.12), documented in
[nibfin-plugin's README](https://github.com/taco3064/nibfin-plugin#filing-a-workflows-failures).
The gate writes it like any other workflow that uses Plus's failure filing:

```json
{
  "version": 2,
  "requests": [
    { "title": "Scenario failed: dashboard-opens", "body": "…", "assignee": "alice", "platform": "linux" },
    { "title": "Scenario failed: dashboard-opens", "body": "…", "assignee": "alice", "platform": "macos" },
    { "title": "Coverage gap: R5.14", "body": "…", "assignee": "taco3064" }
  ]
}
```

- `requests`: every request the run decided on, in the order to file them, and nothing
  else. Rows the gate only lists (waiting scenarios, scenarios listed in another
  `Scenario failed` request, work an interruption left undone, jobs a delivery's retest
  cancelled) have no entry. A run with nothing to file writes `"requests": []`. The final
  report also lists `Job failed` and `Coverage gap` requests; `report --leg` files
  nothing and always writes `"requests": []`. When a result carries `quotaStop` (the
  Cloudflare quota is used up), the final report also writes `"requests": []`, prints a
  `Cloudflare quota` row with the recovery time and exits 1 (Proposal R8.40).
  - `title`, `body`: the request's title and the text of the new request or comment.
  - `platform`: present for a failure built from leg results (`Scenario failed`,
    `Provisioning failed`, `Teardown failed`), which has one entry per leg. Plus joins the
    entries of one title as sections of one Issue, and adds only the legs not yet written.
  - `assignee`: for a `Scenario failed` request, the first Assignee of the delivered Issue
    whose rules selected the failing scenario, or a scenario listed with it, the last
    delivered one when several did; the body names that Issue. Without one, and for every
    other request, the e2e repository's owner (Proposal R8.20).
  - `commentOn`: the Issue, as `owner/repo#number`, to comment on instead of opening a
    request. It comes from the gate's covering lookup (Proposal R8.20), which runs in the
    final report only: when no open request has a `Scenario failed` title, and an open
    `scope` or `request` Issue's `Origin:` chain leads to an earlier request with that
    title. Each such body starts with a paragraph naming the earlier request, the chain
    and the target. When Plus cannot comment there, it files the same bodies as a new
    request, and the paragraph says that this is why.

The bodies carry no run markers; Plus adds its own. They are public text, posted as they
are, with untrusted reasons capped and fenced; the file holds no credential.

The file is written once, whole, after the decisions. A failed write is a
`requests file` `failed` row and exits `1`. No
file is written on a usage error (exit `2`, which an empty `--requests-out` also is) or
when a GitHub read the decision needs (the run or its jobs) fails (exit `1`). A covering
lookup that cannot be read does not fail the run: the entry has no `commentOn`, and a
`covering lookup unreadable` row says why. A run interrupted while writing can leave a
truncated file, which is not valid JSON, so it cannot be used. A re-run attempt rewrites
the file.

## License

[FSL-1.1-ALv2](LICENSE.md): free to use, change and share for any purpose except
offering a competing commercial product or service. Each version becomes Apache 2.0
two years after its release.
