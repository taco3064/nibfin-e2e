import type { HostServices } from '../src/host/services.ts';
import { createKit } from './lib/kit.ts';
import { ordered } from '../src/order.ts';
import type { Scenario } from '../src/types.ts';
import { collaboratorScenarios } from './collaborator/index.ts';
import { configRejections } from './config-rejections.ts';
import { hostMemoryCheck } from './host-memory-check.ts';
import { imageProvenance } from './image-provenance.ts';
import { loginVolume } from './login-volume.ts';
import { modelChoice } from './model-choice.ts';

/**
 * The installation and management scenarios `src/registry.ts` lists before these: they read the
 * fresh host and the sandboxes as `init` left them, so every scenario after them (these, the site
 * and the Dashboard scenarios, and the later login scenarios) declares that it runs after them.
 */
export const MANAGEMENT_IDS = [
  'init-settings',
  'init-files',
  'extension-releases',
  'wording',
  'dashboard',
  'status-views',
  'pause-resume',
  'confirm-preview',
  'setup',
  'upgrade',
  'image-switch',
  'image-digest',
];

/**
 * The collaborator scenarios, in registry order. They change the execution sandbox's labels and the
 * installation of the collaborator's App, and close its open Issues. So every other scenario after
 * the management ones runs either before all of them or after all of them, never in between.
 */
export const COLLABORATOR_IDS = [
  'collaborator-register',
  'collaborator-issue',
  'collaborator-withdraw',
  'collaborator-remove',
];

/** The login volume, model choice, `.nibfin.json`, host memory and image scenarios, then the collaborator's. */
export function createScenarios(host: HostServices): Scenario[] {
  const kitFor = (ctx: Parameters<typeof createKit>[1]) => createKit(host, ctx);
  const others = [
    loginVolume,
    modelChoice(kitFor),
    configRejections(kitFor),
    hostMemoryCheck(kitFor),
    imageProvenance(kitFor),
  ].map((s) => ordered(s, { after: MANAGEMENT_IDS }));
  const otherIds = others.map((s) => s.id);
  return [
    ...others,
    // After the others here, and in their list order: the last one ends the collaborator's nibfin-host.
    ...collaboratorScenarios(kitFor).map((s, i) =>
      ordered(s, { after: [...MANAGEMENT_IDS, ...otherIds, ...COLLABORATOR_IDS.slice(0, i)] }),
    ),
  ];
}
