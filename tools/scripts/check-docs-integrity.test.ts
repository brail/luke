/**
 * Behavioral proof for the ADR index completeness check.
 *
 * The gate was installed *after* the index was brought current, deliberately:
 * a checker that ships red teaches people to skip it. That ordering means the
 * green baseline proves nothing on its own, so the negative cases below are
 * what actually establish that the gate blocks — and the positive case is here
 * too, because a rule that fires on a correct index is worse than no rule.
 *
 * The gate keeps the human index consistent with the tracked ADR corpus. It is
 * not ADR discovery: `luke-audit` reads the files under `docs/decisions/`
 * directly and stays independent of whether the index is complete.
 *
 * Status is not asserted anywhere. The repository carries two ADR header
 * formats (`## Status` and `**Status**:`), and an ADR's status is a semantic
 * fact under human decision. The checker stays on what is structural.
 *
 * Run: `pnpm test:tools`
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';

import {
  ADR_MISSING_FROM_INDEX,
  DIRECTORY_WITHOUT_INDEX_REPO,
  DUPLICATE_ADR_NUMBER,
  INDEX_ENTRY_WITHOUT_FILE,
  ORPHANED_DOCUMENT_REPO,
  VALID_ADR_REPO,
  VALID_REACHABLE_REPO,
  VALID_WORKSPACE_REPO,
  WORKSPACE_MISSING_README_REPO,
  WORKSPACE_PARENT_WITHOUT_README_REPO,
  type RepoFiles,
} from './__fixtures__/docs/adrRepo';
import {
  checkAdrCitations,
  checkAdrIndex,
  checkAdrTitleMatch,
  checkAnchors,
  checkCanonicalLanguage,
  checkLinks,
  checkMarkers,
  checkReachability,
  checkOwnedIndexSurfaces,
  checkWorkspaceReadmes,
  headingAnchors,
  supersessionHeads,
  italianTokens,
  trackedMarkdown,
} from './check-docs-integrity';
import { sequence, sequenceEntries } from './lib/pnpmWorkspace';
import { type Problem } from './lib/report';

const created: string[] = [];

// Rules and examples: https://docs.github.com/en/get-started/writing-on-github/
// getting-started-with-writing-and-formatting-on-github/basic-writing-and-formatting-syntax#section-links
// Unicode follows the stated lowercase rule (the page's sample link retains Θ).
test('heading anchors follow GitHub section rules without collapsing spaces', () => {
  assert.deepEqual(
    [
      ...headingAnchors(
        [
          '# Sample Section',
          "## This'll be a _Helpful_ Section About the Greek Letter Θ!",
          '## This heading is not unique in the file',
          '## This heading is not unique in the file',
          '## Health & Readiness',
          '## Two  spaces',
          '## **Bold** and [link](https://example.invalid) with `foo_bar_baz`',
          '## Qualità 中文',
          '## same',
          '## same-1',
          '## same',
          'Setext heading',
          '---',
          '```md',
          '# Hidden',
          '[fake](#missing)',
          '```',
          '<!--',
          '# Also hidden',
          '-->',
        ].join('\n')
      ),
    ],
    [
      'sample-section',
      'thisll-be-a-helpful-section-about-the-greek-letter-θ',
      'this-heading-is-not-unique-in-the-file',
      'this-heading-is-not-unique-in-the-file-1',
      'health--readiness',
      'two--spaces',
      'bold-and-link-with-foo_bar_baz',
      'qualità-中文',
      'same',
      'same-1',
      'same-2',
      'setext-heading',
    ]
  );
});

test('only a paragraph line takes a Setext underline', () => {
  assert.deepEqual(
    [
      ...headingAnchors(
        [
          '- a list item',
          '---',
          '1. an ordered item',
          '---',
          '> a quote',
          '---',
          '| a table row |',
          '---',
          '---',
          '---',
          'A real heading',
          '---',
        ].join('\n')
      ),
    ],
    ['a-real-heading']
  );
});

test('fragments resolve locally, across files, through directory indexes and percent encoding', () => {
  const dir = repo({
    'README.md':
      '# Home\n[local](#home)\n[other](docs/guide.md#qualit%C3%A0)\n[index](docs/#index)\n',
    'docs/README.md': '# Index\n',
    'docs/guide.md': '# Qualità\n',
  });
  const problems: Problem[] = [];
  assert.equal(checkAnchors(dir, trackedMarkdown(dir), problems), 3);
  assert.deepEqual(problems, []);
});

test('broken fragments fail, including in frozen historical evidence', () => {
  const dir = repo({
    'docs/archive/history.md': '# History\n[bad](#missing)\n[encoding](#%ZZ)\n',
  });
  const problems: Problem[] = [];
  assert.equal(checkAnchors(dir, trackedMarkdown(dir), problems), 1);
  assert.deepEqual(problems, [
    {
      file: 'docs/archive/history.md',
      line: 2,
      message: 'fragment `#missing` does not resolve to a heading.',
    },
    {
      file: 'docs/archive/history.md',
      line: 3,
      message: 'fragment in `#%ZZ` has invalid percent encoding.',
    },
  ]);
});

test('fragment scope excludes examples, external links, untracked targets and custom HTML anchors', () => {
  const dir = repo({
    'README.md':
      '# Home\n[html](custom.md#custom)\n[external](https://example.invalid/#missing)\n' +
      '[top](#)\n[missing](absent.md#missing)\n`[inline](#missing)`\n~~~md\n[fenced](#missing)\n~~~\n' +
      '<!-- [comment](#missing) -->\n[untracked](local.md#missing)\n[real](#home)\n',
    'custom.md': '<a id="custom"></a>\n',
  });
  writeFileSync(join(dir, 'local.md'), '# Local\n');
  const problems: Problem[] = [];
  assert.equal(checkAnchors(dir, trackedMarkdown(dir), problems), 1);
  assert.deepEqual(problems, []);
});

test('custom-anchor examples do not suppress real heading validation', () => {
  const dir = repo({
    'README.md': '[bad](guide.md#missing)\n',
    'guide.md':
      '# Guide\n```html\n<a id="fenced"></a>\n```\n' +
      'Inline example: `<a id="inline"></a>`\n',
  });
  const problems: Problem[] = [];
  assert.equal(checkAnchors(dir, trackedMarkdown(dir), problems), 1);
  assert.deepEqual(problems, [
    {
      file: 'README.md',
      line: 1,
      message: 'fragment `guide.md#missing` does not resolve to a heading.',
    },
  ]);
});

function hub(contents: string): RepoFiles {
  return {
    'docs/README.md': `<!-- luke-docs:start:index -->\n${contents}\n<!-- luke-docs:end:index -->\n`,
  };
}

test('owned hub has exactly one ADR-index link; ordinary documents may cite many ADRs', () => {
  const dir = repo({
    ...hub('[Decisions](decisions/README.md)'),
    'ordinary.md':
      '[one](docs/decisions/001-first.md) [two](docs/decisions/002-second.md) [three](docs/decisions/003-third.md)',
  });
  const problems: Problem[] = [];
  checkOwnedIndexSurfaces(dir, problems);
  assert.deepEqual(problems, []);
});

test('owned hub rejects missing or duplicate index links and individual ADR links', () => {
  for (const [contents, expected] of [
    ['', ['expected exactly one link to `decisions/README.md`, found 0.']],
    [
      '[one](decisions/README.md) [two](./decisions/README.md)',
      ['expected exactly one link to `decisions/README.md`, found 2.'],
    ],
    [
      '[one](decisions/) [two](decisions/README.md)',
      ['expected exactly one link to `decisions/README.md`, found 2.'],
    ],
    [
      '[index](decisions/README.md) [ADR](decisions/001-first.md)',
      ['generated docs index must link the ADR index, not individual ADRs.'],
    ],
  ] as const) {
    const problems: Problem[] = [];
    checkOwnedIndexSurfaces(repo(hub(contents)), problems);
    assert.deepEqual(
      problems.map(problem => problem.message),
      expected
    );
  }
});

test('owned hub cannot evade the rule by removing its generated block', () => {
  const problems: Problem[] = [];
  checkOwnedIndexSurfaces(repo({ 'docs/README.md': '# Docs\n' }), problems);
  assert.deepEqual(problems, [
    {
      file: 'docs/README.md',
      line: 1,
      message: 'expected exactly one generated `index` block.',
    },
  ]);
});

test('a missing docs hub produces a diagnostic instead of an ENOENT crash', () => {
  const dir = repo(hub('[Decisions](decisions/README.md)'));
  rmSync(join(dir, 'docs/README.md'));
  const problems: Problem[] = [];
  checkOwnedIndexSurfaces(dir, problems);
  assert.deepEqual(problems, [
    {
      file: 'docs/README.md',
      line: 1,
      message:
        'documentation hub is missing; its owned index cannot be checked.',
    },
  ]);
});

test('ADR titles accept both numbered H1 formats and preserve status independence', () => {
  const dir = repo({
    ...VALID_ADR_REPO,
    'docs/decisions/001-first.md':
      '# ADR-001: First\n\nStatus: arbitrary legacy status\n',
  });
  const problems: Problem[] = [];
  assert.equal(checkAdrTitleMatch(dir, trackedMarkdown(dir), problems), 2);
  assert.deepEqual(problems, []);
});

test('ADR title mismatch fails without translating or normalizing the title', () => {
  const dir = repo({
    ...VALID_ADR_REPO,
    'docs/decisions/001-first.md': '# ADR-001 — Primo\n',
  });
  const problems: Problem[] = [];
  assert.equal(checkAdrTitleMatch(dir, trackedMarkdown(dir), problems), 2);
  assert.deepEqual(problems, [
    {
      file: 'docs/decisions/README.md',
      line: 6,
      message: 'ADR index title must match H1 exactly: `Primo`.',
    },
  ]);
});

test('ADR title check rejects duplicate rows, wrong targets, missing H1 and malformed cells', () => {
  const original = VALID_ADR_REPO['docs/decisions/README.md'];
  for (const [replacement, message] of [
    [
      original.replace(
        '| [002]',
        '| [001](001-first.md) | First | Accepted |\n| [002]'
      ),
      /duplicate ADR index entry/,
    ],
    [
      original.replace('(001-first.md)', '(002-second.md)'),
      /must target its tracked ADR file/,
    ],
    [original.replace('| First | Accepted |', ''), /must contain a title cell/],
  ] as const) {
    const dir = repo({
      ...VALID_ADR_REPO,
      'docs/decisions/README.md': replacement,
    });
    const problems: Problem[] = [];
    checkAdrTitleMatch(dir, trackedMarkdown(dir), problems);
    assert.equal(problems.length, 1);
    assert.match(problems[0].message, message);
  }
  const dir = repo({
    ...VALID_ADR_REPO,
    'docs/decisions/001-first.md': 'No H1\n',
  });
  const problems: Problem[] = [];
  checkAdrTitleMatch(dir, trackedMarkdown(dir), problems);
  assert.deepEqual(problems, [
    {
      file: 'docs/decisions/README.md',
      line: 6,
      message: 'ADR `001-first.md` has no matching numbered H1.',
    },
  ]);
});

after(() => {
  for (const dir of created) rmSync(dir, { recursive: true, force: true });
});

/** The checker discovers ADRs with `git ls-files`, so the fixture needs a repo. */
function repo(files: RepoFiles): string {
  const dir = mkdtempSync(join(tmpdir(), 'luke-adr-'));
  created.push(dir);

  for (const [path, contents] of Object.entries(files)) {
    const full = join(dir, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, contents);
  }

  const git = (...args: string[]): void => {
    execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
  };
  git('init', '-q');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'user.name', 'fixture');
  git('add', '-A');

  return dir;
}

