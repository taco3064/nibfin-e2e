import type { HostServices } from '../src/host/services.ts';
import { createKit } from './lib/kit.ts';
import { ordered } from '../src/order.ts';
import type { Scenario } from '../src/types.ts';
import { configRejections } from './config-rejections.ts';
import { hostMemoryCheck } from './host-memory-check.ts';
import { imageProvenance } from './image-provenance.ts';
import { loginVolume } from './login-volume.ts';
import { modelChoice } from './model-choice.ts';
import { offlineRequeueSetting } from './offline-requeue-setting.ts';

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
  'status-jobs',
  'pause-resume',
  'confirm-preview',
  'setup',
  'upgrade',
  'image-switch',
  'image-digest',
];

/**
 * The scenarios `createScenarios` lists, in registry order. The site, Dashboard and later login
 * scenarios `src/registry.ts` lists after them declare that they run after these too.
 */
export const OTHER_IDS = [
  'login-volume',
  'model-choice',
  'config-rejections',
  'offline-requeue-setting',
  'host-memory-check',
  'image-provenance',
];

/** The login volume, model choice, `.nibfin/settings.json` and `.nibfin/Containerfile` (rejections) and the offline limit, host memory and image scenarios. */
export function createScenarios(host: HostServices): Scenario[] {
  const kitFor = (ctx: Parameters<typeof createKit>[1]) => createKit(host, ctx);
  return [
    loginVolume,
    modelChoice(kitFor),
    configRejections(kitFor),
    offlineRequeueSetting(kitFor),
    hostMemoryCheck(kitFor),
    imageProvenance(kitFor),
  ].map((s) => ordered(s, { after: MANAGEMENT_IDS }));
}
