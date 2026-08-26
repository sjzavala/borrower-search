/**
 * Unit tests for the Blast Radius primitives.
 *
 * These cover the pieces the acceptance tests exercise only indirectly: glob semantics,
 * longest-prefix ownership, bucketing, header parsing and import scanning. A bug in any
 * of them shows up in the acceptance suite as a confusing selection; here it shows up as
 * the actual defect.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
  ConfigError,
  assignBuckets,
  findDuplicateSuiteKeys,
  globToRegExp,
  hashBucket,
  isTestFile,
  isUnder,
  loadImpactMap,
  matchesAny,
  normalisePath,
  parseSpecHeader,
  pathsMatch,
  scanImports,
  shardSuite,
  specsCovering,
  suiteKeysByDepth,
  suiteOwning,
} from './lib.mjs';
import { makeRepo, specSource, twoSuiteMap } from './testkit.mjs';

describe('globToRegExp', () => {
  test('* does not cross directory boundaries', () => {
    assert.ok(globToRegExp('server/*.js').test('server/routes.js'));
    assert.ok(!globToRegExp('server/*.js').test('server/db/pool.js'));
  });

  test('** crosses directory boundaries', () => {
    assert.ok(globToRegExp('client/**/*.jsx').test('client/src/App.jsx'));
    assert.ok(globToRegExp('client/**/*.jsx').test('client/src/deep/App.jsx'));
  });

  test('**/ matches zero directories', () => {
    assert.ok(globToRegExp('**/*.md').test('README.md'));
    assert.ok(globToRegExp('**/*.md').test('docs/guide/setup.md'));
  });

  test('a trailing ** matches everything below', () => {
    assert.ok(globToRegExp('.github/workflows/**').test('.github/workflows/pr-tests.yml'));
    assert.ok(!globToRegExp('.github/workflows/**').test('.github/dependabot.yml'));
  });

  test('{a,b} alternation, literal dots, single-char ?', () => {
    assert.ok(globToRegExp('vite.config.{js,ts}').test('vite.config.ts'));
    assert.ok(!globToRegExp('package.json').test('packageXjson'));
    assert.ok(globToRegExp('v?.js').test('v1.js'));
    assert.ok(!globToRegExp('v?.js').test('v10.js'));
  });

  test('matchesAny is false for an empty or missing list', () => {
    assert.equal(matchesAny('a.js', []), false);
    assert.equal(matchesAny('a.js', undefined), false);
  });
});

describe('path helpers', () => {
  test('normalisePath strips ./ and leading slashes', () => {
    assert.equal(normalisePath('./tests/a.spec.js'), 'tests/a.spec.js');
    assert.equal(normalisePath('/tests/a.spec.js'), 'tests/a.spec.js');
  });

  test('pathsMatch tolerates relative citations from spec headers', () => {
    assert.ok(pathsMatch('server/routes.js', '../server/routes.js'));
    assert.ok(pathsMatch('a/b/c.js', 'b/c.js'));
    assert.ok(!pathsMatch('a/routes.js', 'a/other-routes.js'), 'must not match on a bare suffix');
  });

  test('isUnder respects segment boundaries', () => {
    assert.ok(isUnder('tests/isolation/a.spec.js', 'tests'));
    assert.ok(isUnder('tests/a.spec.js', 'tests'));
    assert.ok(!isUnder('tests-extra/a.spec.js', 'tests'), 'a prefix is not a parent directory');
    assert.ok(isUnder('tests', 'tests'));
  });
});

describe('suite ownership', () => {
  const map = {
    suites: {
      e2e: { test_directory: 'tests' },
      isolation: { test_directory: 'tests/isolation' },
      excluded: { test_directory: 'tests/legacy', exclude_pattern: 'tests/legacy/skip/**' },
    },
    testFileGlob: '**/*.spec.js',
  };

  test('the longest matching prefix wins', () => {
    assert.equal(suiteOwning('tests/smoke.spec.js', map), 'e2e');
    assert.equal(suiteOwning('tests/isolation/a.spec.js', map), 'isolation');
    assert.equal(suiteOwning('tests/isolation/deep/a.spec.js', map), 'isolation');
  });

  test('suiteKeysByDepth orders most-specific first and is stable', () => {
    // tests/isolation (15) > tests/legacy (12) > tests (5)
    assert.deepEqual(suiteKeysByDepth(map), ['isolation', 'excluded', 'e2e']);
  });

  test('an excluded file falls through to the next-shortest claimant', () => {
    assert.equal(suiteOwning('tests/legacy/keep.spec.js', map), 'excluded');
    assert.equal(suiteOwning('tests/legacy/skip/gone.spec.js', map), 'e2e', 'excluded from `excluded`, still under tests/');
  });

  test('nothing outside every test_directory is owned', () => {
    assert.equal(suiteOwning('src/app.spec.js', map), null);
  });

  test('isTestFile uses the configured matcher, not a hardcoded one', () => {
    assert.ok(isTestFile('tests/a.spec.js', map));
    assert.ok(!isTestFile('tests/fixtures.js', map));
    assert.ok(!isTestFile('tests/a.test.js', map), '.test.js is not this repo\'s convention');
  });
});