function problemsFor(files: RepoFiles): Problem[] {
  const problems: Problem[] = [];
  checkAdrIndex(repo(files), problems);
  return problems;
}

test('every ADR citation must name an ADR in the corpus', () => {
  const dir = repo({
    'docs/decisions/001-first.md': '# ADR-001: First\n',
    'README.md': 'See ADR-001 and ADR-002. The template says ADR-NNN.\n',
    'apps/api/src/thing.ts': '// Rationale: ADR-003.\nexport const x = 1;\n',
    // Generated from commit history: never judged.
    'CHANGELOG.md': '- supersede ADR-009\n',
  });
  const problems: Problem[] = [];

  // The ADR's own H1 is a citation too, and a valid one.
  assert.equal(checkAdrCitations(dir, problems), 4);
  assert.deepEqual(
    problems.map(p => [p.file, p.line, p.message.slice(0, 10)]),
    [
      ['README.md', 1, '`ADR-002` '],
      ['apps/api/src/thing.ts', 1, '`ADR-003` '],
    ]
  );
});

/** A chain in both Status formats: 001 → 002 → 003, with 004 in force beside it (#264). */
const CHAIN: RepoFiles = {
  'docs/decisions/001-first.md': '# ADR-001 — First\n\n## Status\n\nSuperseded by [002 — Second](002-second.md)\n',
  'docs/decisions/002-second.md': '# ADR-002 — Second\n\n**Status**: Superseded by [003 — Third](003-third.md)\n',
  // "Superseded by" outside Status says nothing about this record.
  'docs/decisions/003-third.md': '# ADR-003 — Third\n\n## Status\n\nAccepted\n\n## Context\n\nSuperseded by [001](001-first.md) once.\n',
  'docs/decisions/004-fourth.md': '# ADR-004 — Fourth\n\n## Status\n\nAccepted\n',
};

