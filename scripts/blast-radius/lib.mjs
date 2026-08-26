/**
 * Blast Radius — shared primitives.
 *
 * Everything here is pure and dependency-free (node: builtins only). The engine and all
 * three validators import from this one module so that "which suite owns this file" has
 * exactly one answer in the codebase. A validator that disagreed with the selector about
 * ownership would be worse than no validator at all.
 *
 * The glob engine and the spec-header parser are deliberately the same ones proven in
 * sjzavala/playwright-test-selector (scripts/select-tests.mjs). They are duplicated rather
 * than depended on because that project ships as a GitHub Action, not as an npm package,
 * and Blast Radius must keep running with zero install.
 */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';

// ---------------------------------------------------------------------------
// paths and globs
// ---------------------------------------------------------------------------

/** Normalise to repo-root-relative, forward-slashed, no leading `./`. */
export function normalisePath(p) {
  return String(p).trim().split(sep).join('/').replace(/^\.\//, '').replace(/^\/+/, '');
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Convert a glob to a RegExp. Supports `**`, `*`, `?` and `{a,b}` alternation.
 * `**` crosses directory boundaries; `*` and `?` never do.
 */
export function globToRegExp(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        // `**/` may match zero directories, so the trailing slash is part of the group.
        if (glob[i + 2] === '/') {
          re += '(?:.*/)?';
          i += 2;
        } else {
          re += '.*';
          i += 1;
        }
      } else {
        re += '[^/]*';
      }
    } else if (c === '?') {
      re += '[^/]';
    } else if (c === '{') {
      const close = glob.indexOf('}', i);
      if (close === -1) {
        re += '\\{';
      } else {
        re += `(?:${glob
          .slice(i + 1, close)
          .split(',')
          .map(escapeRegExp)
          .join('|')})`;
        i = close;
      }
    } else {
      re += escapeRegExp(c);
    }
  }
  return new RegExp(`^${re}$`);
}

export function matchesAny(path, globs) {
  if (!globs || globs.length === 0) return false;
  const p = normalisePath(path);
  return globs.some((g) => globToRegExp(g).test(p));
}

/**
 * Two paths refer to the same file if one is a suffix of the other on a segment boundary.
 * Spec headers cite paths relative to wherever the author was standing (`server/routes.js`,
 * `../server/routes.js`), so exact equality is too strict.
 */
export function pathsMatch(a, b) {
  const x = normalisePath(a).replace(/^(\.\.\/)+/, '');
  const y = normalisePath(b).replace(/^(\.\.\/)+/, '');
  return x === y || x.endsWith(`/${y}`) || y.endsWith(`/${x}`);
}

/** True when `file` sits inside `dir`, on a segment boundary. Never a substring match. */
export function isUnder(file, dir) {
  const f = normalisePath(file);
  const d = normalisePath(dir).replace(/\/+$/, '');
  return d === '' || f === d || f.startsWith(`${d}/`);
}

// ---------------------------------------------------------------------------
// configuration
// ---------------------------------------------------------------------------

export const DEFAULT_MAP_PATH = '.blast-radius/impact-map.json';

export class ConfigError extends Error {}

/**
 * Read and shape-check the impact map.
 *
 * Structural problems throw. Callers in the selection path catch and escalate to the full
 * suite; validate-config lets the throw surface so a typo fails loudly in CI. Both
 * behaviours come from the same check, so they can never drift apart.
 */
