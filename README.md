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
check yet, it opens a request so Nibfin fixes the gap itself.

## Documentation

Usage, setup and how Nibfin works are on the [website](https://taco3064.github.io/gh-nibfin/).
Details for contributors, such as how to run the suite, its modes and the coverage map,
are in [docs/reference.md](docs/reference.md).
