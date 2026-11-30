// The repo view graph read's node boxes (Proposal R9.3, R9.2, R9.19, R1.14): each open fixture's
// box is its own card, also when that card names its blockers in a "Waiting on" entry or a closed
// blocker's marker, by number only or repeating the title and link, and whatever the document
// order. A blocker named inside a dependent's card is a mention: it never becomes that blocker's
// box nor decides the graph root, and a fixture shown only as a mention gets no box and a reason.
// A pair without a joining segment still fails, naming both boxes, how each was chosen, the
// segment count and the ends that miss.
import { deepEqual, equal, match, ok } from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import type { BrowserContext, Page } from 'playwright-core';
import { EDGE_END_TOLERANCE_PX, edgeEndsDetail, fixtureTitle } from '../../scenarios/dashboard/checks.ts';
import type { FixtureKey, GraphIssue } from '../../scenarios/dashboard/checks.ts';
import { browserLaunchOptions } from '../../scenarios/dashboard/support.ts';
import { edgeFound, graphRead } from '../../scenarios/dashboard/views.ts';
import type { GraphArg, GraphFixture, GraphRead } from '../../scenarios/dashboard/views.ts';
import { childEnv } from '../../src/host/exec.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const REPO = 'https://github.com/o/r/issues';

const NUMBERS: Record<Exclude<FixtureKey, 'E'>, number> = { A: 1040, C: 1041, B: 1042, D: 1043, F: 1044, N: 1045, P: 1046 };
const BLOCKED_BY: Partial<Record<FixtureKey, FixtureKey[]>> = { B: ['A', 'C', 'P'], F: ['A'] };
const FIXTURES: GraphFixture[] = (Object.keys(NUMBERS) as Exclude<FixtureKey, 'E'>[]).map((k) => ({
  number: NUMBERS[k],
  title: fixtureTitle(k),
  blockedBy: (BLOCKED_BY[k] ?? []).map((b) => NUMBERS[b as Exclude<FixtureKey, 'E'>]),
  closed: k === 'C',
}));
const fx = (k: Exclude<FixtureKey, 'E'>): GraphIssue => FIXTURES.find((f) => f.number === NUMBERS[k]) as GraphIssue;
const [A, B, P] = [fx('A'), fx('B'), fx('P')];

// Card places, in page pixels: [left, top]; every card is 200×120.
const AT: Record<string, [number, number]> = { A: [400, 20], B: [20, 300], D: [800, 20], F: [800, 300], N: [400, 450], P: [1000, 450] };
const pos = (k: string) => `position:absolute;left:${AT[k]?.[0]}px;top:${AT[k]?.[1]}px;width:200px;height:120px`;
const track = '<ol><li>Shape</li><li>Deliver</li><li>Done</li></ol>';
const link = (k: Exclude<FixtureKey, 'E'>, text: string) => `<a href="${REPO}/${NUMBERS[k]}">${text}</a>`;
const card = (k: Exclude<FixtureKey, 'E'>, extra = '') =>
  `<article id="${k}" style="${pos(k)}"><h3>${fixtureTitle(k)}</h3>${link(k, `#${NUMBERS[k]}`)}${track}${extra}</article>`;
/** A "Waiting on" entry naming `keys`, by number only or repeating each title and link. */
const waiting = (keys: Exclude<FixtureKey, 'E'>[], titles: boolean) =>
  `<p>Waiting on</p><ul>${keys.map((k) => `<li>${link(k, titles ? `#${NUMBERS[k]} ${fixtureTitle(k)}` : `#${NUMBERS[k]}`)}</li>`).join('')}</ul>`;
/** Closed C collapsed into a small marker on its dependent B (R9.3). */
const cMarker = `<span title="closed blocker">${link('C', `#${NUMBERS.C}`)}</span>`;
const cardB = (titles: boolean) => card('B', `${waiting(['A', 'P'], titles)}${cMarker}`);
const cardF = (titles: boolean) => card('F', waiting(['A'], titles));
const line = (x1: number, y1: number, x2: number, y2: number) =>
  `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="black" />`;