export function loadImpactMap(mapPath = DEFAULT_MAP_PATH, root = process.cwd()) {
  const abs = resolve(root, mapPath);
  if (!existsSync(abs)) throw new ConfigError(`impact map not found: ${mapPath}`);

  const raw = readFileSync(abs, 'utf8');
  let map;
  try {
    map = JSON.parse(raw);
  } catch (err) {
    throw new ConfigError(`impact map is not valid JSON (${mapPath}): ${err.message}`);
  }

  if (!map || typeof map !== 'object') throw new ConfigError('impact map must be an object');
  if (!map.suites || typeof map.suites !== 'object' || Array.isArray(map.suites)) {
    throw new ConfigError('impact map is missing a `suites` object');
  }
  if (Object.keys(map.suites).length === 0) throw new ConfigError('`suites` is empty');
  if (typeof map.testFileGlob !== 'string' || !map.testFileGlob) {
    throw new ConfigError('impact map is missing `testFileGlob`');
  }

  for (const [key, suite] of Object.entries(map.suites)) {
    if (!suite || typeof suite !== 'object') {
      throw new ConfigError(`suite '${key}' must be an object`);
    }
    if (typeof suite.test_directory !== 'string' || !suite.test_directory) {
      throw new ConfigError(`suite '${key}' is missing \`test_directory\``);
    }
    const splits = suite.splits;
    if (splits != null) {
      if (typeof splits !== 'object') throw new ConfigError(`suite '${key}': \`splits\` must be an object or null`);
      if (!Number.isInteger(splits.bucket_count) || splits.bucket_count < 1) {
        throw new ConfigError(`suite '${key}': \`bucket_count\` must be an integer >= 1`);
      }
      if (typeof splits.bucket_prefix !== 'string' || !splits.bucket_prefix) {
        throw new ConfigError(`suite '${key}': \`bucket_prefix\` must be a non-empty string`);
      }
      const strategy = splits.distribution_strategy ?? 'hash';
      if (!STRATEGIES.includes(strategy)) {
        throw new ConfigError(
          `suite '${key}': unknown distribution_strategy '${strategy}' (known: ${STRATEGIES.join(', ')})`,
        );
      }
    }
  }

  // JSON.parse silently keeps the last of two identical keys, so a duplicated suite name
  // would vanish without a word — and a vanished suite is a suite that never runs.
  const duplicates = findDuplicateSuiteKeys(raw);
  if (duplicates.length) {
    throw new ConfigError(`duplicate suite key(s) in ${mapPath}: ${duplicates.join(', ')}`);
  }

  return {
    ...map,
    sharedHelperPaths: map.sharedHelperPaths ?? {},
    globalTriggers: map.globalTriggers ?? [],
    infrastructurePaths: map.infrastructurePaths ?? [],
    ignorePaths: map.ignorePaths ?? [],
    alwaysRunTags: map.alwaysRunTags ?? [],
    coverageBridge: map.coverageBridge ?? { enabled: false },
    distribution: map.distribution ?? {},
    metadata: map.metadata ?? {},
    __path: mapPath,
  };
}

/** Scan the raw text of the `suites` object for a key that appears twice. */
export function findDuplicateSuiteKeys(rawJson) {
  const start = rawJson.indexOf('"suites"');
  if (start === -1) return [];
  const open = rawJson.indexOf('{', start);
  if (open === -1) return [];

  let depth = 0;
  const seen = new Set();
  const dupes = new Set();
  for (let i = open; i < rawJson.length; i++) {
    const c = rawJson[i];
    if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) break;
    } else if (c === '"' && depth === 1) {
      const end = rawJson.indexOf('"', i + 1);
      if (end === -1) break;
      const key = rawJson.slice(i + 1, end);
      // Only a string immediately followed by `:` at depth 1 is a suite key.
      if (/^\s*:/.test(rawJson.slice(end + 1))) {
        if (seen.has(key)) dupes.add(key);
        seen.add(key);
      }
      i = end;
    }
  }
  return [...dupes].sort();
}

// ---------------------------------------------------------------------------
// suite ownership
// ---------------------------------------------------------------------------

/** Suite keys ordered most-specific first, so the first match is the longest prefix. */
export function suiteKeysByDepth(map) {
  return Object.keys(map.suites).sort((a, b) => {
    const da = normalisePath(map.suites[a].test_directory).length;
    const db = normalisePath(map.suites[b].test_directory).length;
    return db - da || a.localeCompare(b);
  });
}

/**
 * Which suite owns this file — longest matching `test_directory` prefix, skipping any
 * suite whose `exclude_pattern` rejects it.
 *
 * Returns null when nothing claims it. Null is never "ignore it": every caller treats an
 * unclaimed test file as ambiguous and escalates.
 */
