import { deepEqual, equal, ok } from 'node:assert/strict';
import { test } from 'node:test';
import { CASES, CONTAINERFILE, CONTAINERFILE_LIMIT, names } from '../../scenarios/config-rejections.ts';
import type { ConfigCase } from '../../scenarios/config-rejections.ts';
import { ACCEPTED_CONTAINERFILE, REJECTIONS } from './config-cases.ts';

const CONTAINERFILE_CASES = CASES.filter((k) => k.name.startsWith('Containerfile'));
const textOf = (k: ConfigCase) => {
  const [file] = k.files;
  return file && 'content' in file ? file.content : '';
};
const OVERSIZE = 'Containerfile over 64 KiB';

test('containerfile cases: five rejections and one accepted case, each writing only .nibfin/Containerfile', () => {
  equal(CONTAINERFILE_CASES.length, 6);
  deepEqual(
    CONTAINERFILE_CASES.map((k) => k.name),
    ['Containerfile COPY', 'Containerfile second FROM', 'Containerfile RUN --mount', 'Containerfile disallowed ENV', OVERSIZE, ACCEPTED_CONTAINERFILE.name],
  );
  for (const k of CONTAINERFILE_CASES) deepEqual(k.files.map((f) => f.path), [CONTAINERFILE], k.name);
  equal(CONTAINERFILE, '.nibfin/Containerfile');
});

test('containerfile cases: only the oversize file is over 64 KiB, and it is by a little', () => {
  for (const k of CONTAINERFILE_CASES) {
    const bytes = Buffer.byteLength(textOf(k));
    if (k.name === OVERSIZE) ok(bytes > CONTAINERFILE_LIMIT && bytes < CONTAINERFILE_LIMIT + 16 * 1024, `${bytes}`);
    else ok(bytes <= CONTAINERFILE_LIMIT, `${k.name}: ${bytes}`);
  }
  equal(CONTAINERFILE_LIMIT, 65_536);
});

test('containerfile cases: every file starts with exactly FROM nibfin', () => {
  for (const k of CONTAINERFILE_CASES) equal(textOf(k).split('\n')[0], 'FROM nibfin', k.name);
});

test('containerfile cases: the oversize and accepted files hold only FROM nibfin, RUN true and comments', () => {
  for (const k of CONTAINERFILE_CASES.filter((x) => x.name === OVERSIZE || x.expect === 'accepted'))
    for (const line of textOf(k).split('\n').filter(Boolean)) ok(line === 'FROM nibfin' || line === 'RUN true' || line.startsWith('# '), `${k.name}: ${line}`);
});

test('containerfile cases: each rejection is under R7.18 and names the file and the instruction it breaks', () => {
  const rejections = REJECTIONS.filter((k) => k.name.startsWith('Containerfile'));
  equal(rejections.length, 5);
  const broken: Record<string, string[]> = {
    'Containerfile COPY': ['COPY'],
    'Containerfile second FROM': ['FROM'],
    'Containerfile RUN --mount': ['RUN'],
    'Containerfile disallowed ENV': ['ENV'],
    [OVERSIZE]: [],
  };
  for (const k of rejections) {
    equal(k.rule, 'R7.18');
    deepEqual(k.names, [CONTAINERFILE, ...(broken[k.name] ?? [])], k.name);
  }
});

test('containerfile cases: the accepted case is judged under R7.1 and R7.18 and names nothing', () => {
  deepEqual(ACCEPTED_CONTAINERFILE.rules, ['R7.1', 'R7.18']);
  equal(textOf(ACCEPTED_CONTAINERFILE), 'FROM nibfin\nRUN true\n');
  deepEqual(ACCEPTED_CONTAINERFILE.unnamed, [CONTAINERFILE, 'FROM', 'RUN']);
});

test("containerfile cases: names() finds the items in Core's current diagnostics", () => {
  const body = (problem: string) => `.nibfin/Containerfile is invalid:\n- ${problem}`;
  const texts: Record<string, string> = {
    'Containerfile COPY': body('line 2: COPY is not allowed'),
    'Containerfile second FROM': body('line 3: only one FROM is allowed'),
    'Containerfile RUN --mount': body('line 2: RUN flags such as --mount are not allowed'),
    'Containerfile disallowed ENV': body('line 2: ENV may set only JAVA_HOME, RUSTUP_HOME, CARGO_HOME, GOPATH, PATH'),
    [OVERSIZE]: body('it is larger than 64 KiB'),
  };
  for (const k of REJECTIONS.filter((x) => x.name.startsWith('Containerfile')))
    for (const item of k.names) ok(names(texts[k.name] as string, item), `${k.name}: ${item}`);
});
