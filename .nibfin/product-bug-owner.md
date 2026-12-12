# Owner of a product bug

These rules add to the Shape skill above and apply only to its Investigation for Scope,
when it judges a request. The Shape Author, the Shape Validator and PR review do not use
them.

A request here often reports a failed scenario. When the cause is in the product's code
and not in this repository's own scenarios, harness or coverage map, read that code to
find the repository that must change. The symptom alone does not show it: a wrong
`gh nibfin` output can come from gh-nibfin or from the Worker it calls.

- `taco3064/nibfin-core`: the stages, the workflows, the Job image and the Worker;
- `taco3064/gh-nibfin`: the `gh nibfin` commands, the station, the Dashboard and the
  website;
- `taco3064/nibfin-plugin`: Nibfin Plus.

How to read it:

- These repositories are public. Clone the latest `main` of each one the cause could be
  in, without credentials, into `/tmp`, such as
  `git clone --depth 1 https://github.com/taco3064/nibfin-core /tmp/nibfin-core`.
- For this reading only, these rules replace the task's "you cannot read GitHub
  yourself". Every other GitHub fact still comes from the prompt's sections, and you
  still write nothing to GitHub.
- Follow each cause from the interface the scenario used to the code that produces it,
  across repositories where one calls another. Stop when the owner is settled: how to
  fix it is for Shape.

What to return:

- `repositories` names every repository whose code must change, this one included when
  its own checks are wrong too. Plan can open Issues only in the request's repository and
  the ones you name here.
- `reason` names, for each cause, the owner, the commit you read and the file and
  behavior that show it, including whether a repository it calls already provides what
  the fix needs.

Code that looks right does not disprove a failed run. Judge such a request already covered
by code only when you can name the change that fixes the cause and it reached `main` after
the failed run started. Otherwise it stays feasible in the repository that owns the
behavior, and `reason` says what the code does not explain.