export function suiteOwning(file, map) {
  const f = normalisePath(file);
  for (const key of suiteKeysByDepth(map)) {
    const suite = map.suites[key];
    if (!isUnder(f, suite.test_directory)) continue;
    if (suite.exclude_pattern && matchesAny(f, [suite.exclude_pattern])) continue;
    return key;
  }
  return null;
}

/** Does this path look like a test file, by the map's own matcher? */
export function isTestFile(file, map) {
  return matchesAny(file, [map.testFileGlob]);
}

// ---------------------------------------------------------------------------
// discovery
// ---------------------------------------------------------------------------

/**
 * Walk a directory, following symlinked directories but never twice.
 *
 * Symlinks are followed rather than skipped: skipping one would hide the tests behind it,
 * and hidden tests are the failure mode this whole system exists to prevent. A link that
 * escapes the repo root is recorded as an anomaly instead, which the engine turns into a
 * full-suite escalation.
 */
function walk(dir, root, out, anomalies, visited = new Set()) {
  let real;
  try {
    real = realpathSync(dir);
  } catch {
    anomalies.push(`could not resolve ${normalisePath(relative(root, dir))}`);
    return;
  }
  if (visited.has(real)) return;
  visited.add(real);

  if (relative(root, real).startsWith('..')) {
    anomalies.push(`${normalisePath(relative(root, dir))} resolves outside the repository`);
    return;
  }

  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    anomalies.push(`could not read ${normalisePath(relative(root, dir))}: ${err.message}`);
    return;
  }

  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const full = join(dir, entry.name);
    let isDir = entry.isDirectory();
    if (entry.isSymbolicLink()) {
      try {
        isDir = statSync(full).isDirectory();
      } catch {
        anomalies.push(`broken symlink: ${normalisePath(relative(root, full))}`);
        continue;
      }
    }
    if (isDir) walk(full, root, out, anomalies, visited);
    else out.push(normalisePath(relative(root, full)));
  }
}

/**
 * Every file under `dir`, repo-relative and sorted.
 *
 * The root is resolved through realpath before anything is compared against it. On macOS
 * `/var` is a symlink to `/private/var`, so a repository under a temp directory would
 * otherwise appear to "resolve outside itself" and every run would escalate.
 */
export function listFiles(dir, root = process.cwd()) {
  let realRoot;
  try {
    realRoot = realpathSync(root);
  } catch {
    realRoot = resolve(root);
  }
  const abs = resolve(realRoot, dir);
  const out = [];
  const anomalies = [];
  if (existsSync(abs)) walk(abs, realRoot, out, anomalies);
  return { files: out.sort(), anomalies };
}

/**
 * Every test file this suite owns.
 *
 * Ownership is re-checked per file rather than assumed from the walk, which is what keeps
 * `e2e` (tests/) from swallowing the specs that belong to `isolation` (tests/isolation/).
 * Enumeration and selection therefore agree by construction.
 */
export function discoverSuiteTests(suiteKey, map, root = process.cwd()) {
  const suite = map.suites[suiteKey];
  const { files, anomalies } = listFiles(suite.test_directory, root);
  const tests = files.filter((f) => isTestFile(f, map) && suiteOwning(f, map) === suiteKey);
  return { tests, anomalies };
}

/** Discovery for every suite at once. */
export function discoverAllTests(map, root = process.cwd()) {
  const bySuite = {};
  const anomalies = [];
  for (const key of Object.keys(map.suites).sort()) {
    const found = discoverSuiteTests(key, map, root);
    bySuite[key] = found.tests;
    anomalies.push(...found.anomalies);
  }
  return { bySuite, anomalies: [...new Set(anomalies)] };
}

// ---------------------------------------------------------------------------
// sharding
// ---------------------------------------------------------------------------

export const STRATEGIES = ['hash', 'round_robin', 'alphabetical'];

/**
 * The hash bucket for one file.
 *
 * Keyed on the basename, per the Blast Radius spec. That choice has a consequence worth stating:
 * moving a spec between directories keeps its bucket (stable, good), while two specs with
 * the same basename in different directories always share a bucket (a mild balance cost,
 * accepted). md5 is used as a stable digest, not as a security primitive.
 */
