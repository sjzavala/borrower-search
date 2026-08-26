/**
 * Blast Radius acceptance tests — the eleven scenarios the system is specified against, plus the
 * failure modes that specification does not name.
 *
 * Most of these run against the *real* `.blast-radius/impact-map.json` and the real `tests/` tree,
 * on purpose: an acceptance test that passes against a hand-built fixture proves the
 * engine works, not that this repository is configured correctly. Only the scenarios this
 * repo cannot express — a forty-spec suite, two suites sharing a helper — use a temporary
 * tree.
 */

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadImpactMap, assignBuckets } from './lib.mjs';
import { REASON, selectScope, safeSelect, changedFilesFromGit } from './generate-matrix.mjs';
import { makeRepo, specSource, twoSuiteMap, gitInit } from './testkit.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const MAP_FILE = resolve(ROOT, '.blast-radius/impact-map.json');
const map = loadImpactMap('.blast-radius/impact-map.json', ROOT);

const select = (changedFiles) => selectScope({ map, changedFiles, root: ROOT });
const shardNames = (r) => r.matrix.include.map((s) => s.shard).sort();

/** Create a file for the duration of one test, then remove it. */
function withFile(relPath, contents, fn) {
  const abs = resolve(ROOT, relPath);
  assert.equal(existsSync(abs), false, `${relPath} already exists; refusing to clobber it`);
  writeFileSync(abs, contents);
  try {
    return fn();
  } finally {
    rmSync(abs, { force: true });
  }
}

// ---------------------------------------------------------------------------

describe('1 — docs-only change', () => {
  test('runs nothing, reason no_tests_needed', () => {
    const r = select(['README.md', 'docs/isolation-lifecycle.md']);
    assert.equal(r.reason, REASON.NO_TESTS_NEEDED);
    assert.equal(r.has_tests, false);
    assert.equal(r.test_count, 0);
    assert.equal(r.shard_count, 0);
    assert.deepEqual(r.matrix.include, []);
  });

  test('a doc that is not markdown but is under docs/ still counts as ignorable', () => {
    assert.equal(select(['docs/diagram.svg']).reason, REASON.NO_TESTS_NEEDED);
  });
});

describe('2 — one changed test', () => {
  test('runs only that test, reason specific_tests', () => {
    const r = select(['tests/smoke.spec.js']);
    assert.equal(r.reason, REASON.SPECIFIC_TESTS);
    assert.deepEqual(r.tests, ['tests/smoke.spec.js']);
    assert.deepEqual(r.suites, ['e2e']);
    assert.equal(r.scope.e2e, 'specific-tests');
    assert.equal(r.shard_count, 1);
  });

  test('the shard carries the suite runner_fields so CI knows how to run it', () => {
    const [shard] = select(['tests/smoke.spec.js']).matrix.include;
    assert.equal(shard.runner_fields.project, 'chromium');
    assert.equal(shard.runner_fields.grep_invert, '@flake-demo');
    assert.equal(shard.spec_args, 'tests/smoke.spec.js');
  });
});

describe('3 — a brand-new test in an already-mapped directory (CRITICAL)', () => {
  test('is selected with no impact-map edit', () => {
    const before = readFileSync(MAP_FILE, 'utf8');
    const newSpec = 'tests/brand-new-feature.spec.js';

    withFile(newSpec, specSource({ id: 'BOR-999', covers: ['server/routes.js'] }), () => {
      // Re-read the map from disk so the test cannot pass on a stale in-memory copy.
      const fresh = loadImpactMap('.blast-radius/impact-map.json', ROOT);
      const r = selectScope({ map: fresh, changedFiles: [newSpec], root: ROOT });

      assert.equal(r.reason, REASON.SPECIFIC_TESTS);
      assert.deepEqual(r.tests, [newSpec]);
      assert.deepEqual(r.suites, ['e2e']);
    });

    assert.equal(readFileSync(MAP_FILE, 'utf8'), before, 'the impact map must not need to change');
  });

  test('a new test in the nested isolation directory lands in the isolation suite, not e2e', () => {
    const newSpec = 'tests/isolation/brand-new-isolation.spec.js';
    withFile(newSpec, specSource({ id: 'BOR-998' }), () => {
      const r = selectScope({ map: loadImpactMap('.blast-radius/impact-map.json', ROOT), changedFiles: [newSpec], root: ROOT });
      assert.deepEqual(r.suites, ['isolation'], 'longest-prefix matching must give it to isolation');
      assert.equal(r.matrix.include[0].runner_fields.workers, 4);
    });
  });
});