/** The supersession problems of `file`, as `[line, message start]`. */
function citationProblems(files: RepoFiles, file: string): [number, string][] {
  const problems: Problem[] = [];
  checkAdrCitations(repo({ ...CHAIN, ...files }), problems);
  return problems.filter(p => p.file === file).map(p => [p.line, p.message.slice(0, 40)]);
}

test('a supersession chain resolves to its head from either Status format', () => {
  const problems: Problem[] = [];
  const heads = supersessionHeads(repo(CHAIN), problems);
  assert.deepEqual(Object.fromEntries(heads), { '001': '003', '002': '003' });
  assert.deepEqual(problems, []);
});

test('a broken chain is reported once and never looped', () => {
  const problems: Problem[] = [];
  const heads = supersessionHeads(
    repo({
      'docs/decisions/010-a.md': '## Status\n\nSuperseded by [011](011-b.md)\n',
      'docs/decisions/011-b.md': '## Status\n\nSuperseded by [010](010-a.md)\n',
      'docs/decisions/012-c.md': '## Status\n\nSuperseded by [012](012-c.md)\n',
      'docs/decisions/013-d.md': '## Status\n\nSuperseded by [099](099-gone.md)\n',
      // Reaches 013's broken link: reported on 013 alone, never on 014.
      'docs/decisions/014-e.md': '## Status\n\nSuperseded by [013](013-d.md)\n',
      // Partially superseded: still in force.
      'docs/decisions/015-f.md': '## Status\n\nAccepted. Partially superseded by [010](010-a.md) for previews.\n',
    }),
    problems
  );
  assert.equal(heads.size, 0);
  assert.deepEqual(
    problems.map(p => [p.file, p.message]),
    [
      // Reported once, on its lowest member, however many chains reach it.
      ['docs/decisions/010-a.md', 'supersession cycle: ADR-010 → ADR-011 → ADR-010.'],
      ['docs/decisions/012-c.md', "ADR-012's Status says it supersedes itself."],
      ['docs/decisions/013-d.md', "ADR-013's Status says superseded but names no ADR in the corpus."],
    ]
  );
});

test('a superseded citation passes only with the complete marker naming the head', () => {
  const lines = [
    'ADR-001 in force?', // 1: unmarked
    'ADR-001 (superseded by ADR-003) keeps its text.', // 2: complete
    'ADR-001 (superseded) alone.', // 3: incomplete
    'ADR-001 (superseded by ADR-002) stops halfway.', // 4: intermediate successor
    'ADR-001 (superseded by ADR-004) names another record.', // 5: wrong existing head
    'ADR-001 (superseded by ADR-003) and ADR-002 beside it.', // 6: one marker covers one citation
    'ADR-004 in force.', // 7
    'ADR-004/001 and ADR-004/099.', // 8: a range cites both numbers
  ];
  assert.deepEqual(citationProblems({ 'apps/api/src/x.ts': `${lines.join('\n')}\n` }, 'apps/api/src/x.ts'), [
    [1, '`ADR-001` is superseded (head of its cha'],
    [3, '`ADR-001` is superseded (head of its cha'],
    [4, '`ADR-001 (superseded by ADR-002)` names '],
    // The intermediate successor in the marker is itself a superseded citation.
    [4, '`ADR-002` is superseded (head of its cha'],
    [5, '`ADR-001 (superseded by ADR-004)` names '],
    [6, '`ADR-002` is superseded (head of its cha'],
    [8, '`ADR-001` is superseded (head of its cha'],
    [8, '`ADR-099` names no ADR in `docs/decision'],
  ]);
});

