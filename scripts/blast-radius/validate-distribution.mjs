#!/usr/bin/env node
/**
 * validate-distribution — check that sharding actually shards.
 *
 * A hash can pack four buckets as 1/1/1/37. Nothing fails, nothing warns, and the suite
 * takes as long as it did before Blast Radius existed — the parallelism is on paper only. This
 * validator makes that visible, and makes it a build failure once the suite is big enough
 * for the imbalance to be real rather than an artefact of small numbers.
 *
 *   node scripts/blast-radius/validate-distribution.mjs [--map .blast-radius/impact-map.json]
 */

import {
  DEFAULT_MAP_PATH,
  assignBuckets,
  discoverSuiteTests,
  isUnder,
  loadImpactMap,
  normalisePath,
} from './lib.mjs';
import { join } from 'node:path';

const DEFAULT_MAX_SHARE = 0.7;
const DEFAULT_MIN_TESTS = 8;

export function validateDistribution(mapPath = DEFAULT_MAP_PATH, root = process.cwd()) {
  const map = loadImpactMap(mapPath, root);
  const maxShare = map.distribution?.max_shard_share ?? DEFAULT_MAX_SHARE;
  const minTests = map.distribution?.min_tests_for_balance_check ?? DEFAULT_MIN_TESTS;

  const errors = [];
  const warnings = [];
  const report = [];

  for (const key of Object.keys(map.suites).sort()) {
    const suite = map.suites[key];
    if (!suite.splits) {
      report.push({ suite: key, split: false, note: 'runs as a single shard by configuration' });
      continue;
    }

    const { tests } = discoverSuiteTests(key, map, root);
    const special = suite.splits.special_subdirs ?? {};
    const quarantined = {};
    let normal = tests;
    for (const [subdir, shardName] of Object.entries(special)) {
      const dir = normalisePath(join(suite.test_directory, subdir));
      const inDir = normal.filter((t) => isUnder(t, dir));
      if (inDir.length) quarantined[shardName] = inDir.length;
      normal = normal.filter((t) => !isUnder(t, dir));
    }

    const count = suite.splits.bucket_count;
    const buckets = Array.from({ length: count }, () => 0);
    for (const [, index] of assignBuckets(normal, suite.splits)) buckets[index]++;

    const n = normal.length;
    const largest = Math.max(0, ...buckets);
    const share = n ? largest / n : 0;
    const empty = buckets.filter((b) => b === 0).length;

    const entry = {
      suite: key,
      split: true,
      strategy: suite.splits.distribution_strategy ?? 'hash',
      total: n,
      buckets,
      quarantined,
      largest_share: share,
      empty_buckets: empty,
    };

    if (n < minTests) {
      // Below this size the spread says more about arithmetic than about the hash: three
      // specs across two buckets cannot be balanced, and failing on it would train people
      // to ignore this validator.
      entry.note = `only ${n} spec(s) — too small to judge balance (threshold ${minTests})`;
      if (empty) warnings.push(`suite '${key}': ${empty} of ${count} bucket(s) are empty, but the suite has only ${n} spec(s).`);
    } else if (share > maxShare) {
      errors.push(
        `suite '${key}': one shard holds ${largest}/${n} spec(s) (${Math.round(share * 100)}%), ` +
          `over the ${Math.round(maxShare * 100)}% limit. Buckets: [${buckets.join(', ')}]. ` +
          'Lower bucket_count, or switch distribution_strategy to "round_robin" for an even split by count.',
      );
    } else if (empty) {
      warnings.push(
        `suite '${key}': ${empty} of ${count} bucket(s) are empty with ${n} spec(s). ` +
          'The empty ones produce no matrix entry, so this costs correctness nothing — but bucket_count may be too high.',
      );
    }

    report.push(entry);
  }

  return { ok: errors.length === 0, errors, warnings, report };
}

function render(report) {
  const lines = [];
  for (const r of report) {
    if (!r.split) {
      lines.push(`  ${r.suite}: ${r.note}`);
      continue;
    }
    const bars = r.buckets
      .map((c, i) => `    ${String(i + 1).padStart(2)} │ ${'█'.repeat(c)}${c === 0 ? '·' : ''} ${c}`)
      .join('\n');
    lines.push(
      `  ${r.suite}: ${r.total} spec(s), ${r.buckets.length} bucket(s), strategy=${r.strategy}` +
        (r.note ? ` — ${r.note}` : ` — largest shard ${Math.round(r.largest_share * 100)}%`),
    );
    lines.push(bars);
    for (const [shard, n] of Object.entries(r.quarantined)) {
      lines.push(`    ${shard}: ${n} spec(s) (routed out of the buckets)`);
    }
  }
  return lines.join('\n');
}

function main() {
  const argv = process.argv.slice(2);
  const i = argv.indexOf('--map');
  const mapPath = i !== -1 ? argv[i + 1] : DEFAULT_MAP_PATH;

  let result;
  try {
    result = validateDistribution(mapPath, process.cwd());
  } catch (err) {
    console.error(`❌ validate-distribution: ${err.message}`);
    process.exit(1);
    return;
  }

  console.log('Shard distribution:');
  console.log(render(result.report));
  console.log('');
  for (const w of result.warnings) console.log(`⚠️  ${w}`);
  for (const e of result.errors) console.error(`❌ ${e}`);

  if (!result.ok) process.exit(1);
  console.log(`✅ validate-distribution: shards are within limits${result.warnings.length ? ` (${result.warnings.length} warning(s))` : ''}.`);
}

if (import.meta.url === `file://${process.argv[1]}`) main();
