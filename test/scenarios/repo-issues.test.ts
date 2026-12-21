// The below-triage pause/resume read (Proposal R9.19, R9.20): the read-only repository's own
// Issue elements are awaited, and only controls inside them count, with one or many drawn; a long
// list's collapsed Issue groups and compact rows are opened to draw them.
import { deepEqual, equal, ok } from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import type { BrowserContext, Page } from 'playwright-core';
import { browserLaunchOptions, readRepoIssues, readRepoShown, registerIssueEngine } from '../../scenarios/dashboard/support.ts';
import { childEnv } from '../../src/host/exec.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const REPO = 'https://github.com/o/r/issues';
const TITLES = ['First open Issue', 'Second open Issue', 'Third open Issue'];
const OPTS = { drawMs: 1500, toggleMs: 500, maxRead: 2 };

const card = (n: number, buttons: string) =>
  `<article><h3>${TITLES[n - 1]}</h3><a href="${REPO}/${n}">#${n}</a>${buttons}</article>`;
const disabledPause = '<button disabled title="Needs triage permission">Pause</button>';

let context: BrowserContext | undefined;
let page: Page | undefined;
let skipped = '';

/**
 * Launches Chrome the way `openPage` does: the Chrome channel, then `which google-chrome`.
 * Its own profile directory, because test files run in parallel and a profile admits one browser.
 * The directory name is kept short: Chrome puts its singleton socket under `<base>/tmp/`, and a
 * Unix socket path longer than 107 bytes (as `test-browser-repo-issues` made it on CI) aborts Chrome.
 */
async function launch(): Promise<BrowserContext> {
  await registerIssueEngine();
  const { profileDir, options } = browserLaunchOptions(
    join(ROOT, '.e2e-work', 'tb-issues'),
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
  } catch (error) {
    if (process.env.CI) throw error;
    skipped = `no browser could be launched: ${(error as Error).message.split('\n')[0]}`;
  }
});

after(async () => {
  await context?.close().catch(() => {});
});

/** Renders `body` and returns the page, or undefined when the test is skipped. */
async function render(t: { skip(m: string): void }, body: string): Promise<Page | undefined> {
  if (!page) {
    t.skip(skipped);
    return undefined;
  }
  await page.setContent(`<!doctype html><html><body><main>${body}</main></body></html>`);
  return page;
}

test('no Issue element drawn reads as none drawn, even with a pause button elsewhere', async (t) => {
  const p = await render(t, `<p>Loading…</p>${disabledPause}`);
  if (!p) return;
  const r = await readRepoIssues(p, TITLES, OPTS);
  equal(r.drawn.length, 0);
  equal(r.reads.length, 0);
  equal(r.groupsOpened, 0);
  equal(r.rowsOpened, 0);
});

test('drawn Issues without a control are read for their buttons, bounded', async (t) => {
  const p = await render(
    t,
    card(1, '<button>Open</button><button disabled>Exclude</button>') + card(2, '') + card(3, '<button>Open</button>') +
      disabledPause,
  );
  if (!p) return;
  const r = await readRepoIssues(p, TITLES, OPTS);
  equal(r.drawn.length, 3);
  equal(await r.toggles.count(), 0);
  equal(r.reads.length, 2);
  equal(r.unread, 1);
  equal(r.reads[0]?.title, TITLES[0]);
  const names = r.reads[0]?.buttons?.map((b) => `${b.name}:${b.disabled}`);
  ok(names?.includes('Open:false') && names.includes('Exclude:true'), JSON.stringify(names));
  equal(r.reads[1]?.buttons?.length, 0);
});

test('one drawn Issue with a disabled control finds it', async (t) => {
  const p = await render(t, card(1, disabledPause));
  if (!p) return;
  const r = await readRepoIssues(p, TITLES, OPTS);
  equal(r.drawn.length, 1);
  equal(await r.toggles.count(), 1);
  ok(await r.toggles.first().isDisabled());
  equal(r.reads.length, 0);
});

test('several drawn Issues, each with a disabled control, find them all', async (t) => {
  const resume = '<button disabled>Resume</button>';
  const p = await render(t, card(1, disabledPause) + card(2, resume) + card(3, disabledPause));
  if (!p) return;
  const r = await readRepoIssues(p, TITLES, OPTS);
  equal(r.drawn.length, 3);
  const n = await r.toggles.count();
  equal(n, 3);
  for (let i = 0; i < n; i++) ok(await r.toggles.nth(i).isDisabled());
});

test('an Issue drawn after a delay is awaited', async (t) => {
  const p = await render(t, '');
  if (!p) return;
  // A page script, so the test needs no DOM types: draws the card 300 ms after the read starts.
  await p.evaluate(`setTimeout(() => { document.querySelector('main').innerHTML = ${JSON.stringify(card(2, disabledPause)).replace(/</g, '\\u003c')}; }, 300)`);
  const r = await readRepoIssues(p, TITLES, OPTS);
  equal(r.drawn.length, 1);
  equal(r.drawn[0]?.title, TITLES[1]);
  equal(await r.toggles.count(), 1);
});

