// How dashboard-views counts the Person view's Needs you tile (Proposal R9.1, R9.52): which number
// each listed Issue belongs to, and the two numbers read from the tile's text.
import { deepEqual, equal } from 'node:assert/strict';
import { test } from 'node:test';
import { autoProblem } from '../../scenarios/dashboard/checks.ts';
import { countBefore, needsProblems, needsSplit } from '../../scenarios/dashboard/needs-tile.ts';

const issue = (n: number, ...labels: string[]) => ({ html_url: `https://github.com/o/exec/issues/${n}`, labels });

const plain = issue(1, 'request');
const paused = issue(2, 'pause');
const pending = issue(3, 'pending');
const both = issue(4, 'pause', 'pending');
const listed = [plain, paused, pending, both];

/** The problem an Issue with `pause` really gets when the page shows it as being repaired. */
const pauseProblem = autoProblem(both, [], [], 0);

test('with no Issue shown as being repaired, a pending Issue waits, one with pause too', () => {
  deepEqual(needsSplit(listed, []), { waiting: [pending, both], paused: [paused], repairing: [] });
});

test('a pending Issue validly shown as being repaired is in neither number', () => {
  deepEqual(needsSplit(listed, [{ issue: pending }]), { waiting: [both], paused: [paused], repairing: [pending] });
});

test('an Issue shown as being repaired although it may not be still waits', () => {
  deepEqual(needsSplit(listed, [{ issue: pending, problem: 'no Nibfin pending comment' }]), {
    waiting: [pending, both],
    paused: [paused],
    repairing: [],
  });
});

test('an Issue with both labels shown as being repaired is paused', () => {
  equal(pauseProblem, 'it has pause');
  deepEqual(needsSplit(listed, [{ issue: both, problem: pauseProblem }]), {
    waiting: [pending],
    paused: [paused, both],
    repairing: [],
  });
  deepEqual(needsSplit(listed, [{ issue: both }]).paused, [paused, both]);
});

const BUTTONS = 'Show waiting Show paused';
const expected = { waiting: [1, 2], paused: [1, 2, 3] };
const tile = (numbers: string, rest = BUTTONS) => `Needs you ${numbers} ${rest}`;
const note = (n: number) => `${n} repairing not counted: Nibfin is repairing ${n === 1 ? 'it' : 'them'} itself.`;

test('both numbers are read from the whole tile, with and without the note about repairs', () => {
  const numbers = '2 waiting for you 3 paused';
  for (const rest of [BUTTONS, `${note(1)} ${BUTTONS}`, `${note(4)} ${BUTTONS}`])
    deepEqual(needsProblems(tile(numbers, rest), expected), [], rest);
  deepEqual(
    needsProblems(tile('2 waiting for you 0 paused', 'Show waiting Show paused No other Issue is paused.'), {
      waiting: [1, 2],
      paused: [],
    }),
    [],
  );
});

test('only a standalone count directly before the whole word is read', () => {
  equal(countBefore('2 waiting for you 3 paused', 'paused'), 3);
  equal(countBefore('paused 3', 'paused'), undefined);
  equal(countBefore('#12 paused', 'paused'), undefined);
  equal(countBefore('3.1 paused', 'paused'), undefined);
  equal(countBefore('3 pausedX', 'paused'), undefined);
});

test('a wrong or missing number is named, also when the sum is right', () => {
  const waiting = (seen: string) => `${seen} directly before "waiting for you", expected 2`;
  const held = (seen: string) => `${seen} directly before "paused", expected 3`;
  const cases: [string, string[]][] = [
    ['1 waiting for you 3 paused', [waiting('1')]],
    ['2 waiting for you 4 paused', [held('4')]],
    ['3 waiting for you 2 paused', [waiting('3'), held('2')]],
    ['waiting for you 3 paused', [waiting('no number')]],
    ['2 waiting for you paused', [held('no number')]],
    ['5 pending or paused', [waiting('no number'), held('no number')]],
  ];
  for (const [numbers, problems] of cases)
    deepEqual(needsProblems(tile(numbers, `${note(1)} ${BUTTONS}`), expected), problems, numbers);
});
