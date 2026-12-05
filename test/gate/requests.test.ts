import { deepEqual, equal } from 'node:assert/strict';
import { test } from 'node:test';
import { REQUESTS_VERSION, requestsFile, subsets } from '../../src/gate/requests.ts';
import type { Subject } from '../../src/gate/file.ts';

const env = { runId: '12', serverUrl: 'https://github.example', repository: 'taco3064/nibfin-e2e' };

test('subsets lists every non-empty subset by size, then by position, each in the given order', () => {
  deepEqual(subsets(['linux', 'macos', 'windows']), [
    ['linux'],
    ['macos'],
    ['windows'],
    ['linux', 'macos'],
    ['linux', 'windows'],
    ['macos', 'windows'],
    ['linux', 'macos', 'windows'],
  ]);
  deepEqual(subsets(['windows', 'linux']), [['windows'], ['linux'], ['windows', 'linux']]);
  deepEqual(subsets([]), []);
});

test('requestsFile keeps the subjects in order with their texts and the exact markers, and only the fields they have', () => {
  const calls: string[][] = [];
  const render = (some: readonly string[]) => (calls.push([...some]), `**Kind** in ${some.length}: ${some.join('+')}`);
  const subjects: Subject[] = [
    { title: 'Scenario failed: a', body: render(['macos', 'linux']), legs: { platforms: ['macos', 'linux'], render } },
    { title: 'Job failed: x', body: 'job body' },
    { title: 'Proposal updated', body: 'new', comment: 'again' },
  ];
  calls.length = 0;
  const doc = requestsFile(env, 3, undefined, subjects);
  equal(doc.version, REQUESTS_VERSION);
  equal(REQUESTS_VERSION, 1);
  deepEqual(doc.run, {
    id: '12',
    attempt: 3,
    url: 'https://github.example/taco3064/nibfin-e2e/actions/runs/12',
    marker: '<!-- nibfin-e2e:run 12 -->',
  });
  equal(doc.leg, null);
  deepEqual(doc.requests, [
    {
      title: 'Scenario failed: a',
      body: '**Kind** in 2: macos+linux',
      legs: {
        platforms: ['macos', 'linux'],
        markers: { macos: '<!-- nibfin-e2e:run 12 leg macos -->', linux: '<!-- nibfin-e2e:run 12 leg linux -->' },
        texts: [
          { platforms: ['macos'], text: '**Kind** in 1: macos' },
          { platforms: ['linux'], text: '**Kind** in 1: linux' },
          { platforms: ['macos', 'linux'], text: '**Kind** in 2: macos+linux' },
        ],
      },
    },
    { title: 'Job failed: x', body: 'job body' },
    { title: 'Proposal updated', body: 'new', comment: 'again' },
  ]);
  deepEqual(calls, [['macos'], ['linux'], ['macos', 'linux']]);
  deepEqual(Object.keys(doc.requests[1] ?? {}), ['title', 'body']);
  // It round-trips through JSON unchanged: no functions or undefined fields.
  deepEqual(JSON.parse(JSON.stringify(doc)), doc);
});

test('requestsFile names the leg in leg mode and writes an empty list when nothing is requested', () => {
  const doc = requestsFile(env, 1, { runner: 'host-w' }, []);
  deepEqual(doc.leg, { runner: 'host-w' });
  deepEqual(doc.requests, []);
  deepEqual(Object.keys(doc), ['version', 'run', 'leg', 'requests']);
});
