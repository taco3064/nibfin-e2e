import type { Scenario } from '../../src/types.ts';
import type { KitFor } from '../lib/kit.ts';
import { collaboratorIssue } from './issue.ts';
import { collaboratorRegister } from './register.ts';
import { collaboratorRemove } from './remove.ts';
import { collaboratorWithdraw } from './withdraw.ts';

/**
 * A collaborator works on the Owner's repository with its own App, Worker and nibfin-host (Proposal
 * R5.57–R5.62, R5.75, R5.87). Each scenario checks its own start state, so any selection of them
 * works; `collaborator-remove` is last because it ends the collaborator's host.
 */
export const collaboratorScenarios = (kitFor: KitFor): Scenario[] => [
  collaboratorRegister(kitFor),
  collaboratorIssue(kitFor),
  collaboratorWithdraw(kitFor),
  collaboratorRemove(kitFor),
];
