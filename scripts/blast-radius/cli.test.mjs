/**
 * CLI-level tests for generate-matrix.
 *
 * The engine can be perfectly correct and still be useless if the command that CI runs
 * exits non-zero, writes the wrong file, or emits a GITHUB_OUTPUT block Actions cannot
 * parse. These tests exercise the actual process boundary.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { makeRepo, specSource, twoSuiteMap, gitInit } from './testkit.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const CLI = resolve(ROOT, 'scripts/blast-radius/generate-matrix.mjs');

/** Run the CLI from the repository root. Never throws: exit status is part of the result. */
function run(args, env = {}) {
  try {
    const stdout = execFileSync('node', [CLI, ...args], {
      cwd: ROOT,
      encoding: 'utf8',
      env: { ...process.env, ...env },
    });
    return { status: 0, stdout };
  } catch (err) {
    return { status: err.status ?? 1, stdout: err.stdout ?? '', stderr: err.stderr ?? '' };
  }
}

function withTmpDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'br-cli-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('generate-matrix CLI', () => {
  test('--changed prints a parseable result to stdout', () => {
    const r = run(['--changed', 'tests/smoke.spec.js']);
    assert.equal(r.status, 0);
    const out = JSON.parse(r.stdout);
    assert.equal(out.reason, 'specific_tests');
    assert.deepEqual(out.tests, ['tests/smoke.spec.js']);
  });

  test('a comma- or newline-separated list both work', () => {
    const a = JSON.parse(run(['--changed', 'tests/smoke.spec.js,README.md']).stdout);
    const b = JSON.parse(run(['--changed', 'tests/smoke.spec.js\nREADME.md']).stdout);
    assert.deepEqual(a.tests, b.tests);
  });

  test('--out-json and --out-markdown write both artefacts', () => {
    withTmpDir((dir) => {
      const json = join(dir, 'selection.json');
      const md = join(dir, 'selection.md');
      const r = run(['--changed', 'server/routes.js', '--out-json', json, '--out-markdown', md]);
      assert.equal(r.status, 0);

      const parsed = JSON.parse(readFileSync(json, 'utf8'));
      assert.equal(parsed.reason, 'specific_tests');
      assert.equal(parsed.shard_count, parsed.matrix.include.length);

      const summary = readFileSync(md, 'utf8');
      assert.match(summary, /## 💥 Blast Radius/);
      assert.match(summary, /specific_tests/);
      assert.match(summary, /search-race-stale-response\.spec\.js/);
    });
  });

  test('the emitted matrix is valid JSON in the shape Actions expects', () => {
    withTmpDir((dir) => {
      const out = join(dir, 'github-output.txt');
      run(['--changed', 'tests/fixtures.js', '--github-output'], { GITHUB_OUTPUT: out });
      const text = readFileSync(out, 'utf8');

      // Heredoc form, because a matrix is multi-character JSON and `k=v` would break on it.
      assert.match(text, /^matrix<<__BLAST_RADIUS__$/m);
      const matrix = JSON.parse(text.match(/^matrix<<__BLAST_RADIUS__\n([\s\S]*?)\n__BLAST_RADIUS__$/m)[1]);
      assert.ok(Array.isArray(matrix.include));
      for (const entry of matrix.include) {
        assert.equal(typeof entry.suite, 'string');
        assert.equal(typeof entry.shard, 'string');
        assert.equal(typeof entry.spec_args, 'string');
        assert.ok(Array.isArray(entry.tests) && entry.tests.length > 0, 'no empty shard may be emitted');
      }

      for (const key of ['mode', 'reason', 'has_tests', 'test_count', 'suite_count', 'shard_count', 'suites']) {
        assert.match(text, new RegExp(`^${key}<<__BLAST_RADIUS__$`, 'm'), `missing output: ${key}`);
      }
      assert.match(text, /^mode<<__BLAST_RADIUS__\nblast-radius\n/m);
    });
  });

  test('a docs-only diff reports has_tests=false without failing', () => {
    withTmpDir((dir) => {
      const out = join(dir, 'o.txt');
      const r = run(['--changed', 'README.md', '--github-output'], { GITHUB_OUTPUT: out });
      assert.equal(r.status, 0);
      const text = readFileSync(out, 'utf8');
      assert.match(text, /^has_tests<<__BLAST_RADIUS__\nfalse\n/m);
      assert.match(text, /^reason<<__BLAST_RADIUS__\nno_tests_needed\n/m);
    });
  });

  test('a broken map exits 0 and hands back to the full suite, rather than failing the job', () => {
    withTmpDir((dir) => {
      const out = join(dir, 'o.txt');
      const r = run(['--map', '.blast-radius/does-not-exist.json', '--changed', 'tests/smoke.spec.js', '--github-output'], {
        GITHUB_OUTPUT: out,
      });
      // Exit 0 on purpose: a non-zero exit would go red instead of falling back, and a red
      // selector job teaches people to disable the selector.
      assert.equal(r.status, 0);
      const text = readFileSync(out, 'utf8');
      assert.match(text, /^mode<<__BLAST_RADIUS__\nfull\n/m);
      assert.match(text, /^reason<<__BLAST_RADIUS__\nconfig_error\n/m);
      assert.match(text, /^has_tests<<__BLAST_RADIUS__\nfalse\n/m);
    });
  });

  test('no input at all is treated as detection failure, not as an empty diff', () => {
    withTmpDir((dir) => {
      const out = join(dir, 'o.txt');
      const r = run(['--github-output'], { GITHUB_OUTPUT: out });
      assert.equal(r.status, 0);
      assert.match(readFileSync(out, 'utf8'), /^reason<<__BLAST_RADIUS__\nchange_detection_failed\n/m);
    });
  });

  test('--git-base diffs against the merge base of a branch', () => {
    const repo = makeRepo({
      map: twoSuiteMap(),
      files: {
        'tests/alpha/a1.spec.js': specSource({ id: 'A-1' }),
        'tests/alpha/a2.spec.js': specSource({ id: 'A-2' }),
        'tests/beta/b1.spec.js': specSource({ id: 'B-1' }),
        'tests/shared/helper.js': 'export const x = 1;\n',
        'README.md': '# demo\n',
      },
    });
    try {
      const git = gitInit(repo.root);
      git('checkout', '-q', '-b', 'feature');
      execFileSync('node', ['-e', "require('fs').appendFileSync('tests/alpha/a1.spec.js','\\n// tweak\\n')"], {
        cwd: repo.root,
      });
      git('commit', '-q', '-am', 'tweak a1');

      // Land an unrelated commit on main. A two-dot diff would drag it in; the merge base
      // must not.
      git('checkout', '-q', 'main');
      execFileSync('node', ['-e', "require('fs').writeFileSync('package.json','{}')"], { cwd: repo.root });
      git('add', '-A');
      git('commit', '-q', '-m', 'unrelated global trigger on main');
      git('checkout', '-q', 'feature');

      const stdout = execFileSync(
        'node',
        [CLI, '--map', repo.mapPath, '--git-base', 'main', '--root', repo.root],
        { cwd: repo.root, encoding: 'utf8' },
      );
      const out = JSON.parse(stdout);
      assert.equal(out.reason, 'specific_tests', 'package.json landed on main, not in this PR');
      assert.deepEqual(out.tests, ['tests/alpha/a1.spec.js']);
    } finally {
      repo.cleanup();
    }
  });
});
