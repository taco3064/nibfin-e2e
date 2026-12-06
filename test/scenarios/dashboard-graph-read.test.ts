// The repo view's graph read and checked in a real Chrome (Proposal R9.3, R9.19, R9.21, R1.14):
// names come from the browser's accessibility tree, SVG naming forms included; a correct drawing
// without names fails; B's marker expands only through a point of its own, so a pause button or
// another control nested in a candidate is never pressed, and leaving the page fails.
import { deepEqual, equal, match, ok, rejects } from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import type { BrowserContext, Page } from 'playwright-core';
import { FIXTURES, fixtureTitle, graphFixtures, graphNames } from '../../scenarios/dashboard/checks.ts';
import type { FixtureKey, GraphFixture, GraphIssues } from '../../scenarios/dashboard/checks.ts';
import { browserLaunchOptions } from '../../scenarios/dashboard/support.ts';
import { checkGraph, readNames } from '../../scenarios/dashboard/views.ts';
import { childEnv } from '../../src/host/exec.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

type Key = Exclude<FixtureKey, 'E'>;
const NUMBERS: Record<Key, number> = { A: 1040, C: 1041, B: 1042, D: 1043, F: 1044, N: 1045, P: 1046 };
const repoOf = (key: Key) => (key === 'P' ? 'o/peer' : 'o/r');
const url = (key: Key) => `https://github.com/${repoOf(key)}/issues/${NUMBERS[key]}`;
const ISSUES: GraphIssues = {
  viewed: 'o/r',
  fixtures: graphFixtures(
    Object.fromEntries(
      FIXTURES.map(({ key }) => {
        const k = key as Key;
        return [k, { repo: repoOf(k), number: NUMBERS[k], title: fixtureTitle(k), html_url: url(k) }];
      }),
    ) as Parameters<typeof graphFixtures>[0],
  ),
};
const of = (key: Key) => ISSUES.fixtures.find((f) => f.key === key) as GraphFixture;
const WAITS = { drawMs: 1_500, redrawMs: 1_000 };

// Card places, in page pixels: [left, top]; every card is 200×120.
const AT: Partial<Record<Key, [number, number]>> = { A: [400, 20], B: [20, 300], D: [800, 20], F: [800, 300], N: [400, 450], P: [1000, 450] };
const OPEN = Object.keys(AT) as Key[];
const place = (k: Key) => `position:absolute;left:${AT[k]?.[0]}px;top:${AT[k]?.[1]}px;width:200px;height:120px`;
const link = (k: Key) => `<a href="${url(k)}">#${NUMBERS[k]}</a>`;
const card = (k: Key, extra = '', attrs = `aria-label="Issue #${NUMBERS[k]}"`) =>
  `<article ${attrs} style="${place(k)}"><h3>${fixtureTitle(k)}</h3>${link(k)}${extra}</article>`;
const svg = (content: string) => `<svg style="position:absolute;left:0;top:0" width="1300" height="650">${content}</svg>`;
const LINE = 'x1="120" y1="300" x2="500" y2="140" stroke="black"';
const EDGES = svg(
  `<g aria-label="#1042 blocked by #1040"><line ${LINE}/></g>` +
    '<path d="M220 360 L1000 510" stroke="black" fill="none"><title>o/peer#1046 blocks #1042</title></path>' +
    '<line x1="900" y1="300" x2="550" y2="140" stroke="black" aria-label="#1044 → #1040"/>',
);
const LISTS = `<p>#${NUMBERS.C} ${fixtureTitle('C')}</p>`;
/** A disclosure marker, which lists C once opened. */
const details = `<details><summary aria-label="#1042: 1 closed blocker">+1</summary>${LISTS}</details>`;
/** The graph with B's card given as `b`, the other cards named, and the edges. */
const graph = (b: string, edges = EDGES) =>
  `<div style="position:relative;width:1300px;height:650px">${edges}${OPEN.map((k) => (k === 'B' ? b : card(k))).join('')}</div>`;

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
    // The pages the tests leave for are answered locally, so nothing reaches the network.
    await context.route(/^https?:/, (route) => route.fulfill({ contentType: 'text/html', body: '<p>elsewhere</p>' }));
  } catch (error) {
    if (process.env.CI) throw error;
    skipped = `no browser could be launched: ${(error as Error).message.split('\n')[0]}`;
  }
});

after(async () => {
  await context?.close().catch(() => {});
});