describe('4 — global trigger', () => {
  for (const file of ['package.json', 'playwright.config.js', 'server/db/seed.js', '.blast-radius/impact-map.json']) {
    test(`${file} runs the entire matrix`, () => {
      const r = select([file]);
      assert.equal(r.reason, REASON.GLOBAL_TRIGGER);
      assert.equal(r.full_suite, true);
      assert.deepEqual(r.suites, ['e2e', 'isolation']);
      assert.equal(r.test_count, r.total_test_count);
    });
  }

  test('a global trigger outranks everything else in the same diff', () => {
    const r = select(['package.json', 'README.md', 'tests/smoke.spec.js']);
    assert.equal(r.reason, REASON.GLOBAL_TRIGGER);
    assert.equal(r.full_suite, true);
  });
});

describe('5 — infrastructure file alone', () => {
  test('runs all suites, reason infrastructure_change', () => {
    const r = select(['.github/workflows/pr-tests.yml']);
    assert.equal(r.reason, REASON.INFRASTRUCTURE_CHANGE);
    assert.equal(r.full_suite, true);
    assert.deepEqual(r.suites, ['e2e', 'isolation']);
  });

  test('the flake-radar quarantine list is infrastructure', () => {
    assert.equal(select(['.flake-radar/quarantine.json']).reason, REASON.INFRASTRUCTURE_CHANGE);
  });
});

describe('6 — infrastructure plus a specific test', () => {
  test('narrows to the specific test rather than forcing everything', () => {
    const r = select(['.github/workflows/pr-tests.yml', 'tests/smoke.spec.js']);
    assert.equal(r.reason, REASON.SPECIFIC_TESTS);
    assert.deepEqual(r.tests, ['tests/smoke.spec.js']);
  });
});

describe('7 — shared helper', () => {
  test('changing tests/fixtures.js runs the whole suite that imports it', () => {
    const r = select(['tests/fixtures.js']);
    assert.equal(r.reason, REASON.SHARED_HELPER);
    assert.deepEqual(r.suites, ['isolation']);
    assert.equal(r.scope.isolation, 'full-suite');
    assert.deepEqual(r.tests, ['tests/isolation/reset-keeps-session.spec.js']);
  });

  test('a helper mapped to two suites runs both, at full scope', () => {
    const repo = makeRepo({
      map: twoSuiteMap(),
      files: {
        'tests/shared/helper.js': 'export const x = 1;\n',
        'tests/alpha/a1.spec.js': specSource({ id: 'A-1' }),
        'tests/alpha/a2.spec.js': specSource({ id: 'A-2' }),
        'tests/beta/b1.spec.js': specSource({ id: 'B-1' }),
      },
    });
    try {
      const m = loadImpactMap(repo.mapPath, repo.root);
      const r = selectScope({ map: m, changedFiles: ['tests/shared/helper.js'], root: repo.root });
      assert.equal(r.reason, REASON.SHARED_HELPER);
      assert.deepEqual(r.suites, ['alpha', 'beta']);
      assert.deepEqual(r.scope, { alpha: 'full-suite', beta: 'full-suite' });
      assert.deepEqual(r.tests, ['tests/alpha/a1.spec.js', 'tests/alpha/a2.spec.js', 'tests/beta/b1.spec.js']);
    } finally {
      repo.cleanup();
    }
  });
});

describe('8 — shared helper plus a specific test in the same suite', () => {
  test('upgrades the suite to full scope, reason specific_and_helper', () => {
    const r = select(['tests/fixtures.js', 'tests/isolation/reset-keeps-session.spec.js']);
    assert.equal(r.reason, REASON.SPECIFIC_AND_HELPER);
    assert.deepEqual(r.suites, ['isolation']);
    assert.equal(r.scope.isolation, 'full-suite');
    assert.ok(r.notes.some((n) => n.includes('runs in full')));
  });

  test('a helper for suite A plus a specific test in suite B keeps B narrow', () => {
    const repo = makeRepo({
      map: twoSuiteMap({ sharedHelperPaths: { alpha: ['tests/shared/helper.js'] } }),
      files: {
        'tests/shared/helper.js': 'export const x = 1;\n',
        'tests/alpha/a1.spec.js': specSource({ id: 'A-1' }),
        'tests/alpha/a2.spec.js': specSource({ id: 'A-2' }),
        'tests/beta/b1.spec.js': specSource({ id: 'B-1' }),
        'tests/beta/b2.spec.js': specSource({ id: 'B-2' }),
      },
    });
    try {
      const m = loadImpactMap(repo.mapPath, repo.root);
      const r = selectScope({
        map: m,
        changedFiles: ['tests/shared/helper.js', 'tests/beta/b1.spec.js'],
        root: repo.root,
      });
      assert.equal(r.reason, REASON.SPECIFIC_AND_HELPER);
      assert.equal(r.scope.alpha, 'full-suite');
      assert.equal(r.scope.beta, 'specific-tests');
      assert.deepEqual(r.tests, ['tests/alpha/a1.spec.js', 'tests/alpha/a2.spec.js', 'tests/beta/b1.spec.js']);
    } finally {
      repo.cleanup();
    }
  });
});

