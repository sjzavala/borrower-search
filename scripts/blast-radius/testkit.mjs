/**
 * Test helpers for the Blast Radius suite. Not a test file itself — the runner glob is
 * `scripts/blast-radius/*.test.mjs`, so this name is deliberately outside it.
 *
 * `makeRepo` builds a throwaway directory tree plus an impact map, which is how the
 * scenarios that cannot exist in this repository (a forty-spec suite, a suite with a
 * broken test_directory, two suites sharing a helper) get tested without inventing
 * fake structure inside the real one.
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

/**
 * @param {object} opts
 * @param {Record<string,string>} opts.files  repo-relative path -> contents
 * @param {object} opts.map                   impact map, written to .blast-radius/impact-map.json
 * @returns {{ root: string, mapPath: string, cleanup: () => void }}
 */
export function makeRepo({ files = {}, map = null }) {
  const root = mkdtempSync(join(tmpdir(), 'its-test-'));
  const write = (rel, contents) => {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, contents);
  };

  for (const [rel, contents] of Object.entries(files)) write(rel, contents);
  const mapPath = '.blast-radius/impact-map.json';
  if (map) write(mapPath, `${JSON.stringify(map, null, 2)}\n`);

  return { root, mapPath, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

/** A minimal spec body with a traceability header, so coverage-bridge tests have something to parse. */
export function specSource({ id = 'X-1', covers = [], tags = [] } = {}) {
  return [
    "import { test, expect } from '@playwright/test';",
    '',
    '/**',
    ` * @qase-id  ${id}`,
    ` * @covers   ${covers.join(' ')}`,
    ' */',
    `test('${id}', { tag: [${tags.map((t) => `'${t}'`).join(', ')}] }, async ({ page }) => {`,
    '  await page.goto("/");',
    '});',
    '',
  ].join('\n');
}

/** A two-suite map shaped like the real one, for scenarios needing suites A and B. */
export function twoSuiteMap(overrides = {}) {
  return {
    suites: {
      alpha: {
        test_directory: 'tests/alpha',
        exclude_pattern: null,
        runner_fields: { project: 'chromium' },
        splits: { distribution_strategy: 'hash', bucket_count: 4, bucket_prefix: 'alpha-pt-', special_subdirs: { quarantine: 'alpha-flaky' } },
      },
      beta: {
        test_directory: 'tests/beta',
        exclude_pattern: null,
        runner_fields: { project: 'chromium' },
        splits: null,
      },
    },
    sharedHelperPaths: { alpha: ['tests/shared/helper.js'], beta: ['tests/shared/helper.js'] },
    globalTriggers: ['package.json'],
    infrastructurePaths: ['.github/workflows/**'],
    ignorePaths: ['**/*.md'],
    testFileGlob: '**/*.spec.js',
    alwaysRunTags: [],
    coverageBridge: { enabled: true },
    distribution: { max_shard_share: 0.7, min_tests_for_balance_check: 8 },
    metadata: { version: '0.0.1-test' },
    ...overrides,
  };
}

/** Initialise a git repo with one commit, for change-detection tests. */
export function gitInit(root) {
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'its@example.test');
  git('config', 'user.name', 'Blast Radius Test');
  git('config', 'commit.gpgsign', 'false');
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  return git;
}
