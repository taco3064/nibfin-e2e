// The Dashboard scenarios' repo-view operation lookup (Proposal R9.12, R9.15, R9.16): Init on a
// repository not using Nibfin yet, typed by hand as OWNER/REPO, and the buttons of the open repository.
import { deepEqual, equal, match, ok, rejects } from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import type { BrowserContext, Page } from 'playwright-core';
import { repoOperation, setField } from '../../scenarios/dashboard/operations.ts';
import {
  browserLaunchOptions,
  describeRepoList,
  mustRepoButton,
  openRepo,
  registerIssueEngine,
  repoOptions,
  selectRepo,
} from '../../scenarios/dashboard/support.ts';
import { childEnv } from '../../src/host/exec.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

let context: BrowserContext | undefined;
let page: Page | undefined;
let skipped = '';

/**
 * Launches Chrome the way `openPage` does: the Chrome channel, then `which google-chrome`.
 * Its own profile directory, because test files run in parallel and a profile admits one browser.
 * The directory name is kept short: Chrome puts its singleton socket under `<base>/tmp/`, and a
 * Unix socket path longer than 107 bytes (as `test-browser-repo-operation` made it on CI) aborts Chrome.
 */
async function launch(): Promise<BrowserContext> {
  await registerIssueEngine();
  const { profileDir, options } = browserLaunchOptions(
    join(ROOT, '.e2e-work', 'tb-repo'),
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

/**
 * A repo view modelled on the Dashboard's picker: collapsed to `Repository<name>` (two adjacent
 * spans, no space between them) with a Change button; expanded, a search filter first and then
 * the hand-entry OWNER/REPO form. The view offers Upgrade on `o/sandbox` and Init plus a
 * "Not in Nibfin" marker on any other; with `initNowhere`, Upgrade on every one.
 * With `issueFilter`, a "Search Issues" box like the dependency graph's sits outside the picker;
 * with `listOnly`, the expanded picker shows only its list, with no box at all.
 * With `delayMs`, a submitted repository collapses the picker back to the previous one, which
 * stays shown with its buttons until the new one appears after that delay; with `ignoreSubmit`,
 * the previous one stays shown for good.
 * The expanded list holds one button per item of `entries` (default `o/sandbox`): a label is the
 * button's text; a `Badged` entry is drawn as the Dashboard draws one, its name in one span and
 * each badge in its own span after it, with no whitespace between them. With `pressed`, every
 * entry carries aria-pressed and the one naming `pressed` is marked pressed. With
 * `entriesDelayMs`, the list is empty at first and filled after that delay. With `outsideLink`,
 * a link named for that repository sits outside the picker.
 * With `openAtStart`, the picker starts expanded, so no Change button is shown; with `pickerDelayMs`,
 * the picker is empty at first and drawn collapsed after that delay. With `activeTab`, a tab list
 * of the three views sits above the view, with that view's tab selected.
 */
function repoView(
  open: string,
  initNowhere = false,
  {
    issueFilter = false,
    listOnly = false,
    delayMs = 0,
    ignoreSubmit = false,
    entries = ['o/sandbox'],
    pressed,
    entriesDelayMs = 0,
    outsideLink,
    openAtStart = false,
    pickerDelayMs = 0,
    activeTab,
  }: {
    issueFilter?: boolean;
    listOnly?: boolean;
    delayMs?: number;
    ignoreSubmit?: boolean;
    entries?: (string | Badged)[];
    pressed?: string;
    entriesDelayMs?: number;
    outsideLink?: string;
    openAtStart?: boolean;
    pickerDelayMs?: number;
    activeTab?: 'person' | 'repo' | 'runner';
  } = {},
): string {
  return `${activeTab ? tabs(activeTab) : ''}<main>
  ${issueFilter ? '<section id="graph"><input type="search" aria-label="Search Issues"></section>' : ''}
  ${outsideLink ? `<nav><a href="#">${outsideLink}</a></nav>` : ''}
  <section id="picker"></section>
  <section id="ops"></section>
  <script>
    // A block, because setContent keeps the window, so top-level names would be declared twice.
    {
    const picker = document.getElementById('picker');
    const ops = document.getElementById('ops');
    let current;
    const entries = ${JSON.stringify(entries)};
    const pressed = ${JSON.stringify(pressed ?? null)};
    function list() {
      const ul = document.createElement('ul');
      const fill = () => {
        for (const e of entries) {
          const li = document.createElement('li');
          const b = document.createElement('button');
          b.type = 'button';
          if (typeof e === 'string') b.textContent = e;
          else {
            const name = document.createElement('span');
            name.textContent = e.name;
            const badges = document.createElement('span');
            for (const t of e.badges) {
              const badge = document.createElement('span');
              badge.textContent = t;
              badges.append(badge);
            }
            b.append(name, badges);
            if (e.ariaLabel) b.setAttribute('aria-label', e.ariaLabel);
          }
          if (pressed !== null) b.setAttribute('aria-pressed', String((typeof e === 'string' ? e : e.name) === pressed));
          li.append(b);
          ul.append(li);
        }
      };
      if (${entriesDelayMs} > 0) setTimeout(fill, ${entriesDelayMs});
      else fill();
      return ul;
    }
    function show(repo) {
      current = repo;
      picker.innerHTML =
        '<p><span>Repository</span><span id="name"></span></p><button type="button" id="change">Change</button>';
      picker.querySelector('#name').textContent = repo;
      picker.querySelector('#change').onclick = expand;
      const adopted = ${initNowhere} || repo === 'o/sandbox';
      ops.innerHTML = '<button type="button">Refresh</button>' +
        (adopted
          ? '<button type="button">Upgrade</button>'
          : '<button type="button">Not in Nibfin</button><button type="button">Init</button>');
    }
    function expand() {
      if (${listOnly}) {
        picker.replaceChildren(list());
        return;
      }
      picker.innerHTML =
        '<input type="search" aria-label="Search repositories"><ul></ul>' +
        '<form aria-label="Open another repository"><input type="text" aria-label="Repository" placeholder="OWNER/REPO">' +
        '<button type="submit">Open</button></form>';
      picker.querySelector('ul').replaceWith(list());
      picker.querySelector('form').onsubmit = (e) => {
        e.preventDefault();
        const next = picker.querySelector('input[type=text]').value;
        if (${ignoreSubmit}) show(current);
        else if (${delayMs} > 0) {
          show(current);
          setTimeout(() => show(next), ${delayMs});
        } else show(next);
      };
    }
    current = ${JSON.stringify(open)};
    if (${openAtStart}) expand();
    else if (${pickerDelayMs} > 0) setTimeout(() => show(current), ${pickerDelayMs});
    else show(current);
    }
  </script>
</main>`;
}

/** A picker entry drawn with badges after its name; `ariaLabel` gives the button that aria-label. */
interface Badged {
  name: string;
  badges: string[];
  ariaLabel?: string;
}

/** A tab list of the three views, with `active`'s tab selected. */
function tabs(active: 'person' | 'repo' | 'runner'): string {
  const tab = (view: string, name: string) =>
    `<button type="button" role="tab" aria-selected="${view === active}">${name}</button>`;
  return `<div role="tablist">${tab('person', 'Person')}${tab('repo', 'Repositories')}${tab('runner', 'Runners')}</div>`;
}

async function render(t: { skip(m: string): void }, body: string): Promise<Page | undefined> {
  if (!page) {
    t.skip(skipped);
    return undefined;
  }
  await page.setContent(`<!doctype html><html><body>${body}</body></html>`);
  return page;
}

/** The button the fake view shows only on an adopted repository, whose own lookup shows which repository is open. */
const UPGRADE = /^upgrade\b/i;
async function adoptedButton(p: Page, repo: string) {
  await selectRepo(p, repo);
  return mustRepoButton(p, UPGRADE, 'R9.12', repo);
}

test('a button of the adopted repository is found, and Init on one typed as not using Nibfin', async (t) => {
  const p = await render(t, repoView('o/sandbox'));
  if (!p) return;
  equal(await (await adoptedButton(p, 'o/sandbox')).innerText(), 'Upgrade');
  equal(await (await repoOperation(p, 'o/new', 'init', 'R9.12')).innerText(), 'Init');
  ok((await p.locator('#picker').innerText()).includes('o/new'), 'the typed repository is open');
  equal(await p.getByRole('button', { name: 'Upgrade' }).count(), 0);
});

test('Init offered nowhere fails R9.12 naming the selected repository and the buttons shown', async (t) => {
  const p = await render(t, repoView('o/sandbox', true));
  if (!p) return;
  await rejects(repoOperation(p, 'o/new', 'init', 'R9.12'), (error: Error) => {
    match(
      error.message,
      /^R9\.12: expected a \/\^init\\b\/i button in the repo view of o\/new; observed none; the view shows o\/new as the open repository, with no not-using-Nibfin marker; buttons shown:/,
    );
    ok(error.message.includes('"Change"'), error.message);
    ok(error.message.includes('"Upgrade"'), error.message);
    return true;
  });
});

test('selectRepo still selects by label in a picker that is only a select', async (t) => {
  const p = await render(
    t,
    '<select aria-label="Repository"><option>o/a</option><option>o/b</option></select>',
  );
  if (!p) return;
  await selectRepo(p, 'o/b');
  equal(await p.locator('select').inputValue(), 'o/b');
});

test('selectRepo still opens a typed repository in a picker that is only the hand-entry box', async (t) => {
  const p = await render(
    t,
    `<form><input type="text" aria-label="Repository" placeholder="OWNER/REPO"><button type="submit">Open</button></form>
     <p><span>Repository</span><span id="open"></span></p>
     <script>
       document.querySelector('form').onsubmit = (e) => {
         e.preventDefault();
         document.getElementById('open').textContent = document.querySelector('input').value;
       };
     </script>`,
  );
  if (!p) return;
  await selectRepo(p, 'o/typed');
  equal(await p.locator('#open').innerText(), 'o/typed');
});

test('selectRepo expands the collapsed picker and leaves an Issue filter outside it empty', async (t) => {
  const p = await render(t, repoView('o/sandbox', false, { issueFilter: true }));
  if (!p) return;
  const filter = p.getByRole('searchbox', { name: 'Search Issues' });
  equal(await (await repoOperation(p, 'o/new', 'init', 'R9.12')).innerText(), 'Init');
  ok((await p.locator('#picker').innerText()).includes('o/new'), 'the typed repository is open');
  equal(await filter.inputValue(), '');
  equal(await (await adoptedButton(p, 'o/sandbox')).innerText(), 'Upgrade');
  equal(await filter.inputValue(), '');
});

test('selectRepo fails naming the repository when the expanded picker shows no repository box', async (t) => {
  const p = await render(t, repoView('o/sandbox', false, { issueFilter: true, listOnly: true }));
  if (!p) return;
  await rejects(selectRepo(p, 'o/new'), (error: Error) => {
    ok(error.message.includes('o/new'), error.message);
    match(error.message, /no repository box/);
    return true;
  });
  equal(await p.getByRole('searchbox', { name: 'Search Issues' }).inputValue(), '');
});

test('selectRepo skips an unnamed combobox outside the picker and uses the hand-entry box', async (t) => {
  const p = await render(
    t,
    `<select><option>Stage</option><option>Shape</option></select>
     <form><input type="text" aria-label="Repository" placeholder="OWNER/REPO"><button type="submit">Open</button></form>
     <p><span>Repository</span><span id="open"></span></p>
     <script>
       document.querySelector('form').onsubmit = (e) => {
         e.preventDefault();
         document.getElementById('open').textContent = document.querySelector('input').value;
       };
     </script>`,
  );
  if (!p) return;
  await selectRepo(p, 'o/typed');
  equal(await p.locator('#open').innerText(), 'o/typed');
  equal(await p.locator('select').inputValue(), 'Stage');
});

test('selectRepo clicks the matching option of a combobox inside a repository-named group', async (t) => {
  const p = await render(
    t,
    `<div role="group" aria-label="Repository picker">
       <input role="combobox" aria-expanded="false" aria-controls="lb">
       <ul role="listbox" id="lb"><li role="option">o/a</li><li role="option">o/b</li></ul>
     </div>
     <p id="open"></p>
     <script>
       for (const o of document.querySelectorAll('[role=option]'))
         o.onclick = () => {
           for (const x of document.querySelectorAll('[role=option]')) x.removeAttribute('aria-selected');
           o.setAttribute('aria-selected', 'true');
           document.getElementById('open').textContent = o.textContent;
         };
     </script>`,
  );
  if (!p) return;
  await selectRepo(p, 'o/b');
  equal(await p.locator('#open').innerText(), 'o/b');
});

test('switching from a repository not using Nibfin finds Upgrade only once the view shows the new one', async (t) => {
  const p = await render(t, repoView('o/new', false, { delayMs: 1500 }));
  if (!p) return;
  const started = Date.now();
  await selectRepo(p, 'o/sandbox');
  ok(Date.now() - started >= 1000, 'selectRepo waited for the delayed view');
  equal(await p.locator('#name').innerText(), 'o/sandbox');
  equal(await p.getByRole('button', { name: 'Upgrade' }).count(), 1);
  equal(await (await adoptedButton(p, 'o/sandbox')).innerText(), 'Upgrade');
});

test('selectRepo returns at once for the repository already open', async (t) => {
  const p = await render(t, repoView('o/sandbox'));
  if (!p) return;
  // Only the confirmation's own time counts: the same selection without it is the baseline,
  // so a loaded test host slowing the clicks does not matter. The former fixed wait was 1 s.
  const timed = async (confirm: boolean) => {
    const started = Date.now();
    await selectRepo(p, 'o/sandbox', { confirm });
    return Date.now() - started;
  };
  const bare = await timed(false);
  const confirmed = await timed(true);
  ok(confirmed - bare < 500, `confirming took ${confirmed - bare} ms more than selecting alone`);
});

test('a view that stays on the previous repository fails naming both repositories', async (t) => {
  const p = await render(t, repoView('o/new', false, { ignoreSubmit: true }));
  if (!p) return;
  await rejects(selectRepo(p, 'o/sandbox', { waitMs: 1000 }), (error: Error) => {
    equal(
      error.message,
      'the repo view did not open o/sandbox within 1 s; it shows o/new as the open repository',
    );
    return true;
  });
  await rejects(repoOperation(p, 'o/sandbox', 'init', 'R9.12'), (error: Error) => {
    ok(error.message.startsWith('the repo view did not open o/sandbox'), error.message);
    ok(!error.message.includes('expected a'), error.message);
    return true;
  });
});

test('selectRepo fails saying no open repository could be read when the view names none', async (t) => {
  const p = await render(
    t,
    `<form><input type="text" aria-label="Repository" placeholder="OWNER/REPO"><button type="submit">Open</button></form>
     <script>document.querySelector('form').onsubmit = (e) => e.preventDefault();</script>`,
  );
  if (!p) return;
  await rejects(selectRepo(p, 'o/typed', { waitMs: 500 }), (error: Error) => {
    equal(error.message, 'the repo view did not open o/typed within 0.5 s; no open repository could be read');
    return true;
  });
  await selectRepo(p, 'o/typed', { confirm: false });
});

test('a missing repo-view button names the open repository and its not-in-Nibfin marker', async (t) => {
  const p = await render(t, repoView('o/new'));
  if (!p) return;
  await rejects(mustRepoButton(p, UPGRADE, 'R9.12', 'o/sandbox'), (error: Error) => {
    match(
      error.message,
      /^R9\.12: expected a \/\^upgrade\\b\/i button in the repo view of o\/sandbox; observed none; the view shows o\/new as the open repository, marked as not using Nibfin \("Not in Nibfin"\); buttons shown: /,
    );
    ok(error.message.includes('"Init"'), error.message);
    ok(error.message.includes('"Change"'), error.message);
    return true;
  });
});

test('repoOptions reads a collapsed picker and leaves it collapsed on the open repository', async (t) => {
  const p = await render(t, repoView('o/sandbox', false, { entries: ['o/sandbox', 'o/peer'] }));
  if (!p) return;
  const list = await repoOptions(p);
  deepEqual(list.names, ['o/peer', 'o/sandbox']);
  equal(list.via, 'picker');
  equal(list.opened, true);
  equal(await p.getByRole('button', { name: 'Change' }).count(), 1);
  equal(await p.locator('#name').innerText(), 'o/sandbox');
  await selectRepo(p, 'o/new');
  equal(await p.locator('#name').innerText(), 'o/new');
});

test('repoOptions reports neither the open-repository label nor a repository link outside the picker', async (t) => {
  const p = await render(t, repoView('o/new', false, { entries: ['o/sandbox'], outsideLink: 'o/outside' }));
  if (!p) return;
  deepEqual((await repoOptions(p)).names, ['o/sandbox']);
});

test('an opened picker listing nothing is described as a gh-nibfin Dashboard defect', async (t) => {
  const p = await render(t, repoView('o/sandbox', false, { entries: [] }));
  if (!p) return;
  const list = await repoOptions(p);
  deepEqual(list.names, []);
  equal(list.opened, true);
  const text = describeRepoList(list);
  match(text, /opened but listed no repository within 5 s/);
  match(text, /gh-nibfin Dashboard defect/);
});

test('repoOptions waits for entries that appear after the picker opens', async (t) => {
  const p = await render(t, repoView('o/sandbox', false, { entries: ['o/sandbox', 'o/peer'], entriesDelayMs: 1500 }));
  if (!p) return;
  const list = await repoOptions(p);
  deepEqual(list.names, ['o/peer', 'o/sandbox']);
  equal(list.opened, true);
});

test('repoOptions reads a picker that shows only its list and does not throw closing it', async (t) => {
  const p = await render(t, repoView('o/sandbox', false, { listOnly: true }));
  if (!p) return;
  const list = await repoOptions(p);
  deepEqual(list.names, ['o/sandbox']);
  equal(list.opened, true);
  equal(describeRepoList(list), 'the expanded repository picker listed o/sandbox');
});

test('repoOptions still reads a picker that is only a select', async (t) => {
  const p = await render(t, '<select aria-label="Repository"><option>o/a</option><option>o/b</option></select>');
  if (!p) return;
  const list = await repoOptions(p);
  deepEqual(list.names, ['o/a', 'o/b']);
  equal(list.via, 'select');
});

test('repoOptions reads the repository inside entry labels with extra text or a host prefix', async (t) => {
  const p = await render(t, repoView('o/sandbox', false, { entries: ['o/sandbox (open)', 'github.com/o/peer', 'Private o/x'] }));
  if (!p) return;
  deepEqual((await repoOptions(p)).names, ['o/peer', 'o/sandbox', 'o/x']);
});

test('entries naming no OWNER/REPO are quoted and not called a Dashboard defect', async (t) => {
  const p = await render(t, repoView('o/sandbox', false, { entries: ['sandbox', 'peer'] }));
  if (!p) return;
  const list = await repoOptions(p);
  deepEqual(list.names, []);
  equal(list.opened, true);
  const text = describeRepoList(list);
  ok(text.includes('"sandbox"') && text.includes('"peer"'), text);
  match(text, /none names an OWNER\/REPO/);
  ok(!text.includes('Dashboard defect'), text);
});

/** A bare repo view for the no-picker cases: the three view tabs, `active` selected, above `body`. */
const bareView = (active: 'person' | 'repo' | 'runner', body: string) =>
  `${tabs(active)}<main><button type="button">Refresh</button>${body}</main>`;

test('repoOptions reads an already-open picker with a box and no Change button, and nothing outside it', async (t) => {
  const p = await render(
    t,
    repoView('o/sandbox', false, { entries: ['o/sandbox', 'o/peer'], openAtStart: true, outsideLink: 'o/outside' }),
  );
  if (!p) return;
  equal(await p.getByRole('button', { name: 'Change' }).count(), 0);
  const list = await repoOptions(p, { waitMs: 1000 });
  equal(list.via, 'open');
  deepEqual(list.names, ['o/peer', 'o/sandbox']);
  deepEqual(list.boxes, ['Repository']);
  deepEqual(list.controls, ['Open']);
  equal(describeRepoList(list), 'the open repository picker listed o/peer, o/sandbox');
  await selectRepo(p, 'o/new');
  equal(await p.locator('#name').innerText(), 'o/new');
});

test('repoOptions waits inside an already-open picker for entries that draw late', async (t) => {
  const p = await render(
    t,
    repoView('o/sandbox', false, {
      entries: ['o/sandbox', 'o/peer'],
      openAtStart: true,
      entriesDelayMs: 1500,
      outsideLink: 'o/outside',
    }),
  );
  if (!p) return;
  const list = await repoOptions(p, { waitMs: 1000 });
  equal(list.via, 'open');
  deepEqual(list.names, ['o/peer', 'o/sandbox']);
});

test('repoOptions reads an open picker that is only a list while the repo view is marked active', async (t) => {
  const p = await render(
    t,
    repoView('o/sandbox', false, {
      entries: ['o/sandbox', 'o/peer'],
      openAtStart: true,
      listOnly: true,
      activeTab: 'repo',
      outsideLink: 'o/outside',
    }),
  );
  if (!p) return;
  const list = await repoOptions(p, { waitMs: 1000 });
  equal(list.via, 'open');
  deepEqual(list.names, ['o/peer', 'o/sandbox']);
  deepEqual(list.boxes, []);
});

test('an open list with no view marked active is not read and the failure says the view is unknown', async (t) => {
  const p = await render(
    t,
    repoView('o/sandbox', false, { entries: ['o/sandbox', 'o/peer'], openAtStart: true, listOnly: true }),
  );
  if (!p) return;
  const list = await repoOptions(p, { waitMs: 500 });
  equal(list.via, 'none');
  deepEqual(list.names, []);
  const text = describeRepoList(list);
  match(text, /^no repository picker found within 0\.5 s /);
  match(text, /no view control is marked active, so the harness cannot tell whether the repo view is shown/);
  ok(text.includes('"o/sandbox"') && text.includes('"o/peer"'), text);
  match(text, /active view: none marked/);
  ok(!text.includes('Dashboard defect'), text);
});

test('repoOptions waits for a collapsed picker drawn late and ignores a navigation link present from the start', async (t) => {
  const p = await render(
    t,
    repoView('o/sandbox', false, { entries: ['o/sandbox', 'o/peer'], pickerDelayMs: 2000, outsideLink: 'o/outside' }),
  );
  if (!p) return;
  const list = await repoOptions(p);
  equal(list.via, 'picker');
  deepEqual(list.names, ['o/peer', 'o/sandbox']);
});

test("another view's list naming repositories is not read as the repo view's picker", async (t) => {
  const p = await render(
    t,
    bareView('person', '<ul><li><button type="button">o/sandbox</button></li><li><button type="button">o/peer</button></li></ul>'),
  );
  if (!p) return;
  const list = await repoOptions(p, { waitMs: 500 });
  equal(list.via, 'none');
  deepEqual(list.names, []);
  const text = describeRepoList(list);
  match(text, /the person view is marked active, so the repo view was not reached/);
  match(text, /active view: person/);
  ok(!text.includes('Dashboard defect'), text);
});

test('the no-picker failure names the active view, an open dialog and the visible controls', async (t) => {
  const p = await render(
    t,
    bareView(
      'repo',
      '<div role="dialog" aria-label="Run details"><button type="button">Close</button></div><button type="button">Init</button>',
    ),
  );
  if (!p) return;
  const list = await repoOptions(p, { waitMs: 500 });
  equal(list.via, 'none');
  const text = describeRepoList(list);
  match(text, /a dialog "Run details" is open over the view, so the repo view's picker was not checked/);
  match(text, /active view: repo/);
  match(text, /dialog: open \("Run details"\)/);
  ok(text.includes('"Refresh"') && text.includes('"Close"') && text.includes('"Init"'), text);
  match(text, /repository boxes: none/);
  ok(!text.includes('Dashboard defect'), text);
});

test('the repo view marked active with no dialog, box, entry or picker is named a Dashboard defect', async (t) => {
  const p = await render(t, bareView('repo', '<button type="button">Init</button>'));
  if (!p) return;
  const list = await repoOptions(p, { waitMs: 500 });
  equal(list.via, 'none');
  const text = describeRepoList(list);
  match(text, /this is a gh-nibfin Dashboard defect: the repo view shows no repository picker or list \(R9\.16\)/);
  match(text, /active view: repo; dialog: none open; visible buttons and links: "Refresh", "Init"; repository boxes: none$/);
});

test('a repository entry outside any picker or list is quoted and not called a Dashboard defect', async (t) => {
  const p = await render(t, bareView('repo', '<div><a href="#">o/sandbox</a></div>'));
  if (!p) return;
  const list = await repoOptions(p, { waitMs: 500 });
  equal(list.via, 'none');
  const text = describeRepoList(list);
  match(text, /buttons or links naming repositories are visible \("o\/sandbox"\) but not inside a picker or list/);
  ok(!text.includes('Dashboard defect'), text);
});

test('a repository box with no picker around it is named and not called a Dashboard defect', async (t) => {
  const p = await render(
    t,
    bareView('repo', '<input type="text" aria-label="Repository" placeholder="OWNER/REPO">'),
  );
  if (!p) return;
  const list = await repoOptions(p, { waitMs: 500 });
  equal(list.via, 'none');
  deepEqual(list.page?.boxes, ['Repository']);
  const text = describeRepoList(list);
  match(text, /a repository box is shown \("Repository"\) but the harness found no picker container or list of repository entries around it/);
  match(text, /repository boxes: "Repository"$/);
  ok(!text.includes('Dashboard defect'), text);
});

/**
 * The entries of the release-gate run whose picker the harness misread: each name followed by its
 * visibility, role and, for the execution repository, "Runs here" badges, as separate elements.
 */
const RUN_ENTRIES: Badged[] = [
  { name: 'taco3064/gh-nibfin', badges: ['public', 'admin'] },
  { name: 'taco3064/nibfin-core', badges: ['public', 'admin'] },
  { name: 'june-shoal/nibfin-e2e-sandbox-peer', badges: ['private', 'admin'] },
  { name: 'june-shoal/nibfin-e2e-sandbox', badges: ['public', 'admin', 'Runs here'] },
  { name: 'taco3064/nibfin-e2e', badges: ['public', 'admin'] },
];
const RUN_NAMES = [
  'june-shoal/nibfin-e2e-sandbox',
  'june-shoal/nibfin-e2e-sandbox-peer',
  'taco3064/gh-nibfin',
  'taco3064/nibfin-core',
  'taco3064/nibfin-e2e',
];
const SANDBOX = 'june-shoal/nibfin-e2e-sandbox';

test('the expanded picker reads each entry name without the badges drawn right after it', async (t) => {
  const p = await render(t, repoView(SANDBOX, false, { entries: RUN_ENTRIES }));
  if (!p) return;
  const list = await repoOptions(p);
  equal(list.via, 'picker');
  deepEqual(list.names, RUN_NAMES);
  ok(list.shown?.includes('june-shoal/nibfin-e2e-sandbox public admin Runs here'), String(list.shown));
  equal(await p.getByRole('button', { name: 'Change' }).count(), 1);
  equal(await p.locator('#name').innerText(), SANDBOX);
  const text = describeRepoList(list);
  ok(text.startsWith(`the expanded repository picker listed ${RUN_NAMES.join(', ')}; its entries showed `), text);
  ok(text.includes('"june-shoal/nibfin-e2e-sandbox public admin Runs here"'), text);
  ok(text.includes('"june-shoal/nibfin-e2e-sandbox-peer private admin"'), text);
});

test('an already-open picker reads bare names and is closed on the pressed entry it marks open', async (t) => {
  const p = await render(t, repoView(SANDBOX, false, { entries: RUN_ENTRIES, openAtStart: true, pressed: SANDBOX }));
  if (!p) return;
  equal(await p.getByRole('button', { name: 'Change' }).count(), 0);
  const list = await repoOptions(p, { waitMs: 1000 });
  equal(list.via, 'open');
  deepEqual(list.names, RUN_NAMES);
  deepEqual(list.controls, ['Open']);
  const text = describeRepoList(list);
  ok(text.startsWith(`the open repository picker listed ${RUN_NAMES.join(', ')}; its entries showed `), text);
  ok(text.includes('"taco3064/gh-nibfin public admin"'), text);
  ok(!text.includes('"Open"'), text);
  // Closing re-selected the open repository read from the pressed entry, not the name with its badges.
  equal(await p.locator('#name').innerText(), SANDBOX);
});

test('an open picker that is only a list reads bare names while the repo view is marked active', async (t) => {
  const p = await render(
    t,
    repoView(SANDBOX, false, { entries: RUN_ENTRIES, openAtStart: true, listOnly: true, activeTab: 'repo' }),
  );
  if (!p) return;
  const list = await repoOptions(p, { waitMs: 1000 });
  equal(list.via, 'open');
  deepEqual(list.names, RUN_NAMES);
});

test('openRepo reads the pressed entry without its badges', async (t) => {
  const p = await render(t, repoView(SANDBOX, false, { entries: RUN_ENTRIES, openAtStart: true, pressed: SANDBOX }));
  if (!p) return;
  equal(await openRepo(p), SANDBOX);
});

test('badged entries keep an aria-label, drop a host and never read a URL as a repository', async (t) => {
  const p = await render(
    t,
    repoView('o/sandbox', false, {
      entries: [
        { name: 'o/x', badges: ['private', 'admin'], ariaLabel: 'o/x' },
        { name: 'github.com/o/peer', badges: ['public', 'admin'] },
        { name: 'https://h.example/u/v', badges: ['public'] },
        'o/sandbox public admin',
      ],
    }),
  );
  if (!p) return;
  const list = await repoOptions(p);
  deepEqual(list.names, ['o/peer', 'o/sandbox', 'o/x']);
  ok(list.shown?.includes('o/x'), String(list.shown));
});

test('a group without the chosen option names its options read as shown, badges space-separated', async (t) => {
  const p = await render(
    t,
    `<div role="dialog"><div role="radiogroup" aria-label="Provider">
      <button type="button" role="radio" aria-checked="true"><span>codex</span><span>default</span></button>
      <button type="button" role="radio" aria-checked="false"><span>gemini</span><span hidden>secret</span><span>beta</span></button>
    </div></div>`,
  );
  if (!p) return;
  await rejects(setField(p.getByRole('dialog'), /provider/i, 'claude'), (error: Error) => {
    equal(error.message, 'the /provider/i group has no "claude" option; options: "codex default", "gemini beta"');
    return true;
  });
});