describe('bucketing', () => {
  test('a single bucket takes everything', () => {
    assert.equal(hashBucket('anything.spec.js', 1), 0);
  });

  test('every bucket index is in range', () => {
    for (let i = 0; i < 200; i++) {
      const b = hashBucket(`case-${i}.spec.js`, 7);
      assert.ok(b >= 0 && b < 7, `${b} out of range`);
    }
  });

  test('hashing is a pure function of the basename', () => {
    assert.equal(hashBucket('x/y/a.spec.js', 5), hashBucket('q/a.spec.js', 5));
  });

  test('alphabetical spreads the remainder over the first buckets', () => {
    const files = ['a', 'b', 'c', 'd', 'e'];
    const counts = [0, 0, 0];
    for (const [, i] of assignBuckets(files, { distribution_strategy: 'alphabetical', bucket_count: 3 })) counts[i]++;
    assert.deepEqual(counts, [2, 2, 1]);
  });

  test('an unknown strategy throws rather than silently defaulting', () => {
    assert.throws(() => assignBuckets(['a'], { distribution_strategy: 'vibes', bucket_count: 2 }), ConfigError);
  });
});

describe('shardSuite', () => {
  const suite = {
    test_directory: 'tests',
    runner_fields: { project: 'chromium' },
    splits: { distribution_strategy: 'round_robin', bucket_count: 3, bucket_prefix: 'e2e-pt-', special_subdirs: { quarantine: 'e2e-flaky' } },
  };

  test('empty buckets produce no matrix entry', () => {
    const shards = shardSuite('e2e', suite, ['tests/a.spec.js']);
    assert.equal(shards.length, 1);
    assert.equal(shards[0].shard, 'e2e-pt-1');
  });

  test('a suite with no splits becomes exactly one shard named for the suite', () => {
    const shards = shardSuite('isolation', { test_directory: 'tests/isolation', runner_fields: { workers: 4 }, splits: null }, [
      'tests/isolation/a.spec.js',
      'tests/isolation/b.spec.js',
    ]);
    assert.equal(shards.length, 1);
    assert.equal(shards[0].shard, 'isolation');
    assert.equal(shards[0].runner_fields.workers, 4);
    assert.equal(shards[0].runner_fields.continue_on_error, false);
  });

  test('special subdirs are removed before bucketing, not after', () => {
    const tests = ['tests/a.spec.js', 'tests/b.spec.js', 'tests/quarantine/q.spec.js'];
    const shards = shardSuite('e2e', suite, tests);
    const flaky = shards.find((s) => s.shard === 'e2e-flaky');
    assert.deepEqual(flaky.tests, ['tests/quarantine/q.spec.js']);
    assert.equal(flaky.runner_fields.continue_on_error, true);

    const buckets = shards.filter((s) => s.shard.startsWith('e2e-pt-'));
    assert.deepEqual(buckets.flatMap((s) => s.tests).sort(), ['tests/a.spec.js', 'tests/b.spec.js']);
  });

  test('no test appears in two shards', () => {
    const tests = Array.from({ length: 30 }, (_, i) => `tests/c${i}.spec.js`);
    const all = shardSuite('e2e', suite, tests).flatMap((s) => s.tests);
    assert.equal(new Set(all).size, all.length);
    assert.equal(all.length, 30);
  });
});

describe('spec headers', () => {
  const source = [
    'import { test } from "@playwright/test";',
    '/**',
    ' * @qase-id BOR-5',
    ' * @covers  server/routes.js client/src/App.jsx',
    ' * @guards  BUG-6 — a lowercase query returned nothing',
    ' *          (server/routes.js:37-39) and also client/src/main.jsx',
    ' */',
    "test('x', { tag: ['@qase:BOR-5', '@regression'] }, async () => {});",
  ].join('\n');

  test('@covers is split on whitespace and commas', () => {
    assert.deepEqual(parseSpecHeader(source).covers, ['server/routes.js', 'client/src/App.jsx']);
  });

  test('@guards prose contributes every cited path, with line numbers stripped', () => {
    const { guardedPaths } = parseSpecHeader(source);
    assert.ok(guardedPaths.includes('server/routes.js'));
    assert.ok(guardedPaths.includes('client/src/main.jsx'));
  });

  test('tags are read from the test options object', () => {
    assert.deepEqual(parseSpecHeader(source).tags, ['@qase:BOR-5', '@regression']);
  });

  test('a spec with no header claims nothing rather than claiming everything', () => {
    const bare = parseSpecHeader("test('x', async () => {});");
    assert.deepEqual(bare.covers, []);
    assert.deepEqual(bare.guardedPaths, []);
  });

  test('specsCovering matches globs as well as literal paths', () => {
    const specs = [
      { file: 'tests/a.spec.js', covers: ['client/**'], guardedPaths: [] },
      { file: 'tests/b.spec.js', covers: [], guardedPaths: ['server/routes.js'] },
    ];
    assert.deepEqual(specsCovering('client/src/App.jsx', specs), ['tests/a.spec.js']);
    assert.deepEqual(specsCovering('server/routes.js', specs), ['tests/b.spec.js']);
    assert.deepEqual(specsCovering('server/auth.js', specs), []);
  });
});