test('a superseded ADR cited by path is a link labelled with its marker', () => {
  const guide = [
    '[ADR-001 (superseded by ADR-003)](../decisions/001-first.md)', // 1: relative, labelled
    '[ADR-002 (superseded by ADR-003)](../decisions/001-first.md)', // 2: label and file disagree
    '[here](../decisions/001-first.md)', // 3: unlabelled link
    'See `docs/decisions/001-first.md` for it.', // 4: bare path
    '[ADR-004](../decisions/004-fourth.md) is in force.', // 5
    'The pattern `docs/decisions/example.md` cites nothing.', // 6
  ];
  assert.deepEqual(citationProblems({ 'docs/guide/a.md': `${guide.join('\n')}\n` }, 'docs/guide/a.md'), [
    [2, 'a link labelled `ADR-002` points to ADR-'],
    [3, '`../decisions/001-first.md` cites supers'],
    [4, '`docs/decisions/001-first.md` cites supe'],
  ]);
  // A path that does not land in `docs/decisions/` is not an ADR's file.
  assert.deepEqual(citationProblems({ 'apps/api/src/y.ts': '// src/decisions/001-x.md\n' }, 'apps/api/src/y.ts'), []);
});

test('history is exempt from the supersession rule, not from existence; tests are not', () => {
  const files: RepoFiles = {
    'docs/archive/old.md': 'ADR-001 decided it. ADR-099 never existed.\n',
    'apps/api/test/a.spec.ts': "// Rationale: ADR-001.\nexport const x = 1;\n",
  };
  assert.deepEqual(citationProblems(files, 'docs/archive/old.md'), [[1, '`ADR-099` names no ADR in `docs/decision']]);
  assert.deepEqual(citationProblems(files, 'apps/api/test/a.spec.ts'), [[1, '`ADR-001` is superseded (head of its cha']]);
  // The records themselves cite their predecessors as history.
  assert.deepEqual(citationProblems({}, 'docs/decisions/003-third.md'), []);
});

test('a repository that cites no ADR reports nothing and counts zero', () => {
  const problems: Problem[] = [];
  assert.equal(checkAdrCitations(repo({ 'README.md': '# Root\n' }), problems), 0);
  assert.deepEqual(problems, []);
});

test('a complete, consistent index reports nothing', () => {
  assert.deepEqual(problemsFor(VALID_ADR_REPO), []);
});

test('the baseline actually discovers the ADRs it vouches for', () => {
  // Guards against the opposite failure: a green result because discovery
  // returned nothing rather than because the index was correct.
  const problems: Problem[] = [];
  const count = checkAdrIndex(repo(VALID_ADR_REPO), problems);
  assert.equal(count, 2);
});

test('an ADR missing from the index fails', () => {
  const problems = problemsFor(ADR_MISSING_FROM_INDEX);
  assert.ok(
    problems.some(p =>
      /002-second\.md` does not appear in the index/.test(p.message)
    ),
    `expected a missing-from-index problem, got: ${JSON.stringify(problems)}`
  );
});

test('a duplicate ADR number fails', () => {
  const problems = problemsFor(DUPLICATE_ADR_NUMBER);
  assert.ok(
    problems.some(p => /duplicate ADR number/.test(p.message)),
    `expected a duplicate-number problem, got: ${JSON.stringify(problems)}`
  );
});

test('an index entry with no corresponding ADR file fails', () => {
  const problems = problemsFor(INDEX_ENTRY_WITHOUT_FILE);
  assert.ok(
    problems.some(p => /not an ADR in the corpus/.test(p.message)),
    `expected a dangling-index-entry problem, got: ${JSON.stringify(problems)}`
  );
});

test('marker validation counts complete markers and reports every malformed pair', () => {
  const problems: Problem[] = [];
  const count = checkMarkers(
    'README.md',
    [
      'Prose mentioning luke-docs:start is not a marker.',
      '<!-- luke-docs:start:overview -->',
      '<!-- luke-docs:start:overview -->',
      '<!-- luke-docs:end:orphan -->',
      '<!-- luke-docs:end:overview -->',
      '<!-- luke-docs:start:tail -->',
    ],
    problems
  );

  assert.equal(count, 5);
  assert.deepEqual(problems, [
    {
      file: 'README.md',
      line: 3,
      message: 'block `overview` reopened: the one on line 2 is not closed.',
    },
    {
      file: 'README.md',
      line: 4,
      message: 'orphaned `luke-docs:end:orphan`: no matching opening marker.',
    },
    {
      file: 'README.md',
      line: 6,
      message:
        'block `tail` is never closed. Regeneration would overwrite everything that follows.',
    },
  ]);
});

test('link validation checks relative paths and reports only unresolved targets', () => {
  const dir = repo({
    'docs/source.md': '# Source\n',
    'docs/target.md': '# Target\n',
  });
  const problems: Problem[] = [];
  const count = checkLinks(
    join(dir, 'docs/source.md'),
    'docs/source.md',
    [
      '[target](target.md)',
      '[missing](missing.md#section)',
      '[anchor](#section)',
      '[remote](https://example.com)',
      '[template](${DOCS_ROOT}/README.md)',
    ],
    problems
  );

  assert.equal(count, 2);
  assert.deepEqual(problems, [
    {
      file: 'docs/source.md',
      line: 2,
      message: 'link `missing.md#section` does not resolve.',
    },
  ]);
});

test('reachability follows transitive links through a directory index', () => {
  const dir = repo(VALID_REACHABLE_REPO);
  const files = trackedMarkdown(dir);
  const problems: Problem[] = [];

  const reachable = checkReachability(dir, files, problems);

  assert.equal(
    files.length,
    3,
    'skill documentation must stay outside the corpus'
  );
  assert.equal(reachable, 3);
  assert.deepEqual(problems, []);
});

test('reachability reports every tracked document outside the root graph', () => {
  const dir = repo(ORPHANED_DOCUMENT_REPO);
  const files = trackedMarkdown(dir);
  const problems: Problem[] = [];

  const reachable = checkReachability(dir, files, problems);

  assert.equal(reachable, 3);
  assert.deepEqual(problems, [
    {
      file: 'docs/orphan.md',
      line: 1,
      message:
        'document is not reachable from `README.md`. Link it from the ' +
        'appropriate documentation index; do not add reachability exceptions.',
    },
  ]);
});

