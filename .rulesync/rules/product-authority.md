---
root: true
targets: ["*"]
description: "Where the Nibfin product authority is and how to read it"
globs: ["**/*"]
---

# Product authority

The product authority for this repository is the Nibfin Proposal, written in
Traditional Chinese and kept in the Nibfin Worker as the Proposal of the project
"Nibfin" (project id `2d13f1ca-321b-4633-8d80-f75413558750`, installation
taco3064), which holds nibfin-core, gh-nibfin, nibfin-e2e and nibfin-plugin.

- In a Nibfin Job, the stage's "Product authority" section names the file that
  holds the Proposal's current version. Read it there (Proposal R14.10).
- Outside a Job, read it with the Nibfin MCP tools (`proposal_read`,
  `proposal_search`, `proposal_export`) for that project id.
- Every rule is one bullet with a fixed id such as `R5.12` (section 5, rule 12).
  Cite rules by that id, for example "Proposal R5.12", in Issues (Authority),
  Shapes, reviews and e2e coverage maps. Older references such as "Proposal §5"
  mean that whole section.
- Rule ids are never reused or renumbered, so an id keeps pointing at the same
  rule after edits. The reasons and decision history sit in each section's
  Records and are not rules.
- The Proposal does not say which rules e2e covers. nibfin-e2e's coverage map
  decides that and records why a rule is not covered (Proposal R8.15); ignore
  any 〔不測：…〕 mark still left on a rule or quoted in an Issue. e2e covers
  only what users operate directly: `gh nibfin` commands, install and removal,
  the Dashboard, the website, collaborator Runners, the configuration users
  write themselves and the released artifacts they install.
  Nibfin's automatic workflow is verified by Nibfin's own development.
- The former Notion page of the Proposal is no longer maintained; do not read
  it or cite it.
- The Proposal is read-only for you. Never call a tool that changes it
  (`proposal_edit`, `import_proposal`, the project tools); a needed change to
  the Proposal is a finding you report.
- If the Proposal cannot be read, say so in your result and rely only on the
  clauses quoted in the Issue; do not guess the rest of the Proposal.
