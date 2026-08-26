#!/usr/bin/env node
/**
 * validate-shared-deps — close the hole that makes Blast Radius dangerous.
 *
 * The hole:
 *
 *     a shared helper changes
 *          ↓
 *     Blast Radius has no sharedHelperPaths entry for it
 *          ↓
 *     the file classifies as "source", no spec declares @covers of it
 *          ↓  (or, worse, someone lists it in ignorePaths)
 *     zero affected tests run, CI is green, the regression ships
 *
 * So: read what the tests actually import, transitively, and require every local module
 * reachable from a suite's specs to be declared in that suite's `sharedHelperPaths`.
 *
 * The bias is deliberate and one-directional. A false positive costs one line of config
 * and, until someone adds it, a broader test run. A false negative costs a production
 * regression that CI reported as green. Those are not comparable, so this validator errs
 * loudly: an import it cannot resolve statically is a failure, not a shrug.
 *
 *   node scripts/blast-radius/validate-shared-deps.mjs [--map .blast-radius/impact-map.json]
 */

import { existsSync, statSync } from 'node:fs';
import { resolve } from 'node:path';

import {
  DEFAULT_MAP_PATH,
  discoverAllTests,
  isTestFile,
  loadImpactMap,
  normalisePath,
  scanImports,
} from './lib.mjs';
import { helperCovers } from './generate-matrix.mjs';

const EXTENSIONS = ['', '.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx'];

/** Resolve an extensionless or directory specifier the way Node would. Null if it cannot. */
export function resolveLocal(candidate, root) {
  for (const ext of EXTENSIONS) {
    const p = `${candidate}${ext}`;
    const abs = resolve(root, p);
    if (existsSync(abs) && statSync(abs).isFile()) return normalisePath(p);
  }
  for (const index of ['index.js', 'index.mjs', 'index.jsx', 'index.ts']) {
    const p = `${candidate}/${index}`;
    if (existsSync(resolve(root, p))) return normalisePath(p);
  }
  return null;
}

export function validateSharedDeps(mapPath = DEFAULT_MAP_PATH, root = process.cwd()) {
  const map = loadImpactMap(mapPath, root);
  const { bySuite, anomalies } = discoverAllTests(map, root);

  const errors = [];
  const warnings = [];
  const missing = new Map(); // suite -> Set(helper path)
  const graph = []; // { suite, spec, helper, via }

  anomalies.forEach((a) => errors.push(`discovery anomaly: ${a}`));

  const declaredFor = (suite) => map.sharedHelperPaths[suite] ?? [];
  const isDeclared = (suite, file) => declaredFor(suite).some((entry) => helperCovers(entry, file));

  for (const [suite, specs] of Object.entries(bySuite)) {
    for (const spec of specs) {
      // Transitive: a helper that imports another helper makes the second one a
      // dependency of the spec just as surely as the first.
      const seen = new Set([spec]);
      const queue = [{ file: spec, via: spec }];

      while (queue.length) {
        const { file, via } = queue.shift();
        const { local, computed } = scanImports(file, root);

        for (const c of computed) {
          errors.push(
            `${file}: import specifier cannot be read statically — \`${c.replace(/\s+/g, ' ').slice(0, 60)}\`. ` +
              'Blast Radius cannot follow a computed import, so it cannot promise the right tests run. ' +
              'Use a literal specifier, or declare the target in sharedHelperPaths explicitly.',
          );
        }

        for (const raw of local) {
          const resolved = resolveLocal(raw, root);
          if (!resolved) {
            errors.push(
              `${file}: imports '${raw}', which does not resolve to a file in this repository. ` +
                'An unresolvable import is an unmappable dependency.',
            );
            continue;
          }
          if (seen.has(resolved)) continue;
          seen.add(resolved);

          // A spec importing another spec is unusual but not a helper relationship; the
          // imported spec is already owned by a suite and selected on its own merits.
          if (isTestFile(resolved, map)) continue;

          graph.push({ suite, spec, helper: resolved, via });
          if (!isDeclared(suite, resolved)) {
            if (!missing.has(suite)) missing.set(suite, new Set());
            missing.get(suite).add(resolved);
          }
          queue.push({ file: resolved, via });
        }
      }
    }
  }

  for (const [suite, helpers] of [...missing.entries()].sort()) {
    const list = [...helpers].sort();
    const importers = list.map((h) => {
      const users = [...new Set(graph.filter((g) => g.suite === suite && g.helper === h).map((g) => g.spec))];
      return `      ${h}  ← ${users.join(', ')}`;
    });
    errors.push(
      `suite '${suite}' depends on ${list.length} undeclared helper(s):\n${importers.join('\n')}\n` +
        `    A change to any of them would select NO tests. Add to .blast-radius/impact-map.json:\n` +
        `      "sharedHelperPaths": {\n` +
        `        "${suite}": [${[...new Set([...declaredFor(suite), ...list])].sort().map((p) => `"${p}"`).join(', ')}]\n` +
        `      }`,
    );
  }

  // Declared but unused is safe (it only ever widens a run), so it warns rather than fails.
  for (const [suite, paths] of Object.entries(map.sharedHelperPaths)) {
    if (!map.suites[suite]) continue;
    for (const entry of paths) {
      const used = graph.some((g) => g.suite === suite && helperCovers(entry, g.helper));
      if (!used) {
        warnings.push(
          `sharedHelperPaths['${suite}'] declares '${entry}', which no spec in that suite imports. ` +
            'Harmless — it only widens runs — but it may be a leftover.',
        );
      }
    }
  }

  return { ok: errors.length === 0, errors, warnings, graph };
}

function main() {
  const argv = process.argv.slice(2);
  const i = argv.indexOf('--map');
  const mapPath = i !== -1 ? argv[i + 1] : DEFAULT_MAP_PATH;

  let result;
  try {
    result = validateSharedDeps(mapPath, process.cwd());
  } catch (err) {
    console.error(`❌ validate-shared-deps: ${err.message}`);
    process.exit(1);
    return;
  }

  if (result.graph.length) {
    console.log('Helper dependencies found:');
    const bySuite = {};
    for (const g of result.graph) (bySuite[g.suite] ??= new Set()).add(`${g.helper}  ← ${g.spec}`);
    for (const [suite, edges] of Object.entries(bySuite).sort()) {
      console.log(`  ${suite}:`);
      for (const e of [...edges].sort()) console.log(`    ${e}`);
    }
    console.log('');
  } else {
    console.log('No local helper imports found in any suite.\n');
  }

  for (const w of result.warnings) console.log(`⚠️  ${w}`);
  for (const e of result.errors) console.error(`❌ ${e}`);

  if (!result.ok) {
    console.error(`\nvalidate-shared-deps: ${result.errors.length} error(s).`);
    process.exit(1);
  }
  console.log(`✅ validate-shared-deps: every helper a spec imports is mapped to its suite${result.warnings.length ? ` (${result.warnings.length} warning(s))` : ''}.`);
}

if (import.meta.url === `file://${process.argv[1]}`) main();