// B's card top border to A's card bottom border, and F's to A's.
const EDGE_BA = line(120, 300, 500, 140);
const EDGE_FA = line(900, 300, 550, 140);
const svg = (lines: string) =>
  `<svg style="position:absolute;left:0;top:0" width="1300" height="650">${lines}</svg>`;
const graph = (cards: string, lines: string) =>
  `<div id="graph" style="position:relative;width:1300px;height:650px">${svg(lines)}${cards}</div>`;

let context: BrowserContext | undefined;
let page: Page | undefined;
let skipped = '';

/**
 * Launches Chrome the way `openPage` does: the Chrome channel, then `which google-chrome`. The work
 * directory name stays short because Chrome puts its singleton socket under it, and a Unix socket
 * path longer than about 107 bytes aborts Chrome on CI's deep checkout path.
 */
async function launch(): Promise<BrowserContext> {
  const { profileDir, options } = browserLaunchOptions(
    join(ROOT, '.e2e-work', 'tb-graph'),
    childEnv(process.env),
    {},
  );
  try {
    return await chromium.launchPersistentContext(profileDir, { ...options, channel: 'chrome' });
  } catch (error) {
    let path: string;
    try {
      path = execFileSync('which', ['google-chrome'], { encoding: 'utf8' }).trim();
    } catch {
      throw new Error(`cannot launch Google Chrome: ${(error as Error).message.split('\n')[0]}`, { cause: error });
    }
    return chromium.launchPersistentContext(profileDir, { ...options, executablePath: path });
  }
}

before(async () => {
  try {
    context = await launch();
    page = context.pages()[0] ?? (await context.newPage());
    page.setDefaultTimeout(5000);
    await page.setViewportSize({ width: 1400, height: 800 });
  } catch (error) {
    if (process.env.CI) throw error;
    skipped = `no browser could be launched: ${(error as Error).message.split('\n')[0]}`;
  }
});

after(async () => {
  await context?.close().catch(() => {});
});

/** Renders `body`, reads the graph with A and B as the ends, and returns the page and the read. */
async function readGraph(t: { skip(m: string): void }, body: string): Promise<[Page, GraphRead] | undefined> {
  if (!page) {
    t.skip(skipped);
    return undefined;
  }
  await page.setContent(`<!doctype html><html><body style="margin:0"><main>${body}</main></body></html>`);
  const arg: GraphArg = { fixtures: FIXTURES, ends: [A.number, B.number] };
  const got = (await page.evaluate(graphRead, arg)) as GraphRead;
  return [page, got];
}

/** The rectangle of the element `#id`, rounded as the read rounds it. */
async function rect(p: Page, id: string) {
  const r = await p.locator(`#${id}`).evaluate((e) => {
    const b = e.getBoundingClientRect();
    return { x: b.x, y: b.y, width: b.width, height: b.height };
  });
  const r1 = (v: number) => Math.round(v * 10) / 10;
  return { x: r1(r.x), y: r1(r.y), width: r1(r.width), height: r1(r.height) };
}

function box(read: GraphRead, n: number) {
  const got = new Map(read.boxes).get(n);
  ok(got, `a node box for #${n}; read ${JSON.stringify(read.boxes)}, missing ${JSON.stringify(read.missing)}`);
  const { how, ...geometry } = got;
  return { how, geometry };
}