test('a directory link reaches only its tracked README index', () => {
  const dir = repo(DIRECTORY_WITHOUT_INDEX_REPO);
  const files = trackedMarkdown(dir);
  const problems: Problem[] = [];

  const reachable = checkReachability(dir, files, problems);

  assert.equal(reachable, 2);
  assert.deepEqual(problems, [
    {
      file: 'docs/guide.md',
      line: 1,
      message:
        'document is not reachable from `README.md`. Link it from the ' +
        'appropriate documentation index; do not add reachability exceptions.',
    },
  ]);
});

test('a link inside a fenced example or an HTML comment is not navigation', () => {
  const dir = repo({
    'README.md': [
      '# Root',
      '',
      '[Guide](docs/guide.md)',
      '',
      '```md',
      '[Example](docs/fenced.md)',
      '```',
      '',
      '<!-- [Hidden](docs/commented.md) -->',
      '',
    ].join('\n'),
    'docs/guide.md': '# Guide\n',
    'docs/fenced.md': '# Fenced\n',
    'docs/commented.md': '# Commented\n',
  });
  const problems: Problem[] = [];

  assert.equal(checkReachability(dir, trackedMarkdown(dir), problems), 2);
  assert.deepEqual(
    problems.map(p => p.file).sort(),
    ['docs/commented.md', 'docs/fenced.md']
  );
});

test('reachability fails closed when no link produces a graph edge', () => {
  const dir = repo({
    'README.md': '# Repository without links\n',
    'docs/orphan.md': '# Orphan\n',
  });
  const files = trackedMarkdown(dir);

  assert.throws(
    () => checkReachability(dir, files, []),
    /1 reachable, 1 orphaned.*link pattern may no longer match/s
  );
});

test('reachability fails closed when the declared navigation root is absent', () => {
  const dir = repo({ 'docs/guide.md': '# Guide\n' });
  const files = trackedMarkdown(dir);

  assert.throws(
    () => checkReachability(dir, files, []),
    /navigation root `README\.md` is not tracked and present/
  );
});

/**
 * Workspace discovery reads the fixture's own `pnpm-workspace.yaml` and its own
 * tracked manifests, never Luke's: the live repository is judged by `main`.
 */
function workspaceCheck(files: RepoFiles): {
  count: number;
  problems: Problem[];
} {
  const dir = repo(files);
  const problems: Problem[] = [];
  const count = checkWorkspaceReadmes(dir, trackedMarkdown(dir), problems);
  return { count, problems };
}

function withWorkspaceConfig(base: RepoFiles, yaml: string): RepoFiles {
  return { ...base, 'pnpm-workspace.yaml': yaml };
}

test('every workspace declared by the globs has a tracked README', () => {
  const { count, problems } = workspaceCheck(VALID_WORKSPACE_REPO);

  // Two, not five: `packages/notes` has no manifest, `tools` is outside every
  // glob, and `apps/web/fixtures/nested` is deeper than `apps/*` reaches.
  assert.equal(count, 2);
  assert.deepEqual(problems, []);
});

test('a workspace without a README is rejected', () => {
  assert.deepEqual(workspaceCheck(WORKSPACE_MISSING_README_REPO).problems, [
    {
      file: 'packages/core/README.md',
      line: 1,
      message:
        'workspace `packages/core` has no tracked README.md. Every workspace ' +
        'declared by `pnpm-workspace.yaml` needs one; do not add exceptions.',
    },
  ]);
});

test('an untracked README does not document a workspace', () => {
  const dir = repo(WORKSPACE_MISSING_README_REPO);
  writeFileSync(join(dir, 'packages/core/README.md'), '# Core, never added\n');
  const problems: Problem[] = [];

  checkWorkspaceReadmes(dir, trackedMarkdown(dir), problems);

  assert.deepEqual(
    problems.map(problem => problem.file),
    ['packages/core/README.md']
  );
});

test('directories without a tracked package.json are not workspaces', () => {
  // `packages/notes` matches `packages/*` with no manifest at all, and
  // `packages/scratch` holds one that git does not track.
  const dir = repo(VALID_WORKSPACE_REPO);
  mkdirSync(join(dir, 'packages/scratch'));
  writeFileSync(join(dir, 'packages/scratch/package.json'), '{}\n');
  const problems: Problem[] = [];

  assert.equal(checkWorkspaceReadmes(dir, trackedMarkdown(dir), problems), 2);
  assert.deepEqual(problems, []);
});

test('discovery follows the workspace configuration, not directory names', () => {
  const files = (yaml: string): string[] =>
    workspaceCheck(
      withWorkspaceConfig(VALID_WORKSPACE_REPO, yaml)
    ).problems.map(problem => problem.file);

  // Narrowing the globs drops a workspace; widening them adds one.
  assert.equal(
    workspaceCheck(
      withWorkspaceConfig(VALID_WORKSPACE_REPO, 'packages:\n  - packages/*\n')
    ).count,
    1
  );
  assert.deepEqual(files('packages:\n  - apps/*\n  - packages/*\n  - tools\n'), [
    'tools/README.md',
  ]);

  // A `**` segment spans any depth; a leading `!` excludes.
  assert.deepEqual(files("packages:\n  - 'apps/**'\n  - packages/*\n"), [
    'apps/web/fixtures/nested/README.md',
  ]);
  assert.deepEqual(
    files("packages:\n  - 'apps/**'\n  - '!apps/web/fixtures/**'\n  - packages/*\n"),
    []
  );
});

