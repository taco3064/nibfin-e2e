# Security policy

## Reporting a vulnerability

Please report security problems privately, not in a public Issue or pull request.

1. Open the **Security** tab of this repository.
2. Choose **Report a vulnerability** and describe the problem, how to reproduce it and
   what it affects.

The report is visible only to the maintainer. Nibfin is maintained by one person, so
please allow up to 7 days for a first reply. Once a fix is released, the advisory is
published with credit to the reporter unless you ask otherwise.

## Supported versions

Security fixes go into the latest release only:

- `gh nibfin` and `nibfin-host`: the latest release of
  [gh-nibfin](https://github.com/taco3064/gh-nibfin/releases).
- The Job image: the digest published with the latest release of
  [nibfin-core](https://github.com/taco3064/nibfin-core/releases).
- The Nibfin Worker and the Nibfin App are run by the maintainer and always run the
  latest release.

Update with `gh nibfin upgrade`.

## How Nibfin is secured

Where Nibfin runs, which secrets each part holds and what a Job can reach are described
on the website: [Architecture and security](https://nibfin.com/how-it-works/security/).

Why three OpenSSF Scorecard checks stay low is explained on the website: [OpenSSF Scorecard](https://nibfin.com/how-it-works/security/#openssf-scorecard).
