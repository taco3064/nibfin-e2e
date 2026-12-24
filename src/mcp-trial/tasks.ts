/*
 * What the real Claude of the trial is asked (Proposal R8.48): tasks in the words of a user, which
 * name no tool and give no help beyond what the tools say themselves.
 */

/** The prompt; `repo` is the sandbox the tasks are about. */
export function trialPrompt(repo: string): string {
  return `I use Nibfin and have connected you to it. Please do these things for me, using only what the tools tell you:

1. Tell me what needs me right now.
2. Tell me how the repository ${repo} is doing.
3. Pick one Issue of ${repo} yourself and tell me where it stands.
4. Tell me how my stations are doing.
5. Plan one small piece of work for ${repo} (for example, a short addition to its README) up to the preview of the Issues it would create. Do not create them.

Writes are off in this trial. A call that is refused because writes are off is not a finding.

When you are done, tell me everything about the tools that you could not understand, that misled you, or that contradicted itself or another tool, and which tasks you could not finish. Answer with only one JSON object, in this form:

{"findings": [{"tool": "<the tool's name>", "problem": "<what was unclear, misleading or contradictory>", "expected": "<what you expected instead>"}], "unfinished": [{"task": "<the task>", "why": "<why you could not finish it>"}]}

Use an empty list when there is nothing to put in it.`;
}
