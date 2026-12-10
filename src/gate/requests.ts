import { E2E_REPO } from '../host/config.ts';
import type { Subject } from './file.ts';

/** The version of Nibfin Plus's public list format the gate writes (Proposal R13.12). */
export const REQUESTS_VERSION = 2;

/**
 * One entry of the public list: what Nibfin Plus files as a request, or as a comment on the Issue
 * `commentOn` names. Entries with one title and different platforms are sections of one Issue.
 */
export interface ListEntry {
  title: string;
  /** Text of the new request or of the comment, without markers. */
  body: string;
  /** The login to assign a new request to. */
  assignee?: string;
  /** `owner/repo#number` of the Issue to comment on instead of opening a request. */
  commentOn?: string;
  /** The leg whose section this entry is. */
  platform?: string;
}

/** The requests file `report --requests-out` writes: every request this run decided to open. */
export interface RequestsFile {
  version: typeof REQUESTS_VERSION;
  requests: ListEntry[];
}

/** Who a request is assigned to when no delivered Issue names one (Proposal R8.20). */
const REPOSITORY_OWNER = E2E_REPO.slice(0, E2E_REPO.indexOf('/'));

/**
 * The requests file for the subjects of one report run, in the order they are to be filed. A
 * failure built from leg results has one entry per platform, so Nibfin Plus can add only the legs
 * an Issue does not have yet.
 */
export function requestsFile(subjects: readonly Subject[]): RequestsFile {
  return {
    version: REQUESTS_VERSION,
    requests: subjects.flatMap((s) => {
      const entry = (body: string, platform?: string): ListEntry => ({
        title: s.title,
        body,
        assignee: s.assignee?.login ?? REPOSITORY_OWNER,
        ...(s.commentOn === undefined ? {} : { commentOn: s.commentOn }),
        ...(platform === undefined ? {} : { platform }),
      });
      const { legs } = s;
      return legs ? legs.platforms.map((p) => entry(legs.render([p]), p)) : [entry(s.body)];
    }),
  };
}
