import type { Env } from './exec.ts';

/**
 * The two fixed sandboxes of the test owner, a dedicated test account (Proposal R8.19, R8.29):
 * execution is public, peer is private.
 */
export const SANDBOX = {
  execution: 'june-shoal/nibfin-e2e-sandbox',
  peer: 'june-shoal/nibfin-e2e-sandbox-peer',
} as const;

export type Visibility = 'public' | 'private';

export const KNOWN_VISIBILITY: Record<keyof typeof SANDBOX, Visibility> = { execution: 'public', peer: 'private' };

export const GH_NIBFIN_REPO = 'https://github.com/taco3064/gh-nibfin.git';

/** The image nibfin-host runs, pinned by digest, as `gh nibfin status --json` reports it. */
export const IMAGE_DIGEST = /^ghcr\.io\/taco3064\/nibfin@(sha256:[0-9a-f]{64})$/;

/** The two repositories a release publishes together under one version (Proposal R8.36). */
export const GH_NIBFIN_SLUG = 'taco3064/gh-nibfin';
export const NIBFIN_CORE_SLUG = 'taco3064/nibfin-core';

/** The registry host and the image name (repository path) of the Nibfin image. */
export const GHCR_HOST = 'https://ghcr.io';
export const IMAGE_NAME = 'taco3064/nibfin';

/** The GHCR account whose classic token (`write:packages`) pushes the version tag. */
export const GHCR_USER = 'taco3064';

/** A release version `vX.Y.Z`; the same pattern gh-nibfin's `scripts/build-release.sh` accepts. */
export const VERSION_PATTERN = /^v[0-9]+\.[0-9]+\.[0-9]+$/;

/** Pinned Podman for Windows hosts. */
export const PODMAN_MSI = {
  url: 'https://github.com/containers/podman/releases/download/v6.2.1/podman-installer-windows-amd64.msi',
  sha256: 'f53a29fccb6ff1ae999c293c20f340bdc13f7dfb1e6359fe7e67e7d2da5fa23c',
} as const;

/** Small public image that writes the login volume's settings.json (busybox 1.37.0, multi-arch index). */
export const HELPER_IMAGE =
  'docker.io/library/busybox:1.37.0@sha256:a7dbc319b1438115a207e11930dc4bb3e643dcb3ec0bdd694bb36cd8fad289ec';

/** The CLI's login volume for Claude (Proposal R6.12, R6.21). */
export const CLAUDE_VOLUME = 'nibfin-home-claude';

/** The CLI's login volume for Codex (Proposal R6.12, R6.21). */
export const CODEX_VOLUME = 'nibfin-home-codex';

/**
 * The home volume of the test-only `scripted` provider: Core mounts `nibfin-home-<provider>` at
 * the Job's CLI home, so a `scripted` Job mounts this one (Proposal R6.12, R8.26).
 */
export const SCRIPTED_VOLUME = 'nibfin-home-scripted';

/** The OS user that holds the collaborator's nibfin-host and CLI login, apart from the Owner's on the same machine. */
export const PEER_USER = 'e2epeer';

/**
 * The test profile of the collaborator (Proposal R8.32): with `NIBFIN_PROFILE` set to it, every
 * `gh nibfin` command uses the staging App and Worker (the same ones as the Owner's) and the
 * collaborator's own nibfin-host, whose name ends in `-<profile>` (R8.30). Only the environment
 * variable selects it (R8.31).
 */
export const PEER_PROFILE = 'e2e';

/**
 * The test profile of the test owner (Proposal R8.29, R8.30): every child the harness starts has
 * `NIBFIN_PROFILE` set to it, so the owner's `gh nibfin` commands use the Owner's staging App and
 * Worker and their own nibfin-host, whose names end in `-<profile>`. The collaborator's profile
 * has the same name today; the two sets never meet, as they belong to different OS users.
 */
export const OWNER_PROFILE = 'e2e';

/**
 * The client id of the staging Nibfin App, which gh-nibfin uses under every profile (its
 * `internal/nibfinapp/values.go`, where it is public). gh-nibfin ignores a token file written for
 * another client id. No `gh nibfin` command prints it, so it is repeated here.
 */
export const STAGING_APP_CLIENT_ID = 'Iv23likNwY8F0czSQXUJ';

/**
 * The slug of the staging Nibfin App (gh-nibfin's `internal/nibfinapp/values.go`, where it is
 * public): its bot is `<slug>[bot]` and its install link is
 * `https://github.com/apps/<slug>/installations/new`. No command prints it while the App is
 * installed, so it is repeated here.
 */
export const STAGING_APP_SLUG = 'nibfin-staging';

/**
 * The staging Nibfin Worker, which every `gh nibfin` command uses under a test profile (gh-nibfin's
 * `internal/nibfinapp/values.go`, where it is public). No `gh nibfin` command prints the Worker of
 * a profile on its own, so it is repeated here.
 */
export const STAGING_WORKER_URL = 'https://nibfin-worker-staging.june-shoal.workers.dev';

/** How many Runner slots the collaborator's own nibfin-host gets on the shared machine. */
export const PEER_RUNNER_COUNT = 1;

export type SecretName =
  | 'RELEASE_GITHUB_TOKEN'
  | 'RELEASE_GHCR_TOKEN'
  | 'E2E_OWNER_TOKEN'
  | 'E2E_CLAUDE_TOKEN'
  | 'NIBFIN_GITHUB_TOKEN'
  | 'E2E_APP_READ_TOKEN'
  | 'E2E_APP_USER_TOKEN';

/** Reads a required variable; the error names the variable, never a value. */
export function requireEnv(env: Env, name: SecretName): string {
  const value = env[name];
  if (value === undefined || value.trim() === '') throw new Error(`missing environment variable ${name}`);
  return value.trim();
}

/** The gate's own repository, where `request` Issues are filed (Proposal R8.20). */
export const E2E_REPO = 'taco3064/nibfin-e2e';

/** The author login of the Nibfin Plus GitHub App, which writes the `request` Issues (Proposal R13.4). */
export const PLUS_APP_LOGIN = 'nibfin-plus[bot]';

/** Repositories whose open `scope` Issues mark rules waiting: the Proposal is ahead of their implementation. */
export const WATCHED_REPOS: readonly string[] = ['taco3064/nibfin-core', 'taco3064/gh-nibfin'];

/** Repositories whose delivered Issues select a rerun: the watched ones and the gate's own. */
export const DELIVERED_REPOS: readonly string[] = [...WATCHED_REPOS, E2E_REPO];

/** The first line of an approved Shape comment. */
export const SHAPE_MARKER = '<!-- nibfin:shape -->';

/** The label of the Issues the gate requests (Proposal R3.2, R8.20). */
export const REQUEST_LABEL = 'request';

/** The hidden first line of every body and comment filed for a gate run before Nibfin Plus's public list format. */
export function runMarker(runId: string): string {
  return `<!-- nibfin-e2e:run ${runId} -->`;
}

/**
 * A body or comment filed for a gate run: it starts with the run-marker line of Nibfin Plus, or
 * with `runMarker`'s, which earlier filings carry; the first group is the run id. A leg or entry
 * marker, whose id is followed by more words, never matches.
 */
export const RUN_MARKER_LINE = /^<!-- nibfin-(?:e2e|plus):run ([^\s>]+) -->(?:\r?\n|$)/;
