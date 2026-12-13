import { WATCHED_REPOS } from '../host/config.ts';
import type { GitHub } from '../host/github.ts';
import type { RuleId } from '../types.ts';
import { parseShapeLine } from './citations.ts';
import { approvedShapes } from './impact.ts';

interface ScopeIssue {
  number: number;
  html_url?: string;
  body?: string | null;
  pull_request?: unknown;
}

/** An open `scope` Issue that lists a rule, and whether the line read is its own or its approved Shape's. */
export interface WaitingSource {
  url: string;
  line: 'Issue' | 'Shape';
}

/**
 * Per rule, the open `scope` Issues in the watched repositories whose `Proposal rules:` line
 * lists it: the Proposal is ahead of the implementation (Proposal R8.20). An Issue with an
 * approved Shape is read from the Shape's line only, even when that line is unusable; otherwise
 * from the Issue body's own line (Proposal R3.74). No other text is read. With more than one
 * marked Shape there is no single approved one, so the Issue marks nothing.
 */
export async function openScopeRules(gh: GitHub): Promise<Map<RuleId, WaitingSource[]>> {
  const out = new Map<RuleId, WaitingSource[]>();
  let login: string | undefined;
  let loginRead = false;
  for (const repo of WATCHED_REPOS) {
    const issues = await gh.list<ScopeIssue>(`/repos/${repo}/issues?state=open&labels=scope`);
    for (const issue of issues) {
      if (issue.pull_request) continue;
      if (!loginRead) {
        login = (await gh.rest<{ login?: string }>('GET', '/user')).data.login;
        loginRead = true;
      }
      const shapes = await approvedShapes(gh, repo, issue.number, login);
      if (shapes.length > 1) continue;
      const [shape] = shapes;
      const line = parseShapeLine((shape ? shape.body : issue.body) ?? '');
      if (line.state !== 'line') continue;
      const source: WaitingSource = {
        url: issue.html_url ?? `https://github.com/${repo}/issues/${issue.number}`,
        line: shape ? 'Shape' : 'Issue',
      };
      for (const id of line.ids) out.set(id, [...(out.get(id) ?? []), source]);
    }
  }
  return out;
}