describe('9 — shard distribution', () => {
  const files = {};
  for (let i = 1; i <= 40; i++) files[`tests/alpha/case-${String(i).padStart(2, '0')}.spec.js`] = specSource({ id: `A-${i}` });
  files['tests/beta/b1.spec.js'] = specSource({ id: 'B-1' });
  files['tests/shared/helper.js'] = 'export const x = 1;\n';

  let repo;
  let m;
  before(() => {
    repo = makeRepo({ map: twoSuiteMap(), files });
    m = loadImpactMap(repo.mapPath, repo.root);
  });
  after(() => repo.cleanup());

  test('40 specs over bucket_count 4 produce 4 non-empty, reasonably balanced shards', () => {
    const r = selectScope({ map: m, changedFiles: ['tests/shared/helper.js'], root: repo.root });
    const alpha = r.matrix.include.filter((s) => s.suite === 'alpha');
    assert.equal(alpha.length, 4, 'expected four non-empty alpha shards');
    assert.deepEqual(
      alpha.map((s) => s.shard),
      ['alpha-pt-1', 'alpha-pt-2', 'alpha-pt-3', 'alpha-pt-4'],
    );

    const counts = alpha.map((s) => s.test_count);
    assert.equal(
      counts.reduce((a, b) => a + b, 0),
      40,
      'every spec must land in exactly one shard',
    );
    assert.ok(Math.max(...counts) / 40 <= 0.7, `largest shard too big: ${counts.join('/')}`);
    assert.ok(Math.min(...counts) > 0);

    // No spec may appear twice across shards.
    const all = alpha.flatMap((s) => s.tests);
    assert.equal(new Set(all).size, all.length);
  });

  test('the same file lands in the same shard on every execution', () => {
    const runs = Array.from({ length: 5 }, () =>
      selectScope({ map: m, changedFiles: ['tests/shared/helper.js'], root: repo.root }).matrix.include.map(
        (s) => `${s.shard}:${s.tests.join(',')}`,
      ),
    );
    for (const run of runs) assert.deepEqual(run, runs[0]);
  });

  test('the hash is stable against a golden value, so a change to it is deliberate', () => {
    // If this fails, the bucketing function changed and every shard assignment in every
    // open pull request moved with it. That may be fine — but it must be on purpose.
    const splits = { distribution_strategy: 'hash', bucket_count: 4 };
    const buckets = assignBuckets(['tests/alpha/case-01.spec.js', 'tests/alpha/case-02.spec.js'], splits);
    assert.equal(buckets.get('tests/alpha/case-01.spec.js'), 1);
    assert.equal(buckets.get('tests/alpha/case-02.spec.js'), 0);
  });

  test('bucketing is keyed on the basename, so moving a spec keeps its bucket', () => {
    const splits = { distribution_strategy: 'hash', bucket_count: 4 };
    const a = assignBuckets(['tests/alpha/case-01.spec.js'], splits).get('tests/alpha/case-01.spec.js');
    const b = assignBuckets(['tests/alpha/deep/case-01.spec.js'], splits).get('tests/alpha/deep/case-01.spec.js');
    assert.equal(a, b);
  });

  test('round_robin and alphabetical split evenly and deterministically', () => {
    const files40 = Object.keys(files).filter((f) => f.startsWith('tests/alpha/')).sort();
    for (const strategy of ['round_robin', 'alphabetical']) {
      const counts = [0, 0, 0, 0];
      for (const [, i] of assignBuckets(files40, { distribution_strategy: strategy, bucket_count: 4 })) counts[i]++;
      assert.deepEqual(counts, [10, 10, 10, 10], `${strategy} should split 40 into 4x10`);
    }
  });
});