/** Renders `body` on a fresh page; clicks on elements with `data-press` are recorded in `pressed`. */
async function render(t: { skip(m: string): void }, body: string): Promise<Page | undefined> {
  if (!page) {
    t.skip(skipped);
    return undefined;
  }
  await page.goto('http://dashboard.test/');
  await page.setContent(
    `<!doctype html><html><body style="margin:0"><script>window.pressed=[];window.hovered=[];` +
      `for (const [type, list] of [['click', 'pressed'], ['mouseover', 'hovered']])` +
      `addEventListener(type, (e) => { const at = e.target.closest('[data-press]'); if (at) window[list].push(at.dataset.press); }, true);` +
      `</script><main>${body}</main></body></html>`,
  );
  return page;
}
const recorded = (p: Page, list: 'pressed' | 'hovered') =>
  p.evaluate((name) => (globalThis as unknown as Record<string, string[]>)[name] as string[], list);

test('SVG elements named by aria-label or title are read with their names, hidden ones are not', async (t) => {
  const forms = [
    '<g aria-label="form 1"><rect width="9" height="9"/></g>',
    '<g><title>form 2</title><rect width="9" height="9"/></g>',
    '<path d="M0 0 L9 9" stroke="black" aria-label="form 3"/>',
    '<path d="M0 0 L9 9" stroke="black"><title>form 4</title></path>',
    '<line x1="0" y1="0" x2="9" y2="9" stroke="black" aria-label="form 5"/>',
    '<g role="graphics-symbol" aria-label="form 6"><rect width="9" height="9"/></g>',
    '<g role="img" aria-label="form 7"><rect width="9" height="9"/></g>',
    '<g aria-hidden="true" aria-label="hidden 1"><rect width="9" height="9"/></g>',
  ];
  const p = await render(t, `${svg(forms.join(''))}<div aria-hidden="true"><button>hidden 2</button></div>`);
  if (!p) return;
  const names = graphNames(await readNames(p), ISSUES);
  const found = names.entries.filter((_, i) => names.element(i)).map((e) => e.name);
  for (let i = 1; i <= 7; i++) ok(found.includes(`form ${i}`), `form ${i} in ${JSON.stringify(found)}`);
  ok(!found.some((n) => n.startsWith('hidden')), JSON.stringify(found));
});

for (const role of ['', 'role="group"', 'role="button" tabindex="0"', 'role="img"'])
  test(`a card named ${role || 'as an article'} that holds its Issue link is a node, and mentions are not`, async (t) => {
    const waiting = `<h4 aria-label="waits on #1040">Waiting on</h4><ul><li><a href="${url('A')}" aria-label="#1040">#1040</a></li></ul>`;
    const p = await render(t, card('B', waiting, `${role} aria-label="#1042"`) + card('A'));
    if (!p) return;
    const entries = await readNames(p);
    const names = graphNames(entries, ISSUES);
    deepEqual(names.nodes(of('B')).map((i) => entries[i]?.name), ['#1042']);
    deepEqual(names.nodes(of('A')).map((i) => entries[i]?.name), ['Issue #1040']);
  });

test('a graph with every name passes, and its disclosure marker is expanded to list C', async (t) => {
  const p = await render(t, graph(card('B', details)));
  if (!p) return;
  await checkGraph(p, ISSUES, WAITS);
  equal(p.url(), 'http://dashboard.test/');
});

test('names drawn after the repository is selected are waited for', async (t) => {
  const p = await render(
    t,
    `<div id="later"></div><template id="drawn">${graph(card('B', details))}</template>` +
      '<script>setTimeout(() => document.getElementById("later").append(document.getElementById("drawn").content), 400)</script>',
  );
  if (!p) return;
  await checkGraph(p, ISSUES, { ...WAITS, drawMs: 5_000 });
});