export function hashBucket(file, bucketCount) {
  if (bucketCount <= 1) return 0;
  const digest = createHash('md5').update(basename(normalisePath(file))).digest('hex');
  return parseInt(digest.slice(0, 8), 16) % bucketCount;
}

/** Assign every file to a bucket index. Deterministic for all three strategies. */
export function assignBuckets(files, splits) {
  const count = splits.bucket_count;
  const strategy = splits.distribution_strategy ?? 'hash';
  const sorted = [...files].sort();
  const assignment = new Map();

  if (strategy === 'hash') {
    for (const f of sorted) assignment.set(f, hashBucket(f, count));
  } else if (strategy === 'round_robin') {
    sorted.forEach((f, i) => assignment.set(f, i % count));
  } else if (strategy === 'alphabetical') {
    // Contiguous, near-equal chunks: the first `remainder` buckets take one extra.
    const per = Math.floor(sorted.length / count);
    const remainder = sorted.length % count;
    let i = 0;
    for (let b = 0; b < count; b++) {
      const take = per + (b < remainder ? 1 : 0);
      for (let n = 0; n < take; n++) assignment.set(sorted[i++], b);
    }
  } else {
    throw new ConfigError(`unknown distribution_strategy '${strategy}'`);
  }
  return assignment;
}

/**
 * Split one suite's selected tests into named shards.
 *
 * Special subdirectories are removed first and given their own entry, so a quarantined
 * spec never lands in a normal bucket and never changes how the normal buckets are packed.
 */
export function shardSuite(suiteKey, suite, tests, { quarantineNonBlocking = true } = {}) {
  const splits = suite.splits;
  const runner = { project: null, workers: null, grep_invert: null, ...(suite.runner_fields ?? {}) };
  const shards = [];

  if (!splits) {
    if (tests.length) {
      shards.push({
        suite: suiteKey,
        shard: suiteKey,
        quarantine: false,
        tests: [...tests].sort(),
        runner_fields: { ...runner, continue_on_error: false },
      });
    }
    return shards;
  }

  const special = splits.special_subdirs ?? {};
  const specialEntries = Object.entries(special).sort(([a], [b]) => a.localeCompare(b));
  const claimed = new Set();

  for (const [subdir, shardName] of specialEntries) {
    const dir = normalisePath(join(suite.test_directory, subdir));
    const inDir = tests.filter((t) => isUnder(t, dir)).sort();
    inDir.forEach((t) => claimed.add(t));
    if (!inDir.length) continue;
    shards.push({
      suite: suiteKey,
      shard: shardName,
      quarantine: true,
      tests: inDir,
      // Quarantine mirrors flake-radar.yml: observed, reported, but never merge-blocking.
      runner_fields: { ...runner, continue_on_error: quarantineNonBlocking },
    });
  }

  const normal = tests.filter((t) => !claimed.has(t));
  const assignment = assignBuckets(normal, splits);
  const buckets = Array.from({ length: splits.bucket_count }, () => []);
  for (const [file, index] of assignment) buckets[index].push(file);

  buckets.forEach((files, index) => {
    if (!files.length) return; // one matrix entry per NON-EMPTY shard
    shards.push({
      suite: suiteKey,
      shard: `${splits.bucket_prefix}${index + 1}`,
      quarantine: false,
      tests: files.sort(),
      runner_fields: { ...runner, continue_on_error: false },
    });
  });

  return shards;
}

// ---------------------------------------------------------------------------
// spec headers (the @covers / @guards coverage bridge)
// ---------------------------------------------------------------------------

/**
 * Pull the traceability fields out of a spec's first JSDoc block.
 *
 * This is the header format written by qa-tms:codegen and parsed by
 * sjzavala/playwright-test-selector. Changing that format breaks both.
 */