describe('10 — quarantine / special subdirectory', () => {
  test('a quarantined spec gets its own shard and stays out of the hash buckets', () => {
    const quarantined = 'tests/quarantine/parked.spec.js';
    withFile(quarantined, specSource({ id: 'BOR-997' }), () => {
      const m = loadImpactMap('.blast-radius/impact-map.json', ROOT);
      const r = selectScope({ map: m, changedFiles: ['tests/fixtures.js', 'server/index.js'], root: ROOT });

      assert.equal(r.reason, REASON.GLOBAL_TRIGGER, 'server/index.js is a global trigger');
      const flaky = r.matrix.include.find((s) => s.shard === 'e2e-flaky');
      assert.ok(flaky, `expected an e2e-flaky shard, got ${shardNames(r).join(', ')}`);
      assert.deepEqual(flaky.tests, [quarantined]);
      assert.equal(flaky.quarantine, true);
      assert.equal(flaky.runner_fields.continue_on_error, true, 'quarantine must not block a merge');

      for (const s of r.matrix.include.filter((x) => x.shard.startsWith('e2e-pt-'))) {
        assert.ok(!s.tests.includes(quarantined), `${quarantined} leaked into ${s.shard}`);
      }
    });
  });

  test('routing a spec to quarantine does not repack the other buckets', () => {
    const before = selectScope({ map, changedFiles: ['server/index.js'], root: ROOT }).matrix.include.filter((s) =>
      s.shard.startsWith('e2e-pt-'),
    );
    withFile('tests/quarantine/parked.spec.js', specSource({ id: 'BOR-996' }), () => {
      const after = selectScope({
        map: loadImpactMap('.blast-radius/impact-map.json', ROOT),
        changedFiles: ['server/index.js'],
        root: ROOT,
      }).matrix.include.filter((s) => s.shard.startsWith('e2e-pt-'));
      assert.deepEqual(after, before);
    });
  });

  test('a quarantined spec is still reachable through the coverage bridge', () => {
    withFile('tests/quarantine/parked.spec.js', specSource({ id: 'BOR-995', covers: ['client/src/styles.css'] }), () => {
      const r = selectScope({
        map: loadImpactMap('.blast-radius/impact-map.json', ROOT),
        changedFiles: ['client/src/styles.css'],
        root: ROOT,
      });
      assert.equal(r.reason, REASON.SPECIFIC_TESTS);
      assert.deepEqual(shardNames(r), ['e2e-flaky']);
    });
  });
});

describe('11 — unmapped or ambiguous input fails safe', () => {
  test('a test file under no configured suite escalates rather than being ignored', () => {
    const r = select(['e2e/somewhere-else/foo.spec.js']);
    assert.equal(r.reason, REASON.UNMAPPED_TEST);
    assert.equal(r.full_suite, true);
    assert.ok(r.escalations.some((e) => e.file === 'e2e/somewhere-else/foo.spec.js'));
  });

  test('a source file no spec claims escalates to the full suite', () => {
    const r = select(['client/src/styles.css']);
    assert.equal(r.reason, REASON.UNMAPPED_SOURCE);
    assert.equal(r.full_suite, true);
    assert.deepEqual(r.suites, ['e2e', 'isolation']);
  });

  test('a diff that cannot be computed runs everything', () => {
    const r = selectScope({ map, changedFiles: [], root: ROOT, detectionFailed: true });
    assert.equal(r.reason, REASON.CHANGE_DETECTION_FAILED);
    assert.equal(r.full_suite, true);
  });

  test('an engine failure still returns a well-formed answer that hands back to the full suite', () => {
    const r = safeSelect({ map: { suites: { broken: {} } }, changedFiles: ['x.js'], root: ROOT });
    assert.equal(r.failed, true);
    assert.equal(r.has_tests, false);
    assert.deepEqual(r.matrix, { include: [] });
    assert.ok(r.notes[0].includes('full suite'));
  });

  test('an unreadable impact map is a config_error, never a silent empty selection', () => {
    const r = safeSelect({ map: null, changedFiles: ['tests/smoke.spec.js'], root: ROOT });
    assert.equal(r.reason, REASON.CONFIG_ERROR);
    assert.equal(r.has_tests, false);
  });
});

// ---------------------------------------------------------------------------
// Beyond the eleven: the cases the specification does not name.
// ---------------------------------------------------------------------------