test('a correct drawing without names fails, naming the expected number and the names found', async (t) => {
  const unnamed = OPEN.map((k) => card(k, '', '')).join('');
  const p = await render(t, `${svg(`<line ${LINE}/>`)}${unnamed}<button>Open</button>`);
  if (!p) return;
  await rejects(checkGraph(p, ISSUES, WAITS), /^Error: R9\.3: expected a full node of fixture A \(#1040\).*; observed accessible names found: .*button "Open"/);
});

test('a drawn line joining two cards without a name is no edge', async (t) => {
  const p = await render(t, graph(card('B', details), svg(`<line ${LINE}/>`)));
  if (!p) return;
  await rejects(checkGraph(p, ISSUES, WAITS), /R9\.3: expected an edge from B \(#1042\) to its blocker A \(#1040\) whose accessible name contains both numbers; observed accessible names found: /);
});

test('a page that cannot be read fails with the read’s own error', async (t) => {
  const p = await render(t, '');
  if (!p) return;
  const other = await context?.newPage();
  await other?.close();
  await rejects(checkGraph(other as Page, ISSUES, WAITS), /R9\.3: expected the accessible names .*; observed the accessible names could not be read: "browserContext\.newCDPSession: /);
});

test('a hovered marker that lists C on hover passes', async (t) => {
  const marker =
    `<span role="img" aria-label="#1042 +1" onmouseover="this.nextElementSibling.hidden=false">+1</span><div hidden>${LISTS}</div>`;
  const p = await render(t, graph(card('B', marker)));
  if (!p) return;
  await checkGraph(p, ISSUES, WAITS);
});

test('a marker that leaves the page fails at once, naming it and the new URL', async (t) => {
  const marker = `<button aria-label="#1042: 1 closed" onclick="location.href='http://elsewhere.test/'">+1</button>`;
  const p = await render(t, graph(card('B', marker)));
  if (!p) return;
  await rejects(checkGraph(p, ISSUES, WAITS), /R9\.3: expected expanding .* to stay on the Dashboard; observed the marker button "#1042: 1 closed" left the Dashboard for http:\/\/elsewhere\.test\//);
});

test('a candidate that does not list C is followed by the next one', async (t) => {
  const first = '<button aria-label="1 run of #1042" data-press="runs">1</button>';
  const p = await render(t, graph(card('B', `${first}${details}`)));
  if (!p) return;
  await checkGraph(p, ISSUES, WAITS);
  deepEqual(await recorded(p, 'pressed'), ['runs']);
});

test('a marker that never lists C fails, naming what was done to each candidate', async (t) => {
  const p = await render(t, graph(card('B', '<button aria-label="#1042: 1 closed">+1</button><span role="img" aria-label="#1042 +1">+1</span>')));
  if (!p) return;
  await rejects(
    checkGraph(p, ISSUES, WAITS),
    /R9\.3: expected the expanded marker on B \(#1042\) to list C \(#1041\); observed tried button "#1042: 1 closed": clicked, image "#1042 \+1": hovered; accessible names found: /,
  );
});

/** A focusable B node with the count in its name, a pause button over its centre and an inner marker. */
const focusable = (marker: string) =>
  card(
    'B',
    '<button data-press="pause" aria-label="Pause #1042" style="position:absolute;left:40px;top:40px;width:120px;height:40px">pause</button>' +
      `<details style="position:absolute;bottom:0"><summary ${marker} data-press="marker">+1</summary>${LISTS}</details>`,
    'tabindex="0" aria-label="#1042, 1 closed blocker"',
  );

test('a node with the count in its name and an unnamed inner marker fails, pressing neither it nor pause', async (t) => {
  const p = await render(t, graph(focusable('')));
  if (!p) return;
  await rejects(checkGraph(p, ISSUES, WAITS), /R9\.3: expected a collapsed closed-blocker marker on B \(#1042\) whose accessible name contains its number and the collapsed count 1; observed accessible names found: /);
  deepEqual(await recorded(p, 'pressed'), []);
});

test('the same node with a named inner marker passes through that marker, never pressing pause', async (t) => {
  const p = await render(t, graph(focusable('aria-label="#1042: 1 closed"')));
  if (!p) return;
  await checkGraph(p, ISSUES, WAITS);
  deepEqual(await recorded(p, 'pressed'), ['marker']);
});

for (const nested of [
  '<button data-press="inner" style="position:absolute;inset:0;width:100%">pause</button>',
  '<span tabindex="0" data-press="inner" style="position:absolute;inset:0"></span>',
])
  test(`a candidate wholly covered by a nested ${nested.startsWith('<button') ? 'button' : 'focusable element'} is neither clicked nor hovered`, async (t) => {
    const covered = `<div role="group" aria-label="#1042 +1" style="position:relative;width:80px;height:30px">${nested}</div>`;
    const p = await render(t, graph(card('B', covered)));
    if (!p) return;
    await rejects(checkGraph(p, ISSUES, WAITS), /observed tried group "#1042 \+1": left alone, no point of its own; /);
    deepEqual([await recorded(p, 'pressed'), await recorded(p, 'hovered')], [[], []]);
  });

test('a control that draws a nested button over itself on hover is not clicked', async (t) => {
  const marker =
    '<div role="button" tabindex="0" aria-label="#1042 +1" style="position:relative;width:80px;height:30px" ' +
    `onmouseenter="this.insertAdjacentHTML('beforeend', '<button data-press=inner style=position:absolute;inset:0;width:100%>resume</button>')">+1</div>`;
  const p = await render(t, graph(card('B', marker)));
  if (!p) return;
  await rejects(checkGraph(p, ISSUES, WAITS), /hovered, not clicked: no point of its own once hovered; nothing was clicked or pressed because a control covers the re-found marker; hit button "resume"; covering control button "resume" inside the marker; the held node is still in the page; 1 element now named button "#1042 \+1"/);
  deepEqual(await recorded(p, 'pressed'), []);
});

/** A hidden copy of C's line, which the marker's click reveals. */
const HIDDEN_LISTS = `<div id="lists" hidden>${LISTS}</div>`;
const REVEAL = "document.getElementById('lists').hidden=false";

test('a marker that replaces itself with a same-named button on hover is found again, expanded and lists C', async (t) => {
  const swap =
    "if (!window.swapped) { window.swapped = 1; const c = this.cloneNode(true); c.removeAttribute('onmouseenter'); " +
    `c.setAttribute('onclick', "${REVEAL}"); this.replaceWith(c); }`;
  const marker = `<button aria-label="#1042: 1 closed" data-press="marker" onmouseenter="${swap.replace(/"/g, '&quot;')}">+1</button>${HIDDEN_LISTS}`;
  const p = await render(t, graph(card('B', marker)));
  if (!p) return;
  await checkGraph(p, ISSUES, WAITS);
  deepEqual(await recorded(p, 'pressed'), ['marker']);
});

test('a marker covered on hover by a non-interactive overlay is expanded by keyboard and lists C', async (t) => {
  const overlay =
    '<div role="tooltip" data-press="overlay" style="position:absolute;left:0;top:0;width:100%;height:100%;background:white">tip</div>';
  const cover = `if (!window.covered) { window.covered = 1; this.parentElement.insertAdjacentHTML('beforeend', '${overlay}'); }`;
  const marker = `<button aria-label="#1042: 1 closed" data-press="marker" onclick="${REVEAL}" onmouseenter="${cover.replace(/"/g, '&quot;')}">+1</button>${HIDDEN_LISTS}`;
  const p = await render(t, graph(card('B', marker)));
  if (!p) return;
  await checkGraph(p, ISSUES, WAITS);
  deepEqual(await recorded(p, 'pressed'), ['marker']);
});

test('an expanded marker below the viewport is scrolled to and the page scroll restored', async (t) => {
  const p = await render(t, `${graph(card('B'))}<div style="height:2000px"></div>${details}`);
  if (!p) return;
  await checkGraph(p, ISSUES, WAITS);
  match(String(await p.evaluate('window.scrollY')), /^0$/);
});

for (const [where, at] of [
  ['below the fold', 'left:20px;top:620px'],
  ['right of the edge', 'left:850px;top:20px'],
] as const)
  test(`a marker clipped ${where} of a scrolling graph inside the window is scrolled to, and back`, async (t) => {
    const marker = `<div style="position:absolute;${at};width:120px">${details}</div>`;
    const p = await render(
      t,
      `<div id="pane" style="position:relative;width:800px;height:500px;overflow:auto">${graph(card('B'))}${marker}</div>`,
    );
    if (!p) return;
    await checkGraph(p, ISSUES, WAITS);
    deepEqual(await p.evaluate('[pane.scrollLeft, pane.scrollTop, scrollX, scrollY]'), [0, 0, 0, 0]);
  });

for (const [form, folded] of [
  ['loose text', `#${NUMBERS.C} closed`],
  ['text split around an element', `Closed: <b>#${NUMBERS.C}</b> done`],
  ['a nested disclosure', `<details open><summary>#${NUMBERS.C}</summary></details>`],
] as const)
  test(`a disclosure marker that folds away ${form} lists C once opened`, async (t) => {
    const marker = `<details><summary aria-label="#1042: 1 closed">+1</summary>${folded}</details>`;
    const p = await render(t, graph(card('B', marker)));
    if (!p) return;
    await checkGraph(p, ISSUES, WAITS);
  });