describe('import scanning', () => {
  test('finds static, dynamic and require specifiers, and skips bare ones', () => {
    const repo = makeRepo({
      files: {
        'tests/a.spec.js': [
          "import { test } from '@playwright/test';",
          "import { helper } from './helpers/one.js';",
          "const two = require('../shared/two.js');",
          "const three = await import('./helpers/three.js');",
        ].join('\n'),
      },
    });
    try {
      const { local, computed } = scanImports('tests/a.spec.js', repo.root);
      assert.deepEqual(local, ['shared/two.js', 'tests/helpers/one.js', 'tests/helpers/three.js']);
      assert.deepEqual(computed, []);
    } finally {
      repo.cleanup();
    }
  });

  test('a template-literal specifier is reported as computed, once', () => {
    const repo = makeRepo({
      files: { 'tests/a.spec.js': 'const m = await import(`./helpers/${name}.js`);' },
    });
    try {
      const { local, computed } = scanImports('tests/a.spec.js', repo.root);
      assert.deepEqual(local, []);
      assert.equal(computed.length, 1);
    } finally {
      repo.cleanup();
    }
  });

  test('a non-literal specifier is reported as computed', () => {
    const repo = makeRepo({ files: { 'tests/a.spec.js': 'const m = require(helperPath);' } });
    try {
      assert.equal(scanImports('tests/a.spec.js', repo.root).computed.length, 1);
    } finally {
      repo.cleanup();
    }
  });

  test('an unreadable file reports a problem instead of reporting no imports', () => {
    const { computed } = scanImports('does/not/exist.js', process.cwd());
    assert.equal(computed.length, 1);
  });
});

describe('loadImpactMap', () => {
  const load = (map, extra = {}) => {
    const repo = makeRepo({ map, files: { 'tests/alpha/a.spec.js': specSource({}), ...extra } });
    try {
      return loadImpactMap(repo.mapPath, repo.root);
    } finally {
      repo.cleanup();
    }
  };

  test('accepts the reference shape and fills in the optional fields', () => {
    const m = load(twoSuiteMap());
    assert.deepEqual(Object.keys(m.suites).sort(), ['alpha', 'beta']);
    assert.deepEqual(m.alwaysRunTags, []);
  });

  test('a missing map is a ConfigError, not a crash', () => {
    assert.throws(() => loadImpactMap('.blast-radius/nope.json', process.cwd()), ConfigError);
  });

  test('malformed JSON is a ConfigError naming the file', () => {
    const repo = makeRepo({ files: { '.blast-radius/impact-map.json': '{ not json' } });
    try {
      assert.throws(() => loadImpactMap('.blast-radius/impact-map.json', repo.root), /not valid JSON/);
    } finally {
      repo.cleanup();
    }
  });

  test('a suite without test_directory is rejected', () => {
    assert.throws(() => load({ suites: { a: {} }, testFileGlob: '**/*.spec.js' }), /test_directory/);
  });

  test('a bucket_count of zero is rejected', () => {
    const map = twoSuiteMap();
    map.suites.alpha.splits.bucket_count = 0;
    assert.throws(() => load(map), /bucket_count/);
  });

  test('an unknown distribution_strategy is rejected', () => {
    const map = twoSuiteMap();
    map.suites.alpha.splits.distribution_strategy = 'astrology';
    assert.throws(() => load(map), /distribution_strategy/);
  });

  test('a missing testFileGlob is rejected', () => {
    assert.throws(() => load({ suites: { a: { test_directory: 'tests' } } }), /testFileGlob/);
  });
});

describe('findDuplicateSuiteKeys', () => {
  test('catches a suite name JSON.parse would silently swallow', () => {
    const raw = `{
      "suites": {
        "e2e": { "test_directory": "tests" },
        "e2e": { "test_directory": "other" }
      }
    }`;
    assert.deepEqual(findDuplicateSuiteKeys(raw), ['e2e']);
  });

  test('is not confused by nested keys of the same name', () => {
    const raw = `{
      "suites": {
        "a": { "runner_fields": { "project": "x" } },
        "b": { "runner_fields": { "project": "y" } }
      }
    }`;
    assert.deepEqual(findDuplicateSuiteKeys(raw), []);
  });
});