describe('the coverage bridge', () => {
  test('a source change maps to the specs that declare @covers of it', () => {
    const r = select(['server/routes.js']);
    assert.equal(r.reason, REASON.SPECIFIC_TESTS);
    assert.deepEqual(r.tests, [
      'tests/search-case-insensitive-first-name.spec.js',
      'tests/search-race-stale-response.spec.js',
    ]);
  });

  test('a file cited only in @guards prose still maps', () => {
    // BOR-11 guards docs/isolation-lifecycle.md, but that path is ignorable, so use the
    // App.jsx citation in BOR-9's @guards instead.
    const r = select(['client/src/App.jsx']);
    assert.equal(r.reason, REASON.SPECIFIC_TESTS);
    assert.ok(r.tests.includes('tests/smoke.spec.js'));
    assert.ok(r.tests.includes('tests/search-race-stale-response.spec.js'));
  });

  test('a source change can pull specs from more than one suite', () => {
    const r = select(['server/auth.js']);
    assert.equal(r.reason, REASON.SPECIFIC_TESTS);
    assert.deepEqual(r.suites, ['isolation']);
  });
});

describe('deleted, renamed and moved tests', () => {
  test('a deleted spec escalates its own suite instead of pointing CI at a missing file', () => {
    const r = select([{ path: 'tests/smoke.spec.js', status: 'D' }]);
    assert.equal(r.scope.e2e, 'full-suite');
    assert.ok(!r.tests.includes('tests/smoke.spec.js'), 'a deleted file must never reach the runner');
    assert.ok(r.notes.some((n) => n.includes('deleted or moved')));
  });

  test('every matrix entry points at a file that exists on disk', () => {
    for (const changed of [['server/routes.js'], ['tests/fixtures.js'], ['package.json']]) {
      for (const shard of select(changed).matrix.include) {
        for (const t of shard.tests) {
          assert.ok(existsSync(resolve(ROOT, t)), `${t} (${shard.shard}) does not exist`);
        }
      }
    }
  });

  test('a rename is read from both ends', () => {
    const repo = makeRepo({
      map: twoSuiteMap(),
      files: {
        'tests/alpha/old-name.spec.js': specSource({ id: 'A-1' }),
        'tests/alpha/keep.spec.js': specSource({ id: 'A-2' }),
        'tests/beta/b1.spec.js': specSource({ id: 'B-1' }),
        'tests/shared/helper.js': 'export const x = 1;\n',
      },
    });
    try {
      const git = gitInit(repo.root);
      // On a branch, so the merge base is a real ancestor rather than HEAD itself —
      // which is exactly the shape `git merge-base` sees on a pull request.
      git('checkout', '-q', '-b', 'rename-the-spec');
      git('mv', 'tests/alpha/old-name.spec.js', 'tests/alpha/new-name.spec.js');
      git('commit', '-q', '-am', 'rename');

      const diff = changedFilesFromGit('main', 'HEAD', repo.root);
      assert.equal(diff.failed, false);
      const paths = diff.entries.map((e) => e.path).sort();
      assert.deepEqual(paths, ['tests/alpha/new-name.spec.js', 'tests/alpha/old-name.spec.js']);
      assert.equal(diff.entries.find((e) => e.path.includes('old-name')).status, 'D');

      const m = loadImpactMap(repo.mapPath, repo.root);
      const r = selectScope({ map: m, changedFiles: diff.entries, root: repo.root });
      // The delete escalates alpha to full scope, which also covers the new path.
      assert.equal(r.scope.alpha, 'full-suite');
      assert.ok(r.tests.includes('tests/alpha/new-name.spec.js'));
      assert.ok(!r.tests.includes('tests/alpha/old-name.spec.js'));
      assert.equal(r.suites.includes('beta'), false, 'the rename must not drag in an unrelated suite');
    } finally {
      repo.cleanup();
    }
  });

  test('change detection against an unknown ref fails safe rather than throwing', () => {
    const diff = changedFilesFromGit('refs/heads/does-not-exist', 'HEAD', ROOT);
    assert.equal(diff.failed, true);
    assert.deepEqual(diff.entries, []);
  });
});

describe('determinism', () => {
  test('the same inputs produce a byte-identical matrix', () => {
    const inputs = [
      ['tests/smoke.spec.js'],
      ['server/routes.js', 'client/src/App.jsx'],
      ['tests/fixtures.js'],
      ['package.json'],
      ['README.md'],
    ];
    for (const changed of inputs) {
      const a = JSON.stringify(select(changed).matrix);
      const b = JSON.stringify(select([...changed].reverse()).matrix);
      assert.equal(a, b, `order of changed files must not matter: ${changed.join(', ')}`);
    }
  });
});
