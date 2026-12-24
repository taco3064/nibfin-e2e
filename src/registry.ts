import { fileURLToPath } from 'node:url';
import { MANAGEMENT_IDS, OTHER_IDS, createScenarios } from '../scenarios/index.ts';
import { createKit } from '../scenarios/lib/kit.ts';
import { collaboratorScenarios } from '../scenarios/collaborator/index.ts';
import { readCollaboratorAccount } from './host/collaborator-account.ts';
import { createHostContext } from './host/context.ts';
import { createServices } from './host/services.ts';
import { mcpTrial } from './mcp-trial/trial.ts';
import { ordered } from './order.ts';
import { collaboratorStep, createProvisioning } from './provisioning.ts';
import type { ProvisioningStep, Scenario } from './types.ts';
import { issueClosedRun } from '../scenarios/dashboard/issue-closed.ts';
import { dashboardLoginRelay } from '../scenarios/dashboard/login-relay.ts';
import { dashboardOperations } from '../scenarios/dashboard/operations.ts';
import { dashboardResolution } from '../scenarios/dashboard/resolution.ts';
import { dashboardServing } from '../scenarios/dashboard/serving.ts';
import { dashboardUpdates } from '../scenarios/dashboard/updates.ts';
import { dashboardViews } from '../scenarios/dashboard/views.ts';
import { dashboard } from '../scenarios/management/dashboard.ts';
import { hostRequirements } from '../scenarios/management/host-requirements.ts';
import { runnerLocation } from '../scenarios/management/runner-location.ts';
import { extensionReleases, imageDigest } from '../scenarios/management/image-release.ts';
import { initFiles } from '../scenarios/management/init-files.ts';
import { initSettings } from '../scenarios/management/init-settings.ts';
import { confirmPreview, pauseResume } from '../scenarios/management/labels.ts';
import { loginCommand } from '../scenarios/management/login-command.ts';
import { podmanMachineDetached } from '../scenarios/management/podman-machine-detached.ts';
import { runnerAddSetup } from '../scenarios/management/runner-add-setup.ts';
import { runnerAlwaysOn } from '../scenarios/management/runner-always-on.ts';
import { runnerNoPeriodic } from '../scenarios/management/runner-no-periodic.ts';
import { runnerRemove } from '../scenarios/management/runner-remove.ts';
import { setup } from '../scenarios/management/setup.ts';
import { statusJobs } from '../scenarios/management/status-jobs.ts';
import { statusViews } from '../scenarios/management/status-views.ts';
import { upgrade } from '../scenarios/management/upgrade.ts';
import { imageSwitch } from '../scenarios/management/image-switch.ts';
import { wording } from '../scenarios/management/wording.ts';
import { livePage } from '../scenarios/site/live-page.ts';
import { mcpAnonymous } from '../scenarios/mcp/anonymous.ts';
import { mcpAuth } from '../scenarios/mcp/auth.ts';
import { mcpDocsUsage } from '../scenarios/mcp/docs-usage.ts';
import { mcpHosts } from '../scenarios/mcp/hosts.ts';
import { mcpIssueCard } from '../scenarios/mcp/issue-card.ts';
import { mcpOperations } from '../scenarios/mcp/operations.ts';
import { mcpPlanning } from '../scenarios/mcp/planning.ts';
import { mcpStatus } from '../scenarios/mcp/status.ts';

// Creating the services touches nothing: the environment is read and `.e2e-work/` is
// reset only when a step first needs them.
const services = createServices(fileURLToPath(new URL('..', import.meta.url)), (m) => process.stderr.write(m + '\n'));

/** The first-block scenarios that read the host as the provisioning runner add left it. */
const UNCHANGED_SINCE_SETUP = ['runner-add-setup', 'host-requirements', 'runner-location', 'runner-no-periodic'];

/**
 * The scenarios listed after those of scenarios/index.ts run after the management scenarios and
 * after every scenario of that file.
 */
const late = (s: Scenario, after: string[] = []) => ordered(s, { after: [...MANAGEMENT_IDS, ...OTHER_IDS, ...after] });