test('a terminal `**` also matches zero directory levels, in inclusions and exclusions', () => {
  const discovered = (yaml: string): { count: number; readmes: string[] } => {
    const { count, problems } = workspaceCheck(
      withWorkspaceConfig(WORKSPACE_PARENT_WITHOUT_README_REPO, yaml)
    );
    return { count, readmes: problems.map(problem => problem.file) };
  };

  // pnpm appends `/package.json` to `apps/**`, and that pattern matches
  // `apps/package.json` too: `apps` is a workspace beside the ones below it.
  assert.deepEqual(discovered("packages:\n  - 'apps/**'\n  - packages/*\n"), {
    count: 4,
    readmes: ['apps/README.md', 'apps/web/fixtures/nested/README.md'],
  });

  // An exclusion matches the same way: `!apps/web/**` removes `apps/web`
  // itself, not only what sits below it, and `!apps/**` removes `apps` too.
  assert.deepEqual(
    discovered("packages:\n  - 'apps/**'\n  - '!apps/web/**'\n  - packages/*\n"),
    { count: 2, readmes: ['apps/README.md'] }
  );
  assert.deepEqual(
    discovered("packages:\n  - 'apps/**'\n  - '!apps/**'\n  - packages/*\n"),
    { count: 1, readmes: [] }
  );
});

test('a column-zero comment between workspace globs does not hide the globs after it', () => {
  // Regression: the shared reader ended a sequence at the first line starting
  // in column 0, so this comment silently dropped `packages/*`. `packages/core`
  // is reachable only through the glob after the comment, and it has no
  // README: the problem proves that glob was read, the count that nothing else
  // was lost.
  const yaml =
    'packages:\n  - apps/*\n# Shared libraries\n  - packages/*\n' +
    '  # An indented note\n\nallowBuilds:\n  esbuild: true\n';
  const { count, problems } = workspaceCheck(
    withWorkspaceConfig(WORKSPACE_MISSING_README_REPO, yaml)
  );

  assert.equal(count, 2);
  assert.deepEqual(
    problems.map(problem => problem.file),
    ['packages/core/README.md']
  );
});

test('the shared reader keeps its lenient default and rejects malformed blocks only when strict', () => {
  const yaml = "key:\n  - 'a'\n  stray\n# note\n  - \"b\"\nnext: 1\n";

  assert.deepEqual(sequence(yaml, 'key'), ['a', 'b']);
  assert.equal(sequence('key: [a, b]\n', 'key'), null);

  // Lenient compatibility for the platform policy readers: a deindented line
  // ends the block, and a repeated key answers from its first declaration.
  assert.deepEqual(sequence('key:\n  - a\n- b\n', 'key'), ['a']);
  assert.deepEqual(sequence('key:\n  - a\nkey:\n  - b\n', 'key'), ['a']);

  // Strict still ends the block at the next top-level key.
  assert.deepEqual(
    sequence('key:\n  - a\n# note\nnext: 1\nother:\n  - z\n', 'key', {
      strict: true,
    }),
    ['a']
  );
  for (const [input, message] of [
    [yaml, /`key` contains a line that is not a sequence item: `stray`\./],
    ['key:\n  - a\n- b\n', /`key` contains an item that is not indented: `- b`\./],
    [
      'key:\n  - a\nb\n',
      /`key` is followed by a line that is neither a comment nor a top-level key: `b`\./,
    ],
    ['key:\n  - a\nnext: 1\nkey:\n  - b\n', /`key` is declared more than once/],
    ['key: [x]\nkey:\n  - a\n', /`key` is declared more than once/],
  ] as const) {
    assert.throws(() => sequence(input, 'key', { strict: true }), message);
  }
});

test('the shared reader drops inline comments and lends a comment block only to the item below it', () => {
  const yaml =
    "key:\n  - 'apps/*' # quoted\n  - '!apps/legacy'\n  # for b\n  - b\n  # orphan\n\n  - c # inline\nnext: 1\n";

  assert.deepEqual(sequence(yaml, 'key'), ['apps/*', '!apps/legacy', 'b', 'c']);
  assert.deepEqual(
    sequenceEntries(yaml, 'key')?.map(({ line, comment }) => [line, comment]),
    [
      [2, 'quoted'],
      [3, ''],
      [5, 'for b'],
      [8, 'inline'],
    ]
  );
  assert.throws(
    () => sequence('key:\n  - [a]\n', 'key', { strict: true }),
    /`key` has an item the checks cannot read: `- \[a\]`\./
  );
});

test('workspace discovery fails closed instead of checking a partial or empty list', () => {
  for (const [yaml, error] of [
    ['allowBuilds:\n  esbuild: true\n', /declares no workspace globs/],
    ["packages: ['apps/*', 'packages/*']\n", /declares no workspace globs/],
    ['packages: # workspaces\n  - apps/*\n', /declares no workspace globs/],
    ['packages:\n\nallowBuilds:\n  esbuild: true\n', /declares no workspace globs/],
    [
      'packages:\n  - apps/*\n  packages/*\n',
      /not a sequence item: `packages\/\*`\. Workspace discovery must not act on a partial list/,
    ],
    [
      'packages:\n  - apps/*\n- packages/*\n',
      /item that is not indented: `- packages\/\*`\. Workspace discovery must not act on a partial list/,
    ],
    ['packages:\n- apps/*\n- packages/*\n', /item that is not indented: `- apps\/\*`/],
    [
      'packages:\n  - apps/*\npackages/*\n',
      /neither a comment nor a top-level key: `packages\/\*`/,
    ],
    [
      'packages:\n  - apps/*\nallowBuilds:\n  esbuild: true\npackages:\n  - packages/*\n',
      /`packages` is declared more than once/,
    ],
    ['packages:\n  - apps/{web,core}\n', /unsupported workspace glob/],
    ["packages:\n  - 'apps/**/**'\n", /unsupported workspace glob/],
    ['packages:\n  - ./packages/*\n', /unsupported workspace glob/],
    ['packages:\n  - ../elsewhere/*\n', /unsupported workspace glob/],
    ["packages:\n  - '!apps/*'\n", /lists only exclusions/],
    ['packages:\n  - services/*\n', /match no tracked package\.json/],
  ] as const) {
    assert.throws(
      () => workspaceCheck(withWorkspaceConfig(VALID_WORKSPACE_REPO, yaml)),
      error,
      yaml
    );
  }
});

