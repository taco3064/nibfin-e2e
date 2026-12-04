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
  'image-digest',
  'extension-releases',
  'wording',
  'dashboard',
  'status-views',
  'pause-resume',
  'confirm-preview',
  'setup',
  'upgrade',
  'image-switch',
];

/**
 * The collaborator scenarios, in registry order. From the first to the last of them that runs,
 * the peer's Runners are registered and some of the Owner's Runner slots displaced; the last one
 * retires the peer's registrations and restores those slots. So every other scenario after the
 * management ones runs either before all of them or after all of them, never in between.
 */
export const COLLABORATOR_IDS = collaboratorScenarios.map((s) => s.id);

/** The login volume, model choice, `.nibfin.json`, host memory and image scenarios, then the collaborator Runners (Issues #299 and #300). */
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
    // Collaborator Runners, after the others here since they register the peer's Runners and change the
    // execution sandbox's visibility; they delete the peer's registrations before the Dashboard scenarios run (Issue #300).
    // They share memoised phases and each later one relies on the earlier ones, so they keep their list order.
    ...collaboratorScenarios.map((s, i) =>
      ordered(s, { after: [...MANAGEMENT_IDS, ...otherIds, ...COLLABORATOR_IDS.slice(0, i)] }),
    ),
  ];
}
