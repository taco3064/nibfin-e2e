import { ordered } from '../../src/order.ts';
import type { Scenario } from '../../src/types.ts';
import type { KitFor } from '../lib/kit.ts';
import { collaboratorIssue } from './issue.ts';
import { collaboratorRegister } from './register.ts';
import { collaboratorRemove } from './remove.ts';
import { collaboratorWithdraw } from './withdraw.ts';

/**
 * A collaborator works on the Owner's repository with the same staging App and Worker and its own nibfin-host (Proposal
 * R5.57–R5.62, R5.75, R5.87). These scenarios are run by hand (R8.32, `npm run e2e --
 * --collaborator`), so the gate's registry does not list them. Each checks its own start state, so any selection of them works. Each declares that
 * it runs after the ones before it here; `collaborator-remove` is last because it ends the
 * collaborator's host.
 */
export const collaboratorScenarios = (kitFor: KitFor): Scenario[] => {
  const list = [
    collaboratorRegister(kitFor),
    collaboratorIssue(kitFor),
    collaboratorWithdraw(kitFor),
    collaboratorRemove(kitFor),
  ];
  return list.map((s, i) => ordered(s, { after: list.slice(0, i).map((x) => x.id) }));
};
