# Recorded real-output fixtures

`npm test` runs three scenarios' parsing and matching on real output, so a parsing mistake that a
known real output would expose fails here and not only in the gate:

| Fixture file | Samples | Test |
| --- | --- | --- |
| `status-views.json` | `status-text`, `status-json` | `test/scenarios/real-status.test.ts` (`findRepoSection`, `repoSection`, `textIssueNumbers` against the JSON numbers) |
| `dashboard.json` | `help:<command path>` for leaf commands | `test/scenarios/real-help.test.ts` (`parseHelp`, `leafCommands`, the R5.23 `flagDiff`) |
| `config-rejections.json` | `light-stage-job` | `test/scenarios/real-light-stage.test.ts` (pairing a light-stage rejection with its case's commit) |

Each file holds `samples` (the exact `Sample` shape of `result.json`: `name`, `source`, `text`,
`truncated?`), `recorded` (where they came from) and `context` (values the tests need that no sample
carries; for `status-views.json` it is `execution`, the execution sandbox's name as the text shows it).
`load.ts` reads them and fails, naming the file and the sample, when a sample is missing.

## Provisional content

`recorded.provisional: true` means the sample was assembled from outputs quoted in public Issues and
from gh-nibfin's public command definitions, not recorded from a gate run. `recorded.from` lists the
sources and what is reconstructed. The first refresh below replaces it.

## Refresh from a gate run

1. Take the `result-ubuntu-24.04` artifact of a gate run in which the scenario ran (all three run on
   linux only, so the Windows artifact has none). Open its `result.json`.
2. In `scenarios[]`, take the entries with `id` `status-views`, `dashboard` and `config-rejections`,
   and their `samples`. The names are `status-text` and `status-json`; every `help:<path>`; and
   `light-stage-job`.
3. Copy each needed sample verbatim into the matching file's `samples`. Set `recorded` to
   `{ "run": "<gate run URL>", "artifact": "result-ubuntu-24.04", "ghNibfinCommit": "<meta's gh-nibfin commit>", "replaced": [...] }`
   and drop `provisional`. For `status-views.json` set `context.execution` to the execution
   sandbox name the `status-text` shows.
4. Keep secrets and private names out. The harness already hid tokens, `#proof=` fragments and
   secret values, and shows other repositories as `<owner>/another-repository`. Before committing,
   search for what is left: token-shaped strings, URLs with credentials, host paths, machine or login
   names, and repository names not already public in this repository's Issues or gate logs. Replace
   each with one placeholder used the same way in every file, and list it in `recorded.replaced`. A
   sample marked `truncated` is not used if the cut removed what a test reads.
5. Run `npm test`. When a real output has changed, update the fixture and the tests that read it in
   the same change. A test that fails on a refreshed fixture is either a real parser bug, fixed in the
   scenario code, or a deliberate product change that the test is updated for. Never edit the fixture
   text by hand to make it pass.

## What is hand-written

The `/api/commands` entry for `runner add` in `real-help.test.ts` is not a sample: no gate run records
that reply. It follows gh-nibfin's flag definitions (`Default: f.DefValue`, `Usage: f.Usage`) and is
updated by hand when those change. No root or intermediate `--help` text is recorded either, so
`leafCommands` is checked on leaf texts only.