for (const titles of [false, true])
  for (const bFirst of [false, true]) {
    const what = `${titles ? 'repeating titles and links' : 'by number only'}, B's card ${bFirst ? 'before' : 'after'} A's`;
    test(`B's box is B's card when it names its blockers in a Waiting-on entry (${what})`, async (t) => {
      const cards = bFirst
        ? `${cardB(titles)}${card('A')}${card('D')}${cardF(titles)}${card('N')}${card('P')}`
        : `${card('A')}${card('D')}${cardB(titles)}${cardF(titles)}${card('N')}${card('P')}`;
      const got = await readGraph(t, graph(cards, EDGE_BA + EDGE_FA));
      if (!got) return;
      const [p, read] = got;
      const b = box(read, B.number);
      deepEqual(b.geometry, await rect(p, 'B'));
      match(b.how, /^<article>, grown from its <h3> mark by title, \d+ marks of which 0 mentions, in the graph; stopped below <div> holding /);
      // A's box is A's card, not the mention inside B's or F's card.
      const a = box(read, A.number);
      deepEqual(a.geometry, await rect(p, 'A'));
      match(a.how, /of which 2 mentions, in the graph/);
      deepEqual(box(read, P.number).geometry, await rect(p, 'P'));
      equal(edgeFound(read, [B, A], FIXTURES), true);
      equal(edgeFound(read, [fx('F'), A], FIXTURES), true);
      // Closed C's marker inside B's card gets no box.
      deepEqual(new Map(read.missing).get(NUMBERS.C), 'closed: collapsed marker, no box');
    });
  }

test("a mention of A inside B's card is not A's box and does not decide the graph root", async (t) => {
  // B's card comes first, so its Waiting-on entry is the first element showing only A.
  const got = await readGraph(t, graph(`${cardB(true)}${card('A')}${card('P')}`, EDGE_BA));
  if (!got) return;
  const [p, read] = got;
  deepEqual(box(read, A.number).geometry, await rect(p, 'A'));
  // The root holds both cards, so the svg beside them is read; a root inside B's card reads none.
  equal(read.segments.length, 1);
  match(box(read, B.number).how, / in the graph;/);
  equal(edgeFound(read, [B, A], FIXTURES), true);
});

for (const titles of [false, true])
  test(`an open fixture shown only in B's Waiting-on entry gets no box and B keeps its card (${titles ? 'with' : 'without'} titles)`, async (t) => {
    const got = await readGraph(t, graph(`${card('A')}${cardB(titles)}${card('D')}${cardF(titles)}${card('N')}`, EDGE_BA));
    if (!got) return;
    const [p, read] = got;
    deepEqual(box(read, B.number).geometry, await rect(p, 'B'));
    equal(new Map(read.boxes).has(P.number), false);
    equal(new Map(read.missing).get(P.number), `only mentioned inside #${B.number}'s card`);
    equal(edgeFound(read, [B, A], FIXTURES), true);
    match(
      edgeEndsDetail([undefined, undefined], [], EDGE_END_TOLERANCE_PX, [undefined, new Map(read.missing).get(P.number)]),
      new RegExp(`and no node box \\(only mentioned inside #${B.number}'s card\\)`),
    );
  });

test('a pair without a joining segment fails, naming both boxes, how each was chosen and the ends that miss', async (t) => {
  // One segment stops in empty space, one joins A and D.
  const lines = line(700, 600, 500, 140) + line(600, 80, 800, 80);
  const got = await readGraph(t, graph(`${card('A')}${cardB(false)}${card('D')}${card('P')}`, lines));
  if (!got) return;
  const [, read] = got;
  equal(edgeFound(read, [B, A], FIXTURES), false);
  const boxes = new Map(read.boxes);
  const text = edgeEndsDetail([boxes.get(B.number), boxes.get(A.number)], read.segments);
  match(
    text,
    /^node boxes 20,300 200×120 \(<article>, grown from its <h3> mark by title, .*\) and 400,20 200×120 \(<article>, .*\); 2 segments read; /,
  );
  match(text, /ends missing a node box \(±12 px\): line \(700,600\)→\(500,140\), line \(600,80\)→\(800,80\)$/);
});

test('a layer wrapper holding two cards is never either fixture\'s box', async (t) => {
  const layer = `<div id="layer" style="position:absolute;left:0;top:0;width:1300px;height:150px">${card('A')}${card('D')}</div>`;
  const got = await readGraph(t, graph(`${layer}${cardB(false)}${card('P')}`, EDGE_BA));
  if (!got) return;
  const [p, read] = got;
  deepEqual(box(read, A.number).geometry, await rect(p, 'A'));
  deepEqual(box(read, fx('D').number).geometry, await rect(p, 'D'));
  equal(edgeFound(read, [B, A], FIXTURES), true);
});
