// A Nibfin run that stopped because its Issue was closed (result `ISSUE_CLOSED`). It is not a
// failure (Proposal R4.58), and the Dashboard shows it as the neutral 「已停止：Issue 已關閉」,
// without failure colour or wording and outside the failure count (Proposal R9.76). The health
// light, the run list and the run statistics all recognize such a run here.

/** The raw result code of such a run, as `status --json` gives it. */
export const STOPPED_RESULT = 'ISSUE_CLOSED';

/**
 * The stopped wording, in either language: the stop and the closed Issue together, since a lone
 * "Stopped" does not give the reason. No rule fixes the English wording, so it is loose.
 */
const STOPPED_WORDING = /已停止\D{0,12}已關閉|\bstopped\b\D{0,24}\bclosed\b/i;

/** The result code as a word of its own, so another code that ends in it (`PLAN_ISSUE_CLOSED`) is not it. */
const STOPPED_CODE = new RegExp(`(?<![\\w-])${STOPPED_RESULT}(?![\\w-])`, 'i');

/** Whether `text` says in words that the run stopped because its Issue was closed; a bare code does not. */
export const namesStoppedWording = (text: string): boolean => STOPPED_WORDING.test(text);

/** Whether `text` names a run stopped by its closed Issue, by the stopped wording or by the code. */
export const namesStoppedRun = (text: string): boolean => STOPPED_WORDING.test(text) || STOPPED_CODE.test(text);
