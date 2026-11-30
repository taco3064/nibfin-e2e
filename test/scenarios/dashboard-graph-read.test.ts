// The repo view graph read's node boxes (Proposal R9.3, R9.2, R9.19, R1.14): each open fixture's
// box is its own card, also when that card names its blockers in a "Waiting on" entry or a closed
// blocker's marker, by number only or repeating the title and link, and whatever the document
// order. A blocker named inside a dependent's card is a mention: it never becomes that blocker's
// box nor decides the graph root, and a fixture shown only as a mention gets no box and a reason.
// A pair without a joining segment still fails, naming the element the edges were read from, both
// boxes, how each was chosen, the segment count and the ends that miss. Edges drawn in a layer beside
// the node layer are read from the outermost ancestor showing the same fixture marks.
// A blocker from another repository is found by its own drawn node, never by a same-numbered
// Issue of the viewed repository; a visually hidden label is never a box, and a fixture shown only
// as hidden text or mentions fails as a missing node, not as a missing edge.
// Closed C's collapsed marker is read from B's box as the graph read chose it: a marker inside B's
// card or drawn beside it is found, a graph container, a wide control or an edge is never taken for
// it, a marker holding a link is only hovered, and no marker names where C appears instead.
import { deepEqual, doesNotMatch, equal, match, ok } from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import type { BrowserContext, Page } from 'playwright-core';
import {
  chooseClosedMarker,
  closedMarkerFailure,
  EDGE_END_TOLERANCE_PX,
  edgeEndsDetail,
  fixtureTitle,
} from '../../scenarios/dashboard/checks.ts';
import type { FixtureKey, GraphIssue, MarkerRead } from '../../scenarios/dashboard/checks.ts';
import { browserLaunchOptions } from '../../scenarios/dashboard/support.ts';
import { edgeFound, graphEdgeFailure, graphRead, markerRead } from '../../scenarios/dashboard/views.ts';
import type { GraphArg, GraphFixture, GraphRead, MarkerArg } from '../../scenarios/dashboard/views.ts';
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

/**
 * Renders `body`, reads the graph of the viewed repository o/r with A and B as the ends, and
 * returns the page and the read.
 */