test('a missing workspace configuration and a failing git both throw', () => {
  const dir = repo(VALID_WORKSPACE_REPO);
  rmSync(join(dir, 'pnpm-workspace.yaml'));
  assert.throws(
    () => checkWorkspaceReadmes(dir, trackedMarkdown(dir), []),
    /`pnpm-workspace\.yaml` is missing/
  );

  // Outside a repository `git ls-files` fails. That failure must surface, not
  // read as a repository with no workspaces.
  const notARepo = mkdtempSync(join(tmpdir(), 'luke-no-git-'));
  created.push(notARepo);
  writeFileSync(join(notARepo, 'pnpm-workspace.yaml'), 'packages:\n  - apps/*\n');
  assert.throws(
    () => checkWorkspaceReadmes(notARepo, [], []),
    /Command failed: git ls-files/
  );
});

/**
 * The inventory is tracked **and** present in the working tree.
 *
 * `git ls-files` answers from the index, but every reader here opens the working
 * tree, and the two diverge the moment a tracked file is deleted without being
 * staged. That state is ordinary — it is what `rm` followed by nothing looks
 * like — and it used to produce an unhandled `ENOENT` in the Markdown loop, an
 * ADR counted as present while its file was gone, and an ADR index whose
 * completeness check evaporated silently. Each case is pinned below.
 */

test('a tracked Markdown file deleted from the working tree leaves the corpus', () => {
  const dir = repo(VALID_ADR_REPO);
  const deleted = join(dir, 'docs/decisions/001-first.md');
  rmSync(deleted);

  // Precondition: git still lists it, which is exactly why filtering is needed.
  const listed = execFileSync('git', ['ls-files', 'docs/decisions/*.md'], {
    cwd: dir,
    encoding: 'utf8',
  });
  assert.match(listed, /001-first\.md/);

  const files = trackedMarkdown(dir);
  assert.ok(
    !files.includes(deleted),
    `deleted file still in the corpus: ${JSON.stringify(files)}`
  );
  assert.ok(files.length > 0, 'the surviving files must still be discovered');

  // The regression itself: reading every returned path must not throw ENOENT.
  for (const file of files) readFileSync(file, 'utf8');
});

test('an unreadable-because-absent file is excluded, not silently tolerated elsewhere', () => {
  // The filter is an inventory predicate, not a catch: what it removes is only
  // what the working tree does not contain. Everything it returns is still read
  // without a guard, so a present-but-unreadable file keeps failing the run.
  const dir = repo(VALID_ADR_REPO);
  rmSync(join(dir, 'docs/decisions/002-second.md'));

  const files = trackedMarkdown(dir);
  assert.deepEqual(files.map(f => f.slice(dir.length + 1)).sort(), [
    'docs/decisions/001-first.md',
    'docs/decisions/README.md',
  ]);
});

test('a tracked ADR deleted from the working tree makes its index entry dangle', () => {
  const dir = repo(VALID_ADR_REPO);
  rmSync(join(dir, 'docs/decisions/002-second.md'));

  const problems: Problem[] = [];
  const count = checkAdrIndex(dir, problems);

  // Before: the file was counted as present, so the row pointing at it passed.
  assert.equal(count, 1, 'the missing ADR must not be counted as present');
  assert.ok(
    problems.some(p =>
      /index entry `002`.*not an ADR in the corpus/s.test(p.message)
    ),
    `expected a dangling-entry problem for 002, got: ${JSON.stringify(problems)}`
  );
});

test('an ADR index deleted from the working tree is reported, not skipped', () => {
  const dir = repo(VALID_ADR_REPO);
  rmSync(join(dir, 'docs/decisions/README.md'));

  const problems: Problem[] = [];
  const count = checkAdrIndex(dir, problems);

  // Before: 0 with no problems, so the completeness check disappeared exactly
  // while the index was being dismantled — and `main`'s zero-discovery guard
  // could not catch it, being conditioned on that same file existing.
  assert.equal(count, 0);
  assert.ok(
    problems.some(p =>
      /ADRs in the working tree but the index is missing/.test(p.message)
    ),
    `expected a missing-index problem, got: ${JSON.stringify(problems)}`
  );
});

test('a staged index deletion is reported too, not only an unstaged one', () => {
  // The state a commit and CI actually see. Keying the rule on whether the
  // index file is still tracked failed open exactly here: `git rm` drops it
  // from `git ls-files`, so the checker went quiet with both ADRs still in
  // place. The invariant belongs to the ADR corpus, not to git's index.
  // `-f` only because the fixture stages without committing; the end state is
  // the one that matters and is identical: gone from the index and from disk.
  const dir = repo(VALID_ADR_REPO);
  execFileSync('git', ['rm', '-q', '-f', 'docs/decisions/README.md'], {
    cwd: dir,
    stdio: 'ignore',
  });

  // Precondition: the path is gone from the index, the ADRs are not.
  const listed = execFileSync('git', ['ls-files', 'docs/decisions/*.md'], {
    cwd: dir,
    encoding: 'utf8',
  });
  assert.doesNotMatch(listed, /README\.md/);
  assert.match(listed, /001-first\.md/);

  const problems: Problem[] = [];
  const count = checkAdrIndex(dir, problems);

  assert.equal(count, 0);
  assert.ok(
    problems.some(p =>
      /ADRs in the working tree but the index is missing/.test(p.message)
    ),
    `expected a missing-index problem, got: ${JSON.stringify(problems)}`
  );
});

test('the missing-index diagnostic recommends no whole-file rollback command', () => {
  // Repository policy forbids suggesting a whole-file rollback: it would
  // discard edits the author had not finished, which is a worse outcome than
  // the missing index. The advice names the intent, not a command.
  const dir = repo(VALID_ADR_REPO);
  rmSync(join(dir, 'docs/decisions/README.md'));

  const problems: Problem[] = [];
  checkAdrIndex(dir, problems);

  assert.ok(problems.length > 0, 'the diagnostic must exist to be constrained');
  for (const problem of problems) {
    assert.doesNotMatch(problem.message, /git\s+(checkout|restore|reset)/);
  }
});