// A long list of Issues without dependencies, drawn the way the repo view draws one: a collapsed
// group per stage ("Not started · 8 Issues") whose rows are mounted only once it opens, and in it a
// compact row per Issue (a collapsed button naming the Issue, and its link) whose full item, with a
// disabled Pause and its reason, is mounted only once that row opens. `extra` is drawn after the
// groups; every click on a button is recorded in `window.clicks` by its name. The script is a block,
// because `setContent` keeps the window and a repeated top-level `const` would not run again.
const LONG = Array.from({ length: 12 }, (_, i) => `Compact Issue ${String.fromCharCode(65 + i)}`);
const compactList = (extra = '') => `<h2>Dependency graph</h2>
<p>· 0 shown as context Succeeded Failed Skipped or cancelled Running</p>
<h3>Issues without dependencies</h3><div id="groups"></div>${extra}
<script>
{
  window.clicks = [];
  document.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (b) window.clicks.push(b.getAttribute('aria-label') || b.textContent);
  }, true);
  const titles = ${JSON.stringify(LONG)};
  const item = (n, t) => '<article><h3>' + t + '</h3><a href="${REPO}/' + n + '">#' + n + '</a>' +
    '<button disabled aria-describedby="why-' + n + '">Pause</button><p id="why-' + n + '">Needs triage permission on o/r</p></article>';
  const toggle = (b, open, close) => b.addEventListener('click', () => {
    const was = b.getAttribute('aria-expanded') === 'true';
    b.setAttribute('aria-expanded', String(!was));
    (was ? close : open)();
  });
  for (const [label, ts, base] of [['Not started', titles.slice(0, 8), 1], ['Paused', titles.slice(8), 9]]) {
    const wrap = document.createElement('div');
    const g = document.createElement('button');
    g.setAttribute('aria-expanded', 'false');
    g.textContent = label + ' · ' + ts.length + ' Issues';
    wrap.append(g);
    document.getElementById('groups').append(wrap);
    toggle(g, () => {
      const ul = document.createElement('ul');
      ts.forEach((t, i) => {
        const n = base + i;
        const li = document.createElement('li');
        li.innerHTML = '<div><button aria-expanded="false" aria-label="#' + n + ' ' + t + ', stage ' + label +
          ', No runs"><span>#' + n + '</span> <span>' + t + '</span></button><a href="${REPO}/' + n + '">#' + n + ' on GitHub</a></div>';
        toggle(li.querySelector('button'), () => li.insertAdjacentHTML('beforeend', item(n, t)), () => li.querySelector('article').remove());
        ul.append(li);
      });
      wrap.append(ul);
    }, () => wrap.querySelector('ul').remove());
  }
}
</script>`;
const LONG_OPTS = { drawMs: 3000, toggleMs: 2500, maxRead: 2 };
const clicks = (p: Page) => p.evaluate('window.clicks') as Promise<string[]>;

test('Issues in collapsed groups and compact rows are opened and their disabled controls found', async (t) => {
  const popover = '<button aria-expanded="false">More options</button><button aria-expanded="false">Show 3 runs</button>';
  const p = await render(t, compactList(popover));
  if (!p) return;
  const r = await readRepoIssues(p, LONG, LONG_OPTS);
  equal(r.groupsOpened, 2);
  equal(r.drawn.length, 12);
  equal(r.rowsOpened, 2);
  const n = await r.toggles.count();
  equal(n, 2);
  for (let i = 0; i < n; i++) ok(await r.toggles.nth(i).isDisabled());
  equal(r.reads.length, 0);
  const clicked = await clicks(p);
  deepEqual(clicked.slice(0, 2), ['Not started · 8 Issues', 'Paused · 4 Issues']);
  ok(clicked.slice(2).every((c) => /^#\d+ Compact Issue [AB], stage/.test(c)), JSON.stringify(clicked));
  ok(!clicked.includes('More options') && !clicked.includes('Show 3 runs'), JSON.stringify(clicked));
});

test('a collapsed group of other Issues is opened but still reads as none of the expected drawn', async (t) => {
  const p = await render(t, compactList());
  if (!p) return;
  const r = await readRepoIssues(p, TITLES, { ...OPTS, drawMs: 1000 });
  equal(r.drawn.length, 0);
  equal(r.groupsOpened, 2);
  equal(r.rowsOpened, 0);
});

test('uncollapsed cards open nothing and are read as before', async (t) => {
  const p = await render(t, card(1, disabledPause) + card(2, '<button aria-expanded="false">Runs</button>'));
  if (!p) return;
  const r = await readRepoIssues(p, TITLES, OPTS);
  equal(r.drawn.length, 2);
  equal(await r.toggles.count(), 1);
  equal(r.groupsOpened, 0);
  equal(r.rowsOpened, 0);
});

test('what the view shows is read: Issue links, headings, collapsed disclosures, status and Issue elements', async (t) => {
  const other = '<ul><li><a href="https://github.com/x/y/issues/4">#4 elsewhere</a></li></ul>';
  const p = await render(
    t,
    compactList(`${other}<div role="status">Reading open Issues…</div><div role="alert" hidden>gone</div>`),
  );
  if (!p) return;
  const before = await readRepoShown(p, 'O/R');
  deepEqual(before, {
    links: 0,
    linkTexts: [],
    headings: ['Dependency graph', 'Issues without dependencies'],
    collapsed: ['Not started · 8 Issues', 'Paused · 4 Issues'],
    status: ['Reading open Issues…'],
    elements: 1,
  });
  await p.getByRole('button', { name: 'Not started · 8 Issues' }).click();
  const after = await readRepoShown(p, 'o/r');
  equal(after?.links, 8);
  equal(after?.elements, 9, 'the other repository\'s Issue element counts too');
  equal(after?.linkTexts.length, 3);
  ok(after?.linkTexts[0]?.startsWith('#1 Compact Issue A'), JSON.stringify(after));
  equal(after?.collapsed[0], 'Paused · 4 Issues', 'Issue groups are named first');
  equal(after?.collapsed.length, 8);
});