async function readGraph(
  t: { skip(m: string): void },
  body: string,
  fixtures: GraphFixture[] = FIXTURES,
): Promise<[Page, GraphRead] | undefined> {
  if (!page) {
    t.skip(skipped);
    return undefined;
  }
  await page.setContent(`<!doctype html><html><body style="margin:0"><main>${body}</main></body></html>`);
  const arg: GraphArg = { fixtures, repo: 'o/r', ends: [A.number, B.number] };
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

// The layered graph (Proposal R9.3, R1.14): edges drawn in an edge svg beside the node layer, both
// inside one graph region, as a graph library draws them. The nodes' common ancestor is then the
// node layer, which holds no edge; the read must still find the edges in the sibling layer.
const path = (x1: number, y1: number, x2: number, y2: number) =>
  `<path d="M${x1} ${y1} L${x2} ${y2}" stroke="black" fill="none" />`;
const PATH_BA = path(120, 300, 500, 140);
const PATH_FA = path(900, 300, 550, 140);
/** A small stage icon inside a card: a short path whose ends both lie on that card. */
const glyph = '<svg style="position:absolute;right:4px;top:4px" width="16" height="16"><path d="M2 2 L14 14" stroke="black" /></svg>';
const gcard = (k: Exclude<FixtureKey, 'E'>, extra = '') => card(k, `${glyph}${extra}`);
/** An arrowhead marker, as edges use, drawn as a 10-unit path. */
const marker = '<defs><marker id="arrow" markerWidth="10" markerHeight="10"><path d="M0 0 L10 5 L0 10 z" /></marker></defs>';
const layered = (cards: string, paths: string, extra = '') =>
  `<div id="region" style="position:relative;width:1300px;height:650px">` +
  `<div id="nodes" style="position:absolute;left:0;top:0;width:1300px;height:650px">${cards}${extra}</div>` +
  `<svg id="edges" style="position:absolute;left:0;top:0" width="1300" height="650">${marker}${paths}</svg>` +
  `</div>`;
const layeredCards = `${gcard('A')}${gcard('D')}${card('B', `${glyph}${waiting(['A', 'P'], false)}${cMarker}`)}${card('F', `${glyph}${waiting(['A'], false)}`)}${gcard('P')}`;

/** Asserts the read found the layered edges and kept every box on its card. */
async function layeredFound(p: Page, read: GraphRead) {
  for (const k of ['A', 'B', 'F', 'P'] as const) deepEqual(box(read, NUMBERS[k]).geometry, await rect(p, k));
  match(box(read, B.number).how, / in the graph;/);
  equal(edgeFound(read, [B, A], FIXTURES), true);
  equal(edgeFound(read, [fx('F'), A], FIXTURES), true);
}

test('edges drawn in an edge layer beside the node layer are read, and card glyphs alone join no pair', async (t) => {
  const got = await readGraph(t, layered(layeredCards, PATH_BA + PATH_FA));
  if (!got) return;
  const [p, read] = got;
  await layeredFound(p, read);
  match(read.region, /^<[a-z]+>, \d+ levels? above the nodes' common ancestor <div> of #1040's and #1042's cards$/);
  // Each card's glyph is read as a segment with both ends on that card, and those alone join nothing.
  const cards = await Promise.all((['A', 'B', 'D', 'F', 'P'] as const).map((k) => rect(p, k)));
  const on = (q: { x: number; y: number }, r: { x: number; y: number; width: number; height: number }) =>
    q.x >= r.x && q.x <= r.x + r.width && q.y >= r.y && q.y <= r.y + r.height;
  const glyphs = read.segments.filter((s) => cards.some((r) => on(s.from, r) && on(s.to, r) && Math.abs(s.from.x - s.to.x) < 20));
  ok(glyphs.length >= 5, `card glyphs among the segments read: ${JSON.stringify(read.segments)}`);
  equal(edgeFound({ ...read, segments: glyphs }, [B, A], FIXTURES), false);
  equal(edgeFound({ ...read, segments: glyphs }, [fx('F'), A], FIXTURES), false);
});

test('a card naming no fixture, with its own icon, in the node layer does not hide the edge layer', async (t) => {
  const other = `<article style="position:absolute;left:1000px;top:20px;width:200px;height:120px"><h3>Unrelated work</h3><a href="${REPO}/9999">#9999</a>${glyph}</article>`;
  const got = await readGraph(t, layered(layeredCards, PATH_BA + PATH_FA, other));
  if (!got) return;
  const [p, read] = got;
  await layeredFound(p, read);
  match(read.region, /above the nodes' common ancestor <div>/);
});

test('a layered graph without a joining edge fails, naming the region read, both boxes and the ends that miss', async (t) => {
  const got = await readGraph(t, layered(layeredCards, path(700, 600, 650, 560)));
  if (!got) return;
  const [, read] = got;
  equal(edgeFound(read, [B, A], FIXTURES), false);
  const boxes = new Map(read.boxes);
  // Built as the repo view's R9.3 failure builds it.
  const text = `read in ${read.region}; ${edgeEndsDetail([boxes.get(B.number), boxes.get(A.number)], read.segments)}`;
  match(text, /^read in <[a-z]+>, \d+ levels? above the nodes' common ancestor <div> of #1040's and #1042's cards; /);
  match(text, /; node boxes 20,300 200×120 \(<article>, .*\) and 400,20 200×120 \(<article>, .*\); \d+ segments read; /);
  match(text, /ends missing a node box \(±12 px\): .*path \(700,600\)→\(650,560\)/);
});

test('the edge region stops below an ancestor holding a second copy of a fixture mark', async (t) => {
  const list = `<ul id="list" style="margin:0;width:300px"><li>${link('A', `#${NUMBERS.A}`)}</li></ul>`;
  const got = await readGraph(t, `${list}${layered(layeredCards, PATH_BA + PATH_FA)}`);
  if (!got) return;
  const [p, read] = got;
  await layeredFound(p, read);
  // <main> holds the list's copy of A as well, so the region is the graph region <div> one level up.
  equal(read.region, "<div>, 1 level above the nodes' common ancestor <div> of #1040's and #1042's cards");
});

// A blocker from another repository and visually hidden labels (Proposal R9.3, R9.2, R1.14), drawn
// as the Dashboard draws them: each node holds its card, whose heading shows `#n` (or
// `owner/repo#n` for another repository) and the title; a blocker's card names its dependent in a
// "Blocks" line; a Waiting-on chip shows the qualified number and keeps the title in a 1×1 clipped
// label; and a node may end with a 1×1 clipped label naming it.
const PEER = 'https://github.com/o/peer/issues';
const XFIXTURES: GraphFixture[] = FIXTURES.map((f) => (f.number === P.number ? { ...f, repo: 'o/peer' } : f));
const SR = 'position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0';
const sr = (text: string) => `<span style="${SR}">${text}</span>`;
const ref = (k: 'A' | 'B' | 'P') => (k === 'P' ? `o/peer#${NUMBERS.P}` : `#${NUMBERS[k]}`);
const href = (k: 'A' | 'B' | 'P') => `${k === 'P' ? PEER : REPO}/${NUMBERS[k]}`;
/** A Waiting-on chip: the qualified number drawn, the title only in a hidden label. */
const chip = (k: 'A' | 'P') =>
  `<li><a href="${href(k)}"><span>${k === 'P' ? ref(k) : `o/r#${NUMBERS[k]}`}</span>${sr(fixtureTitle(k))}</a></li>`;
/** A node as the Dashboard draws it: optional lines before the card, the card, and the trailing hidden label. */
const xnode = (k: 'A' | 'B' | 'P', inner: string, label: boolean, before = '') =>
  `<div id="${k}" style="${pos(k)}">${before}<article><h3><a href="${href(k)}"><span>${ref(k)}</span> ${fixtureTitle(k)}</a></h3>` +
  `${inner}</article>${label ? sr(ref(k)) : ''}</div>`;
const xA = (label: boolean) => xnode('A', '', label);
const xB = (label: boolean) => xnode('B', `<p>Waiting on</p><ul>${chip('A')}${chip('P')}</ul>`, label);
const xP = (label: boolean) => xnode('P', `<p><span>Blocks</span> #${NUMBERS.B}</p>`, label, '<p>Context: blocks a shown Issue</p>');
/** An unrelated Issue of the viewed repository with P's number. */
const decoy = `<article id="decoy" style="${pos('D')}"><h3>Unrelated work</h3><a href="${REPO}/${NUMBERS.P}">#${NUMBERS.P}</a></article>`;
// B's node right border to P's node left border.
const EDGE_BP = line(220, 360, 1000, 510);
const xEnd = (k: 'B' | 'P') => ({ key: k, number: NUMBERS[k], repo: k === 'P' ? 'o/peer' : 'o/r' });

for (const label of [true, false])
  test(`a blocker from another repository is found by its own drawn node and joined to B (${label ? 'with' : 'without'} hidden node labels)`, async (t) => {
    const got = await readGraph(t, graph(`${xA(label)}${decoy}${xB(label)}${xP(label)}`, EDGE_BA + EDGE_BP), XFIXTURES);
    if (!got) return;
    const [p, read] = got;
    const bp = box(read, P.number);
    deepEqual(bp.geometry, await rect(p, 'P'));
    match(bp.how, /^<div>, grown from its <h3> mark by title, 2 marks of which 1 mention, in the graph; /);
    if (label) match(bp.how, /; 1 hidden mark$/);
    else doesNotMatch(bp.how, /hidden/);
    const bb = box(read, B.number);
    deepEqual(bb.geometry, await rect(p, 'B'));
    match(bb.how, /^<div>, grown from its <h3> mark by title, 2 marks of which 1 mention, in the graph; /);
    deepEqual(box(read, A.number).geometry, await rect(p, 'A'));
    equal(edgeFound(read, [B, P], XFIXTURES), true);
    equal(edgeFound(read, [B, A], XFIXTURES), true);
    // With no segment, the failure is an edge miss naming both boxes, P by its qualified number.
    const failure = graphEdgeFailure({ ...read, segments: [] }, xEnd('B'), xEnd('P'), 'o/r');
    equal(failure.expected, `an edge from B (#${NUMBERS.B}) to its blocker P (o/peer#${NUMBERS.P}) that can be told apart`);
    match(failure.detail, /^read in <[a-z]+>.*; node boxes 20,300 200×120 \(<div>, .*\) and 1000,450 200×120 \(<div>, .*\); no segments read; /);
  });

test('a blocker from another repository is not taken from a same-numbered Issue of the viewed repository', async (t) => {
  const got = await readGraph(t, graph(`${xA(true)}${decoy}${xB(true)}`, EDGE_BA), XFIXTURES);
  if (!got) return;
  const [, read] = got;
  equal(new Map(read.boxes).has(P.number), false);
  equal(new Map(read.missing).get(P.number), `only mentioned inside #${B.number}'s card`);
});

test('a blocker shown only as hidden text and a Waiting-on mention has no node, and the failure says so', async (t) => {
  const got = await readGraph(t, graph(`${xA(true)}${xB(true)}${sr(ref('P'))}`, EDGE_BA + EDGE_BP), XFIXTURES);
  if (!got) return;
  const [, read] = got;
  equal(new Map(read.boxes).has(P.number), false);
  const why = `only hidden text (<span> 1×1) and mentioned inside #${B.number}'s card`;
  equal(new Map(read.missing).get(P.number), why);
  equal(edgeFound(read, [B, P], XFIXTURES), false);
  const failure = graphEdgeFailure(read, xEnd('B'), xEnd('P'), 'o/r');
  equal(failure.expected, `fixture P (o/peer#${NUMBERS.P}) as a full node in the repo view's graph, so its edge from B can be found`);
  equal(failure.detail, `P: no node (${why})`);
});

test('a hidden label beside a real node is never the box and is counted as hidden', async (t) => {
  const got = await readGraph(t, graph(`${sr(`#${NUMBERS.A}`)}${card('A')}${cardB(false)}${card('P')}`, EDGE_BA));
  if (!got) return;
  const [p, read] = got;
  const a = box(read, A.number);
  deepEqual(a.geometry, await rect(p, 'A'));
  match(a.how, /^<article>, grown from its <article> mark by title, 2 marks of which 1 mention, in the graph; .*; 1 hidden mark$/);
  equal(edgeFound(read, [B, A], FIXTURES), true);
});

// R9.3's collapsed closed-blocker marker on B, read from B's box as the graph read chose it.

/** Reads B's marker for C from the graph read's boxes, with B's box and how it was chosen. */
async function readMarker(p: Page, read: GraphRead): Promise<MarkerRead> {
  const arg: MarkerArg = {
    fixtures: FIXTURES,
    repo: 'o/r',
    boxes: read.boxes,
    b: B.number,
    c: NUMBERS.C,
    tol: EDGE_END_TOLERANCE_PX,
  };
  const got = (await p.evaluate(markerRead, arg)) as MarkerRead;
  return { ...got, box: new Map(read.boxes).get(B.number) };
}
const bEnd = { key: 'B', number: NUMBERS.B, repo: 'o/r' };
const cEnd = { key: 'C', number: NUMBERS.C, repo: 'o/r' };

test("a marker button inside B's card is chosen inside and clicked", async (t) => {
  const button = '<button aria-label="1 closed blocker" aria-expanded="false">+1</button>';
  const cards = `${card('A')}${card('B', `${waiting(['A', 'P'], false)}${button}`)}${card('P')}`;
  const got = await readGraph(t, graph(cards, EDGE_BA));
  if (!got) return;
  const [p, read] = got;
  deepEqual(box(read, B.number).geometry, await rect(p, 'B'));
  equal(new Map(read.missing).get(NUMBERS.C), 'closed: collapsed marker, no box');
  const chosen = chooseClosedMarker((await readMarker(p, read)).items);
  equal(chosen?.act, 'click');
  equal(chosen?.item.place, 'inside');
  equal(chosen?.item.role, 'button');
  equal(chosen?.item.name, '1 closed blocker');
  equal(chosen?.item.text, '+1');
});

test("a marker drawn beside B's card, outside it, is chosen as attached", async (t) => {
  // Touching B's right border (B spans 20–220 × 300–420), outside the article.
  const beside = '<button aria-expanded="false" style="position:absolute;left:222px;top:300px;width:40px;height:20px">+1 closed</button>';
  const cards = `${card('A')}${card('B', waiting(['A', 'P'], false))}${beside}${card('P')}`;
  const got = await readGraph(t, graph(cards, EDGE_BA));
  if (!got) return;
  const [p, read] = got;
  deepEqual(box(read, B.number).geometry, await rect(p, 'B'));
  equal(new Map(read.missing).get(NUMBERS.C), 'closed: collapsed marker, no box');
  const chosen = chooseClosedMarker((await readMarker(p, read)).items);
  equal(chosen?.act, 'click');
  equal(chosen?.item.place, 'attached');
  equal(chosen?.item.text, '+1 closed');
  match(chosen?.item.why ?? '', /^<button> 40×20 touching B's box$/);
});

test('a named graph container, a wide closed-blockers control and a named edge are never B\'s marker', async (t) => {
  const page = '<button>Open</button>';
  const cards = `${card('A')}${card('B', `${waiting(['A', 'P'], false)}${page}`)}${card('P')}`;
  // A control as wide as the graph overlapping B's bottom, and a short edge group ending on B's right border.
  const wide = '<button style="position:absolute;left:0;top:410px;width:1300px;height:30px">Show closed blockers</button>';
  const edge = '<g aria-label="closed blocker edge"><path d="M220 360 L250 330" stroke="black" fill="none" /></g>';
  const body =
    '<div id="graph" aria-label="Dependency graph – closed blockers collapsed" style="position:relative;width:1300px;height:650px">' +
    `${svg(EDGE_BA + edge)}${cards}${wide}</div>`;
  const got = await readGraph(t, body);
  if (!got) return;
  const [p, read] = got;
  deepEqual(box(read, B.number).geometry, await rect(p, 'B'));
  equal(edgeFound(read, [B, A], FIXTURES), true);
  const marker = await readMarker(p, read);
  equal(chooseClosedMarker(marker.items), undefined);
  const { detail } = closedMarkerFailure(marker, bEnd, cEnd, 'o/r');
  match(detail, /controls inside: button "Open"; attached: none; /);
  doesNotMatch(detail, /Show closed blockers|Dependency graph|closed blocker edge/);
  match(detail, new RegExp(`^B's node ${(await rect(p, 'B')).x},300 200×120 \\(<article>, grown from its <h3> mark by title`));
  match(detail, /C \(#1041\): nowhere on the page$/);
});

test("the closed-blocker span around a link to C in B's card is chosen by name and only hovered", async (t) => {
  const got = await readGraph(t, graph(`${card('A')}${cardB(false)}${card('P')}`, EDGE_BA));
  if (!got) return;
  const [p, read] = got;
  const marker = await readMarker(p, read);
  const chosen = chooseClosedMarker(marker.items);
  equal(chosen?.act, 'hover');
  equal(chosen?.item.name, 'closed blocker');
  equal(chosen?.item.at, undefined);
  // C's number is drawn inside B's node, in the link the span holds.
  ok(marker.c.some((s) => /^drawn text <a> /.test(s.how) && s.where === "inside B's node"), JSON.stringify(marker.c));
});

test('no marker on B names each place C appears and how: an accessible name in A\'s node and a tooltip', async (t) => {
  const named = `<span aria-label="after #${NUMBERS.C}">•</span>`;
  const tip = `<div role="tooltip" style="position:absolute;left:700px;top:600px">#${NUMBERS.C} closed</div>`;
  const cards = `${card('A', named)}${card('B', waiting(['A', 'P'], false))}${card('P')}${tip}`;
  const got = await readGraph(t, graph(cards, EDGE_BA));
  if (!got) return;
  const [p, read] = got;
  deepEqual(box(read, A.number).geometry, await rect(p, 'A'));
  const marker = await readMarker(p, read);
  equal(chooseClosedMarker(marker.items), undefined);
  const { detail } = closedMarkerFailure(marker, bEnd, cEnd, 'o/r');
  match(detail, new RegExp(`C \\(#1041\\): accessible name of <span> in #${NUMBERS.A}'s node, tooltip elsewhere$`));
});