// Explicit lists, in registry order (consecutive `concurrent` scenarios start together, see
// `Scenario.concurrent`). Scenario modules live under `scenarios/`; `scenarios/index.ts`
// imports and lists the login volume, model, `.nibfin/settings.json`, host memory and image
// ones, and the others are listed here. The installation and
// management scenarios run first: they read the fresh host and the sandboxes as init left them, and
// upgrade runs early so GHCR's main image has little time to move after runner add. It puts nibfin-host on an
// earlier image and upgrades it. image-switch does the same to check that a running Job keeps its image while
// the next Job runs the upgraded one, so it runs alone right after upgrade, and both leave
// nibfin-host on the latest image. image-digest, which runs upgrade again, comes after them. They leave their fixture Issues paused or
// without `scope`. Then the scenarios of scenarios/index.ts, the site and the Dashboard scenarios,
// which need earlier work in the sandboxes to have settled. live-page, which only reads
// gh-nibfin and the public Live page, follows them; the scenarios on either side of it are not
// concurrent. mcp-auth and mcp-anonymous, which only read the staging Worker's /mcp, come right after
// live-page.
// mcp-status files fixture Issues and runs scripted Jobs, so it comes after the scenarios whose counts
// or quiet checks those would disturb; it ends its Jobs and closes its fixtures before
// dashboard-login-relay and login-command, which need no fixture waiting for a Runner.
// mcp-hosts also files fixtures and runs scripted Jobs, so it comes after the same scenarios and after
// mcp-status, and it too ends its Jobs and closes its fixtures before those two.
// mcp-issue-card also files fixtures and runs scripted Jobs, so it comes after the same scenarios and mcp-hosts,
// and it too ends its Jobs and closes its fixtures before those two.
// mcp-operations files fixture Issues but starts no Job, so it comes after the same scenarios and
// mcp-issue-card, and it closes its fixtures before those two.
// mcp-planning publishes fixture Issues but starts no agent Job, because its `scope` Issue stays blocked
// by an open manual Issue, so it comes after the same scenarios and mcp-operations, and it closes its
// fixtures before those two.
// mcp-docs-usage files a paused fixture without `scope` (no Job) and a scripted fixture whose Job runs no AI and
// leaves a usage comment, so it comes after the same scenarios and mcp-planning, closes both fixtures before
// dashboard-login-relay and login-command, and is not concurrent.
// runner-remove, which removes the station,
// its host key and the login volume and then restores the station, runs last. Each dependency is declared in `order` (see
// `Scenario.order`): a leg ordered by failure history (`orderScenarios`) moves scenarios only as
// far as those declarations allow, and with no history runs this list as it is.
export const scenarios: Scenario[] = [
  ordered(runnerAddSetup, { first: true }),
  // Right after runner-add-setup: nothing has changed the nibfin-host that runner add installed yet.
  ordered(
    hostRequirements((ctx) => createKit(services, ctx)),
    { first: true, after: ['runner-add-setup'] },
  ),
  // Also there, before podman-machine-detached restarts the machine: where nibfin-host runs,
  // on the Linux host or inside the podman machine VM (R5.10).
  ordered(
    runnerLocation((ctx) => createKit(services, ctx)),
    { first: true, after: ['runner-add-setup'] },
  ),
  // Reads only: compares the host (and the podman machine VM) with the state before runner add.
  ordered(runnerNoPeriodic, { first: true, after: ['runner-add-setup'] }),
  // Waits idle with no command running, on the nibfin-host from the provisioning runner add (Proposal R5.11):
  // after host-requirements, runner-location and runner-no-periodic, which need nothing changed since runner-add-setup, before
  // podman-machine-detached stops and restarts the machine, and long before runner-remove.
  ordered(runnerAlwaysOn, { first: true, after: UNCHANGED_SINCE_SETUP }),
  // Alone, before the scenarios that file fixture Issues and with no fixture Job running: stops and restarts the Windows podman machine.
  ordered(podmanMachineDetached, { first: true, after: [...UNCHANGED_SINCE_SETUP, 'runner-always-on'] }),
  initSettings((ctx) => createKit(services, ctx)),
  initFiles((ctx) => createKit(services, ctx)),
  extensionReleases,
  wording,
  dashboard,
  statusViews,
  // Alone: puts nibfin-host on one slot and stops it for a while.
  statusJobs,
  pauseResume,
  confirmPreview,
  // Only reads the installation of the App.
  setup,
  upgrade((ctx) => createKit(services, ctx)),
  // Right after upgrade, moving with it (see above).
  ordered(
    imageSwitch((ctx) => createKit(services, ctx)),
    { rightAfter: 'upgrade' },
  ),
  // After them, so that upgrade runs soon after runner add and image-switch right after it.
  ordered(imageDigest(services), { after: ['setup', 'upgrade', 'image-switch'] }),
  ...createScenarios(services),
  late(livePage),
  late(mcpAuth(services)),
  late(mcpAnonymous(services)),
  late(dashboardServing),
  late(dashboardViews),
  late(dashboardOperations),
  late(dashboardUpdates),
  // After dashboard-views has judged the sandbox, so the run its closed Issue stopped does not change
  // that scenario's counts, and with the station back on the scripted provider.
  late(issueClosedRun, ['dashboard-views', 'dashboard-operations']),
  // After dashboard-views, so its paused fixtures do not change that scenario's counts; with the Runners
  // dashboard-operations restored: the provisioned number online, all on the scripted provider (R8.27).
  late(dashboardResolution, ['dashboard-views', 'dashboard-operations']),
  late(mcpStatus(services), ['dashboard-views', 'dashboard-operations', 'issue-closed-run', 'dashboard-resolution']),
  late(mcpHosts(services), ['dashboard-views', 'dashboard-operations', 'issue-closed-run', 'dashboard-resolution', 'mcp-status']),
  late(mcpIssueCard(services), ['dashboard-views', 'dashboard-operations', 'issue-closed-run', 'dashboard-resolution', 'mcp-status', 'mcp-hosts']),
  late(mcpOperations(services), ['dashboard-views', 'dashboard-operations', 'issue-closed-run', 'dashboard-resolution', 'mcp-status', 'mcp-hosts', 'mcp-issue-card']),
  late(mcpPlanning(services), ['dashboard-views', 'dashboard-operations', 'issue-closed-run', 'dashboard-resolution', 'mcp-status', 'mcp-hosts', 'mcp-issue-card', 'mcp-operations']),
  late(mcpDocsUsage(services), ['dashboard-views', 'dashboard-operations', 'issue-closed-run', 'dashboard-resolution', 'mcp-status', 'mcp-hosts', 'mcp-issue-card', 'mcp-operations', 'mcp-planning']),
  late(dashboardLoginRelay),
  // Alone, with no Job on the Claude login volume: starts a Claude re-login, abandons it at the guide.
  late(loginCommand),
  ordered(runnerRemove, { last: true }),
];

/** Provisioning steps, in the order they run. */
export const provisioning: ProvisioningStep[] = createProvisioning(services);

/**
 * The collaborator scenarios as a person runs them by hand (Proposal R8.32), apart from `scenarios`
 * and `provisioning`, so no selection of the gate reaches them. `prepare` gives the services the
 * collaborator's account from the person's gh login; it writes nothing and throws without a usable
 * one. The `collaborator` step comes last, so its teardown runs first.
 */
export const collaboratorRun = {
  scenarios: collaboratorScenarios((ctx) => createKit(services, ctx)),
  steps: [...provisioning, collaboratorStep(services)],
  async prepare(): Promise<void> {
    services.collaborator = await readCollaboratorAccount(services);
  },
};

/** Aborts when the staging Worker or `gh nibfin` reports the Cloudflare quota used up (Proposal R8.40). */
export const quota = services.quota?.signal;

/** The real Claude's trial of the MCP tools in a full run with real AI (Proposal R8.48). */
export const trial = mcpTrial(services);

/** The host and sandboxes scenarios reach through their context. */
export const host = createHostContext(services);