export function parseSpecHeader(source) {
  const block = source.match(/\/\*\*([\s\S]*?)\*\//);
  const fields = {};
  if (block) {
    const lines = block[1].split('\n').map((l) => l.replace(/^\s*\*\s?/, ''));
    let current = null;
    for (const line of lines) {
      const m = line.match(/^\s*@([\w-]+)\s*(.*)$/);
      if (m) {
        current = m[1];
        fields[current] = fields[current] ? `${fields[current]} ${m[2]}` : m[2];
      } else if (current && line.trim()) {
        fields[current] += ` ${line.trim()}`;
      }
    }
  }

  const covers = (fields.covers || '')
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  // Paths cited anywhere in @guards, with any :line or :line-range suffix dropped.
  const guardedPaths = [];
  const pathRe = /((?:\.\.\/)*[\w.-]+(?:\/[\w.-]+)+\.\w+)(?::\d+(?:-\d+)?)?/g;
  let match;
  while ((match = pathRe.exec(fields.guards || '')) !== null) guardedPaths.push(match[1]);

  const tags = [...source.matchAll(/tag:\s*\[([^\]]*)\]/g)].flatMap((m) =>
    [...m[1].matchAll(/['"`]([^'"`]+)['"`]/g)].map((t) => t[1]),
  );

  return { covers, guardedPaths, tags };
}

/** Parse the header of every discovered test file. */
export function loadSpecCoverage(bySuite, root = process.cwd()) {
  const specs = [];
  for (const [suite, files] of Object.entries(bySuite)) {
    for (const file of files) {
      let source = '';
      try {
        source = readFileSync(resolve(root, file), 'utf8');
      } catch {
        // Unreadable spec: contribute nothing, claim nothing. The engine escalates on the
        // resulting unclaimed source file rather than pretending coverage exists.
      }
      specs.push({ file, suite, ...parseSpecHeader(source) });
    }
  }
  return specs;
}

/** Specs that declare coverage of `file`, via @covers globs or a path cited in @guards. */
export function specsCovering(file, specs) {
  const f = normalisePath(file);
  return specs
    .filter(
      (s) =>
        (s.covers.length && matchesAny(f, s.covers)) ||
        s.guardedPaths.some((p) => pathsMatch(f, p)),
    )
    .map((s) => s.file);
}

// ---------------------------------------------------------------------------
// import scanning (validate-shared-deps)
// ---------------------------------------------------------------------------

const STATIC_IMPORT = /(?:^|\n)\s*import\s+(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g;
/** `export { x } from './y.js'` — a barrel file re-export is a dependency edge too. */
const EXPORT_FROM = /(?:^|\n)\s*export\s+(?:\*|\{[\s\S]*?\})\s*(?:as\s+\w+\s*)?from\s+['"]([^'"]+)['"]/g;
const DYNAMIC_IMPORT = /\bimport\s*\(\s*(['"`])([^'"`]*)\1\s*\)/g;
const REQUIRE = /\brequire\s*\(\s*(['"])([^'"]*)\1\s*\)/g;
/** import(`...${x}`) / require(someVar) — a specifier that cannot be read statically. */
const COMPUTED_IMPORT = /\b(?:import|require)\s*\(\s*(?!['"])[^)]*\)|\bimport\s*\(\s*`[^`]*\$\{/g;

/**
 * Local modules a file imports, as repo-relative paths, plus any specifier that could not
 * be resolved statically.
 *
 * Bare specifiers (`@playwright/test`) are dependencies, not helpers, and are dropped.
 */
export function scanImports(file, root = process.cwd()) {
  let source;
  try {
    source = readFileSync(resolve(root, file), 'utf8');
  } catch {
    return { local: [], computed: [`could not read ${file}`] };
  }

  const specifiers = [];
  for (const re of [STATIC_IMPORT, EXPORT_FROM, DYNAMIC_IMPORT, REQUIRE]) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(source)) !== null) specifiers.push(m[m.length - 1]);
  }

  const computed = [];
  COMPUTED_IMPORT.lastIndex = 0;
  let c;
  while ((c = COMPUTED_IMPORT.exec(source)) !== null) computed.push(c[0].trim());

  const fromDir = dirname(normalisePath(file));
  const local = [];
  for (const spec of specifiers) {
    if (!spec.startsWith('.')) continue;
    // A template specifier is reported once, by the computed-import check, not twice.
    if (spec.includes('${')) continue;
    const resolved = normalisePath(relative(root, resolve(root, fromDir, spec)));
    local.push(resolved);
  }

  return { local: [...new Set(local)].sort(), computed };
}
