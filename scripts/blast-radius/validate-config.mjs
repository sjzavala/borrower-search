#!/usr/bin/env node
/**
 * validate-config — prove the impact map describes the repository that actually exists.
 *
 * The failure this guards against is silent: a `test_directory` with a typo claims no
 * files, so its suite selects nothing, so a whole area of the product stops being tested
 * and CI stays green the entire time. Every check here exists to turn one of those into a
 * loud red build.
 *
 *   node scripts/blast-radius/validate-config.mjs [--map .blast-radius/impact-map.json]
 *
 * Exit 0 = valid (warnings may still be printed). Exit 1 = do not trust this config.
 */

import { existsSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

import {
  ConfigError,
  DEFAULT_MAP_PATH,
  STRATEGIES,
  discoverAllTests,
  globToRegExp,
  isUnder,
  loadImpactMap,
  normalisePath,
} from './lib.mjs';

export function validateConfig(mapPath = DEFAULT_MAP_PATH, root = process.cwd()) {
  const errors = [];
  const warnings = [];
  const fail = (m) => errors.push(m);
  const warn = (m) => warnings.push(m);

  let map;
  try {
    map = loadImpactMap(mapPath, root);
  } catch (err) {
    // Shape errors are fatal and there is nothing further to check.
    return { ok: false, errors: [err instanceof ConfigError ? err.message : String(err)], warnings, map: null };
  }

  const dirExists = (p) => {
    const abs = resolve(root, p);
    return existsSync(abs) && statSync(abs).isDirectory();
  };
  const compiles = (glob, where) => {
    try {
      globToRegExp(glob);
      return true;
    } catch (err) {
      fail(`${where}: '${glob}' is not a usable glob (${err.message})`);
      return false;
    }
  };

  // ---- suites ------------------------------------------------------------
  const seenDirs = new Map();
  for (const [key, suite] of Object.entries(map.suites)) {
    const where = `suite '${key}'`;
    if (!/^[a-z0-9][a-z0-9-]*$/.test(key)) {
      warn(`${where}: key is not lower-kebab-case, which the shard names inherit`);
    }

    const dir = normalisePath(suite.test_directory);
    if (!dirExists(dir)) {
      fail(`${where}: test_directory '${dir}' does not exist. A typo here silently disables the suite.`);
    }
    if (seenDirs.has(dir)) {
      fail(
        `${where}: test_directory '${dir}' is already claimed by suite '${seenDirs.get(dir)}'. ` +
          'Two suites on the same prefix makes ownership ambiguous — longest-prefix matching cannot break the tie.',
      );
    }
    seenDirs.set(dir, key);

    if (suite.exclude_pattern != null) {
      if (typeof suite.exclude_pattern !== 'string') fail(`${where}: exclude_pattern must be a string or null`);
      else compiles(suite.exclude_pattern, `${where} exclude_pattern`);
    }

    if (suite.runner_fields != null && (typeof suite.runner_fields !== 'object' || Array.isArray(suite.runner_fields))) {
      fail(`${where}: runner_fields must be an object`);
    }

    const splits = suite.splits;
    if (splits == null) continue;

    const strategy = splits.distribution_strategy ?? 'hash';
    if (!STRATEGIES.includes(strategy)) fail(`${where}: unknown distribution_strategy '${strategy}'`);
    if (splits.bucket_count > 64) warn(`${where}: bucket_count ${splits.bucket_count} is very large`);

    const special = splits.special_subdirs ?? {};
    if (typeof special !== 'object' || Array.isArray(special)) {
      fail(`${where}: special_subdirs must be an object of { subdir: shard-name }`);
      continue;
    }
    const shardNames = new Set();
    for (const [subdir, shardName] of Object.entries(special)) {
      const full = normalisePath(join(dir, subdir));
      if (!dirExists(full)) {
        fail(
          `${where}: special_subdirs maps '${subdir}' -> '${shardName}', but '${full}' does not exist. ` +
            'Create the directory (a README is enough) or drop the mapping.',
        );
      }
      if (!isUnder(full, dir)) fail(`${where}: special subdir '${full}' escapes test_directory '${dir}'`);
      if (typeof shardName !== 'string' || !shardName) fail(`${where}: special subdir '${subdir}' has no shard name`);
      else if (shardNames.has(shardName)) fail(`${where}: two special subdirs both produce shard '${shardName}'`);
      else shardNames.add(shardName);

      if (shardName.startsWith(splits.bucket_prefix)) {
        fail(
          `${where}: special shard '${shardName}' collides with the bucket prefix '${splits.bucket_prefix}'. ` +
            'Two different shards would answer to the same name.',
        );
      }
    }
  }

  // ---- glob lists --------------------------------------------------------
  for (const field of ['globalTriggers', 'infrastructurePaths', 'ignorePaths']) {
    const value = map[field];
    if (!Array.isArray(value)) {
      fail(`${field} must be an array`);
      continue;
    }
    value.forEach((g, i) => {
      if (typeof g !== 'string' || !g) fail(`${field}[${i}] must be a non-empty string`);
      else compiles(g, field);
    });
  }
  compiles(map.testFileGlob, 'testFileGlob');

  // ---- shared helpers ----------------------------------------------------
  for (const [suiteKey, paths] of Object.entries(map.sharedHelperPaths)) {
    if (!map.suites[suiteKey]) {
      fail(`sharedHelperPaths names suite '${suiteKey}', which is not defined in suites`);
      continue;
    }
    if (!Array.isArray(paths)) {
      fail(`sharedHelperPaths['${suiteKey}'] must be an array`);
      continue;
    }
    for (const p of paths) {
      if (typeof p !== 'string' || !p) {
        fail(`sharedHelperPaths['${suiteKey}'] contains an empty entry`);
        continue;
      }
      // A helper entry may be a file, a directory or a glob. The first two must exist; a
      // glob only has to compile, since it is allowed to describe files not yet written.
      const isGlob = /[*?{}]/.test(p);
      if (isGlob) compiles(p, `sharedHelperPaths['${suiteKey}']`);
      else if (!existsSync(resolve(root, p))) {
        fail(
          `sharedHelperPaths['${suiteKey}']: '${p}' does not exist. ` +
            'A helper path that resolves to nothing means helper changes fan out to nothing.',
        );
      }
    }
  }

  // ---- distribution knobs -------------------------------------------------
  const dist = map.distribution ?? {};
  if (dist.max_shard_share != null && !(dist.max_shard_share > 0 && dist.max_shard_share <= 1)) {
    fail('distribution.max_shard_share must be a fraction in (0, 1]');
  }
  if (dist.min_tests_for_balance_check != null && !Number.isInteger(dist.min_tests_for_balance_check)) {
    fail('distribution.min_tests_for_balance_check must be an integer');
  }

  if (!map.metadata?.version) warn('metadata.version is missing; the PR summary will report "unknown"');

  // ---- does the config actually claim anything? ---------------------------
  if (errors.length === 0) {
    const { bySuite, anomalies } = discoverAllTests(map, root);
    anomalies.forEach((a) => fail(`discovery anomaly: ${a}`));
    for (const [key, tests] of Object.entries(bySuite)) {
      if (!tests.length) {
        warn(
          `suite '${key}' currently owns 0 test files matching '${map.testFileGlob}'. ` +
            'That is fine for a new or empty suite and alarming for an established one.',
        );
      }
    }
    const total = Object.values(bySuite).reduce((n, f) => n + f.length, 0);
    if (total === 0) fail(`no suite owns a single test file. Check testFileGlob ('${map.testFileGlob}').`);
  }

  return { ok: errors.length === 0, errors, warnings, map };
}

function main() {
  const argv = process.argv.slice(2);
  const i = argv.indexOf('--map');
  const mapPath = i !== -1 ? argv[i + 1] : DEFAULT_MAP_PATH;

  const { ok, errors, warnings } = validateConfig(mapPath, process.cwd());
  for (const w of warnings) console.log(`⚠️  ${w}`);
  for (const e of errors) console.error(`❌ ${e}`);

  if (!ok) {
    console.error(`\nvalidate-config: ${errors.length} error(s) in ${mapPath}.`);
    process.exit(1);
  }
  console.log(`✅ validate-config: ${mapPath} is valid${warnings.length ? ` (${warnings.length} warning(s))` : ''}.`);
}

if (import.meta.url === `file://${process.argv[1]}`) main();
