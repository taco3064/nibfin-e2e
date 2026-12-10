import { deepEqual, equal } from 'node:assert/strict';
import { test } from 'node:test';
import { REQUESTS_VERSION, requestsFile } from '../../src/gate/requests.ts';
import type { Subject } from '../../src/gate/file.ts';

test('requestsFile writes one entry per platform of a leg-built subject, with only the public fields', () => {
  const calls: string[][] = [];
  const render = (some: readonly string[]) => (calls.push([...some]), `**Kind** in ${some.length}: ${some.join('+')}`);
  const subjects: Subject[] = [
    {
      title: 'Scenario failed: a',
      body: 'all legs',
      legs: { platforms: ['windows', 'linux'], render },
      assignee: { login: 'alice', from: 'https://github.com/o/r/issues/1' },
      commentOn: 'taco3064/nibfin-core#4',
    },
    { title: 'Job failed: x', body: 'job body' },
    { title: 'Spec updated', body: 'new' },
  ];
  const doc = requestsFile(subjects);
  equal(doc.version, REQUESTS_VERSION);
  equal(REQUESTS_VERSION, 2);
  deepEqual(Object.keys(doc), ['version', 'requests']);
  const covered = { title: 'Scenario failed: a', assignee: 'alice', commentOn: 'taco3064/nibfin-core#4' };
  deepEqual(doc.requests, [
    { ...covered, body: '**Kind** in 1: windows', platform: 'windows' },
    { ...covered, body: '**Kind** in 1: linux', platform: 'linux' },
    // With no delivered Issue to name one, the e2e repository's owner is assigned.
    { title: 'Job failed: x', body: 'job body', assignee: 'taco3064' },
    { title: 'Spec updated', body: 'new', assignee: 'taco3064' },
  ]);
  deepEqual(calls, [['windows'], ['linux']]);
  // It round-trips through JSON unchanged: no functions or undefined fields.
  deepEqual(JSON.parse(JSON.stringify(doc)), doc);
});

test('requestsFile writes an empty list when nothing is requested', () => {
  deepEqual(requestsFile([]), { version: 2, requests: [] });
});
