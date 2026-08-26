/**
 * Tests for the three guardrails.
 *
 * Each validator exists to convert a specific silent failure into a loud one, so each of
 * these tests plants that exact failure and asserts it is caught. A validator that cannot
 * be shown failing is a validator nobody should trust.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { hashBucket } from './lib.mjs';
import { validateConfig } from './validate-config.mjs';
import { validateDistribution } from './validate-distribution.mjs';
import { validateSharedDeps } from './validate-shared-deps.mjs';
import { makeRepo, specSource, twoSuiteMap } from './testkit.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

/** Build a temp repo, run `fn(mapPath, root)`, always clean up. */
function withRepo({ map, files }, fn) {
  const repo = makeRepo({ map, files });
  try {
    return fn(repo.mapPath, repo.root);
  } finally {
    repo.cleanup();
  }
}

const baseFiles = {
  'tests/alpha/a1.spec.js': specSource({ id: 'A-1' }),
  'tests/alpha/quarantine/q1.spec.js': specSource({ id: 'A-Q' }),
  'tests/beta/b1.spec.js': specSource({ id: 'B-1' }),
  'tests/shared/helper.js': 'export const x = 1;\n',
};

const errorText = (r) => r.errors.join('\n');

// ---------------------------------------------------------------------------

describe('validate-config', () => {
  test('the real impact map in this repository is valid', () => {
    const r = validateConfig('.blast-radius/impact-map.json', ROOT);
    assert.equal(r.ok, true, errorText(r));
  });

  test('a valid synthetic map passes', () => {
    withRepo({ map: twoSuiteMap(), files: baseFiles }, (mapPath, root) => {
      assert.equal(validateConfig(mapPath, root).ok, true);
    });
  });

  test('a test_directory that does not exist is an error, not a silent empty suite', () => {
    const map = twoSuiteMap();
    map.suites.alpha.test_directory = 'tests/aplha'; // the typo this validator exists for
    withRepo({ map, files: baseFiles }, (mapPath, root) => {
      const r = validateConfig(mapPath, root);
      assert.equal(r.ok, false);
      assert.match(errorText(r), /tests\/aplha' does not exist/);
      assert.match(errorText(r), /silently disables the suite/);
    });
  });

  test('two suites claiming the same test_directory is an error', () => {
    const map = twoSuiteMap();
    map.suites.beta.test_directory = 'tests/alpha';
    withRepo({ map, files: baseFiles }, (mapPath, root) => {
      const r = validateConfig(mapPath, root);
      assert.equal(r.ok, false);
      assert.match(errorText(r), /already claimed by suite/);
    });
  });

  test('a duplicate suite key is caught even though JSON.parse would swallow it', () => {
    const raw = JSON.stringify(twoSuiteMap(), null, 2).replace('"beta": {', '"alpha": {');
    withRepo({ files: { ...baseFiles, '.blast-radius/impact-map.json': raw } }, (_m, root) => {
      const r = validateConfig('.blast-radius/impact-map.json', root);
      assert.equal(r.ok, false);
      assert.match(errorText(r), /duplicate suite key/);
    });
  });

  test('a special_subdir pointing at a directory that does not exist is an error', () => {
    const map = twoSuiteMap();
    map.suites.alpha.splits.special_subdirs = { 'quarantine-typo': 'alpha-flaky' };
    withRepo({ map, files: baseFiles }, (mapPath, root) => {
      const r = validateConfig(mapPath, root);
      assert.equal(r.ok, false);
      assert.match(errorText(r), /does not exist/);
      assert.match(errorText(r), /a README is enough/);
    });
  });

  test('a special shard name that collides with the bucket prefix is an error', () => {
    const map = twoSuiteMap();
    map.suites.alpha.splits.special_subdirs = { quarantine: 'alpha-pt-flaky' };
    withRepo({ map, files: baseFiles }, (mapPath, root) => {
      const r = validateConfig(mapPath, root);
      assert.equal(r.ok, false);
      assert.match(errorText(r), /collides with the bucket prefix/);
    });
  });

  test('sharedHelperPaths naming an unknown suite is an error', () => {
    const map = twoSuiteMap();
    map.sharedHelperPaths = { gamma: ['tests/shared/helper.js'] };
    withRepo({ map, files: baseFiles }, (mapPath, root) => {
      const r = validateConfig(mapPath, root);
      assert.equal(r.ok, false);
      assert.match(errorText(r), /not defined in suites/);
    });
  });

  test('a shared helper path that resolves to nothing is an error', () => {
    const map = twoSuiteMap();
    map.sharedHelperPaths = { alpha: ['tests/shared/gone.js'] };
    withRepo({ map, files: baseFiles }, (mapPath, root) => {
      const r = validateConfig(mapPath, root);
      assert.equal(r.ok, false);
      assert.match(errorText(r), /helper changes fan out to nothing/);
    });
  });

  test('a helper path written as a glob only has to compile', () => {
    const map = twoSuiteMap();
    map.sharedHelperPaths = { alpha: ['tests/shared/**'] };
    withRepo({ map, files: baseFiles }, (mapPath, root) => {
      assert.equal(validateConfig(mapPath, root).ok, true);
    });
  });

  test('a non-string entry in a glob list is an error', () => {
    const map = twoSuiteMap();
    map.globalTriggers = ['package.json', 42];
    withRepo({ map, files: baseFiles }, (mapPath, root) => {
      const r = validateConfig(mapPath, root);
      assert.equal(r.ok, false);
      assert.match(errorText(r), /globalTriggers\[1\]/);
    });
  });

  test('a testFileGlob that matches nothing anywhere is an error', () => {
    const map = twoSuiteMap();
    map.testFileGlob = '**/*.cy.ts';
    withRepo({ map, files: baseFiles }, (mapPath, root) => {
      const r = validateConfig(mapPath, root);
      assert.equal(r.ok, false);
      assert.match(errorText(r), /no suite owns a single test file/);
    });
  });

  test('a suite that owns no tests warns but does not fail', () => {
    const map = twoSuiteMap();
    const files = { ...baseFiles };
    delete files['tests/beta/b1.spec.js'];
    files['tests/beta/.keep'] = '';
    withRepo({ map, files }, (mapPath, root) => {
      const r = validateConfig(mapPath, root);
      assert.equal(r.ok, true);
      assert.match(r.warnings.join('\n'), /owns 0 test files/);
    });
  });

  test('a malformed map fails before any other check can mask it', () => {
    withRepo({ files: { '.blast-radius/impact-map.json': '{ nope' } }, (_m, root) => {
      const r = validateConfig('.blast-radius/impact-map.json', root);
      assert.equal(r.ok, false);
      assert.match(errorText(r), /not valid JSON/);
    });
  });
});

// ---------------------------------------------------------------------------

describe('validate-distribution', () => {
  test('the real repository is within limits', () => {
    const r = validateDistribution('.blast-radius/impact-map.json', ROOT);
    assert.equal(r.ok, true, errorText(r));
  });

  test('a suite too small to balance is reported, not failed', () => {
    withRepo({ map: twoSuiteMap(), files: baseFiles }, (mapPath, root) => {
      const r = validateDistribution(mapPath, root);
      assert.equal(r.ok, true);
      const alpha = r.report.find((x) => x.suite === 'alpha');
      assert.match(alpha.note, /too small to judge balance/);
    });
  });

  test('a suite with no splits is reported as a single shard', () => {
    withRepo({ map: twoSuiteMap(), files: baseFiles }, (mapPath, root) => {
      const beta = validateDistribution(mapPath, root).report.find((x) => x.suite === 'beta');
      assert.equal(beta.split, false);
    });
  });

  test('a pathologically packed suite fails with the bucket counts in the message', () => {
    // Choose filenames that all hash into the same bucket, which is exactly the shape
    // that makes sharding a lie: four jobs, one of them doing all the work.
    const map = twoSuiteMap();
    map.suites.alpha.splits.bucket_count = 2;
    map.suites.alpha.splits.special_subdirs = {};

    const files = { 'tests/beta/b1.spec.js': specSource({ id: 'B-1' }), 'tests/shared/helper.js': 'export const x = 1;\n' };
    let packed = 0;
    let other = 0;
    for (let i = 0; packed < 9 || other < 1; i++) {
      const name = `case-${i}.spec.js`;
      if (hashBucket(name, 2) === 0 && packed < 9) {
        files[`tests/alpha/${name}`] = specSource({ id: `A-${i}` });
        packed++;
      } else if (hashBucket(name, 2) === 1 && other < 1) {
        files[`tests/alpha/${name}`] = specSource({ id: `A-${i}` });
        other++;
      }
    }

    withRepo({ map, files }, (mapPath, root) => {
      const r = validateDistribution(mapPath, root);
      assert.equal(r.ok, false, 'a 9/1 split across two buckets must fail');
      assert.match(errorText(r), /over the 70% limit/);
      assert.match(errorText(r), /Buckets: \[9, 1\]/);
      assert.match(errorText(r), /round_robin/, 'the error should say what to do about it');
    });
  });

  test('quarantined specs are counted separately from the buckets', () => {
    const map = twoSuiteMap();
    const files = { ...baseFiles };
    for (let i = 0; i < 10; i++) files[`tests/alpha/c${i}.spec.js`] = specSource({ id: `A-${i}` });
    withRepo({ map, files }, (mapPath, root) => {
      const alpha = validateDistribution(mapPath, root).report.find((x) => x.suite === 'alpha');
      assert.equal(alpha.quarantined['alpha-flaky'], 1);
      assert.equal(alpha.total, 11, 'the quarantined spec is out of the bucketed total');
    });
  });
});

// ---------------------------------------------------------------------------

describe('validate-shared-deps', () => {
  test('the real repository maps every helper its specs import', () => {
    const r = validateSharedDeps('.blast-radius/impact-map.json', ROOT);
    assert.equal(r.ok, true, errorText(r));
    assert.ok(r.graph.some((g) => g.helper === 'tests/fixtures.js'));
  });

  test('an undeclared helper fails, and the message contains the fix', () => {
    const map = twoSuiteMap({ sharedHelperPaths: {} });
    withRepo(
      {
        map,
        files: {
          ...baseFiles,
          'tests/alpha/a1.spec.js': `import { x } from '../shared/helper.js';\n${specSource({ id: 'A-1' })}`,
        },
      },
      (mapPath, root) => {
        const r = validateSharedDeps(mapPath, root);
        assert.equal(r.ok, false);
        assert.match(errorText(r), /undeclared helper/);
        assert.match(errorText(r), /would select NO tests/);
        assert.match(errorText(r), /"alpha": \["tests\/shared\/helper\.js"\]/, 'suggest the exact JSON to paste');
      },
    );
  });

  test('a helper reached only through another helper is still required to be declared', () => {
    const map = twoSuiteMap({ sharedHelperPaths: { alpha: ['tests/shared/helper.js'] } });
    withRepo(
      {
        map,
        files: {
          ...baseFiles,
          'tests/shared/helper.js': "export { deep } from './deep.js';\n",
          'tests/shared/deep.js': 'export const deep = 1;\n',
          'tests/alpha/a1.spec.js': `import { deep } from '../shared/helper.js';\n${specSource({ id: 'A-1' })}`,
        },
      },
      (mapPath, root) => {
        const r = validateSharedDeps(mapPath, root);
        assert.equal(r.ok, false, 'the transitive dependency must not be invisible');
        assert.match(errorText(r), /tests\/shared\/deep\.js/);
      },
    );
  });

  test('declaring the whole helper directory satisfies the transitive case', () => {
    const map = twoSuiteMap({ sharedHelperPaths: { alpha: ['tests/shared'], beta: [] } });
    withRepo(
      {
        map,
        files: {
          ...baseFiles,
          'tests/shared/helper.js': "export { deep } from './deep.js';\n",
          'tests/shared/deep.js': 'export const deep = 1;\n',
          'tests/alpha/a1.spec.js': `import { deep } from '../shared/helper.js';\n${specSource({ id: 'A-1' })}`,
        },
      },
      (mapPath, root) => {
        assert.equal(validateSharedDeps(mapPath, root).ok, true);
      },
    );
  });

  test('a computed import fails, because it cannot be followed', () => {
    const map = twoSuiteMap({ sharedHelperPaths: {} });
    withRepo(
      {
        map,
        files: {
          ...baseFiles,
          'tests/alpha/a1.spec.js': `const h = await import(\`../shared/\${name}.js\`);\n${specSource({ id: 'A-1' })}`,
        },
      },
      (mapPath, root) => {
        const r = validateSharedDeps(mapPath, root);
        assert.equal(r.ok, false);
        assert.match(errorText(r), /cannot be read statically/);
      },
    );
  });

  test('an import that resolves to nothing fails', () => {
    const map = twoSuiteMap({ sharedHelperPaths: {} });
    withRepo(
      {
        map,
        files: {
          ...baseFiles,
          'tests/alpha/a1.spec.js': `import { x } from '../shared/missing.js';\n${specSource({ id: 'A-1' })}`,
        },
      },
      (mapPath, root) => {
        const r = validateSharedDeps(mapPath, root);
        assert.equal(r.ok, false);
        assert.match(errorText(r), /does not resolve to a file/);
      },
    );
  });

  test('an extensionless specifier resolves the way Node would', () => {
    const map = twoSuiteMap({ sharedHelperPaths: { alpha: ['tests/shared/helper.js'] } });
    withRepo(
      {
        map,
        files: {
          ...baseFiles,
          'tests/alpha/a1.spec.js': `import { x } from '../shared/helper';\n${specSource({ id: 'A-1' })}`,
        },
      },
      (mapPath, root) => {
        assert.equal(validateSharedDeps(mapPath, root).ok, true);
      },
    );
  });

  test('a spec importing another spec is not treated as a helper relationship', () => {
    const map = twoSuiteMap({ sharedHelperPaths: {} });
    withRepo(
      {
        map,
        files: {
          ...baseFiles,
          'tests/alpha/a1.spec.js': `import './a2.spec.js';\n${specSource({ id: 'A-1' })}`,
          'tests/alpha/a2.spec.js': specSource({ id: 'A-2' }),
        },
      },
      (mapPath, root) => {
        assert.equal(validateSharedDeps(mapPath, root).ok, true);
      },
    );
  });

  test('a declared-but-unused helper warns rather than failing', () => {
    const map = twoSuiteMap({ sharedHelperPaths: { alpha: ['tests/shared/helper.js'] } });
    withRepo({ map, files: baseFiles }, (mapPath, root) => {
      const r = validateSharedDeps(mapPath, root);
      assert.equal(r.ok, true, 'over-declaring only ever widens a run');
      assert.match(r.warnings.join('\n'), /no spec in that suite imports/);
    });
  });
});