test('a repository with no index and no ADRs is still skipped silently', () => {
  // The other half of the distinction: no index and no ADR corpus means the
  // repository never had the contract, which is not a problem to report.
  const dir = repo({ 'README.md': '# No decisions here\n' });

  const problems: Problem[] = [];
  const count = checkAdrIndex(dir, problems);

  assert.equal(count, 0);
  assert.deepEqual(problems, []);
});

function languageProblems(files: RepoFiles): { problems: Problem[]; lines: number } {
  const dir = repo(files);
  const problems: Problem[] = [];
  const lines = checkCanonicalLanguage(dir, trackedMarkdown(dir), problems);
  return { problems, lines };
}

const ENGLISH_PAGE = Array.from(
  { length: 40 },
  (_, i) => `Paragraph ${i} explains how the service resolves its configuration.`
).join('\n');

test('an Italian sentence inside a long English document fails, naming the line and tokens', () => {
  const { problems } = languageProblems({
    'README.md': `${ENGLISH_PAGE}\nQuesto modulo è stato rimosso dalla build.\n${ENGLISH_PAGE}\n`,
  });
  assert.equal(problems.length, 1);
  assert.equal(problems[0].file, 'README.md');
  assert.equal(problems[0].line, 41);
  assert.match(problems[0].message, /questo/);
  assert.match(problems[0].message, /dalla/);
});

test('a one-word Italian heading fails: one token is enough', () => {
  const { problems } = languageProblems({ 'README.md': '# Package\n\n## Utilizzato da\n' });
  assert.deepEqual(
    problems.map(p => p.line),
    [3]
  );
});

test('the Italian name of a replica fails in prose, and passes in a code span', () => {
  const { problems } = languageProblems({
    'README.md': '- The dedicated Portafoglio sync.\n- The order portfolio (`syncPortafoglioNow`, `Portafoglio Vendite`).\n',
  });
  assert.deepEqual(problems.map(p => p.line), [1]);
});

test('an Italian table cell fails', () => {
  const { problems } = languageProblems({
    'README.md': '| Key | Meaning |\n|---|---|\n| `mode` | Calendario aziendale |\n',
  });
  assert.deepEqual(
    problems.map(p => p.line),
    [3]
  );
});

test('Italian prose in a former frozen path fails: there is no historical exemption', () => {
  const { problems } = languageProblems({
    'README.md': '# Home\n',
    'docs/archive/old-plan.md': '# Old plan\n\nIl piano descrive una nuova struttura.\n',
  });
  assert.deepEqual(
    problems.map(p => `${p.file}:${p.line}`),
    ['docs/archive/old-plan.md:3']
  );
});

test('an elision or a stressed final vowel alone is Italian', () => {
  assert.deepEqual(italianTokens("Propagato all'evento"), ["all'e"]);
  assert.deepEqual(italianTokens('La funzione più usata'), ['più']);
});

test('code, link destinations, URLs and comments are not prose', () => {
  const { problems, lines } = languageProblems({
    'README.md': [
      '# Labels',
      '',
      'Click `Salva configurazione` to store it.',
      'See the [guide](https://example.it/della/configurazione) for details.',
      'Raw link: https://example.it/questo/modulo',
      '<!-- questo commento resta invisibile -->',
      '```text',
      'Questo blocco di esempio è in italiano.',
      '```',
      '',
    ].join('\n'),
  });
  assert.deepEqual(problems, []);
  assert.ok(lines > 0, 'prose lines must be counted');
});

test('English homographs of Italian words pass', () => {
  const sentences = [
    'The state machine serves every request.',
    'A solo run, per user, with a con artist and a la carte menu.',
    'Push C’s own run and Push C\'s report.',
    'The non-zero exit code is sui generis; del is an operator.',
    'data file note come via era media area idea prima facie dove',
  ];
  for (const sentence of sentences) assert.deepEqual(italianTokens(sentence), [], sentence);
  const { problems } = languageProblems({ 'README.md': `# Short\n\n${sentences.join('\n')}\n` });
  assert.deepEqual(problems, []);
});

test('a typographic apostrophe is an elision too', () => {
  assert.deepEqual(italianTokens('Propagato dell’evento'), ['dell’e']);
});

test('names and loanwords that look Italian pass', () => {
  for (const sentence of [
    'Order à la carte.',
    "D'oh! d'Artagnan bought shares of l'Oréal.",
    'Map it to a POCO class; play Tutti Frutti.',
  ]) {
    assert.deepEqual(italianTokens(sentence), [], sentence);
  }
});

test('a multi-backtick code span is not prose', () => {
  assert.deepEqual(italianTokens('Use ``a `b` Salva configurazione`` here.'), []);
});

test('prose lines are counted exactly and keep their source line numbers', () => {
  const { problems, lines } = languageProblems({
    'README.md': '# Title\n\n<!-- nota -->\nQuesta riga è italiana.\n```\nesempio\n```\n',
  });
  assert.equal(lines, 2);
  assert.deepEqual(
    problems.map(p => p.line),
    [4]
  );
});

test('an English possessive is not an Italian elision, nor an English loanword a stressed ending', () => {
  assert.deepEqual(italianTokens("All's well; Dell's laptop; Nell's notes."), []);
  assert.deepEqual(italianTokens('A déjà vu moment, and voilà.'), []);
});

test('an escaped backtick does not open a code span that hides prose', () => {
  assert.deepEqual(italianTokens('Use \\` to quote: questa sezione `x`'), ['questa', 'sezione']);
});

test('decomposed accents are normalized before matching', () => {
  assert.deepEqual(italianTokens('La funzione più usata'), ['più']);
});

test('a fence nested in a list item is not prose', () => {
  const { problems } = languageProblems({
    'README.md': '# Steps\n\n1. Run it:\n\n      ```bash\n      echo "Configurazione salvata"\n      ```\n',
  });
  assert.deepEqual(problems, []);
});
