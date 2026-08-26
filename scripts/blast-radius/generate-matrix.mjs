#!/usr/bin/env node
/**
 * generate-matrix — Blast Radius for the borrower-search E2E suite.
 *
 * Reads the files a pull request changed, decides which suites and specs that change can
 * affect, and emits a GitHub Actions matrix of balanced, deterministic shards.
 *
 * The one rule that outranks every other rule in this file:
 *
 *     narrowing never happens on a guess.
 *
 * Anything the engine cannot explain — an unmapped test, a source file no spec claims, a
 * broken config, a diff it could not compute — escalates to the full suite. The worst
 * acceptable outcome is that CI runs everything. The unacceptable outcome is a regression
 * that ships because Blast Radius quietly skipped the one spec that would have caught it.
 *
 * Usage:
 *   node scripts/blast-radius/generate-matrix.mjs --git-base origin/main
 *   node scripts/blast-radius/generate-matrix.mjs --changed "server/routes.js,tests/smoke.spec.js"
 *   node scripts/blast-radius/generate-matrix.mjs --changed-file /tmp/changed.txt --github-output
 *
 * Zero dependencies. No network calls. Deterministic: same config + same changed files +
 * same tree always produces the same matrix.
 */

import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';

import {
  DEFAULT_MAP_PATH,
  discoverAllTests,
  isTestFile,
  isUnder,
  loadImpactMap,
  loadSpecCoverage,
  matchesAny,
  normalisePath,
  pathsMatch,
  shardSuite,
  specsCovering,
  suiteOwning,
} from './lib.mjs';

// ---------------------------------------------------------------------------
// reasons
// ---------------------------------------------------------------------------

/**
 * Machine-readable answers to "why this scope?".
 *
 * The first six are the selection outcomes. The rest are *escalations*: each one names a
 * specific thing the engine did not understand, so a full-suite run is never reported as
 * an anonymous "just in case". A PR that escalates should tell you what to fix.
 */
export const REASON = {
  SPECIFIC_TESTS: 'specific_tests',
  SHARED_HELPER: 'shared_helper',
  SPECIFIC_AND_HELPER: 'specific_and_helper',
  GLOBAL_TRIGGER: 'global_trigger',
  INFRASTRUCTURE_CHANGE: 'infrastructure_change',
  NO_TESTS_NEEDED: 'no_tests_needed',

  CHANGE_DETECTION_FAILED: 'change_detection_failed',
  CONFIG_ERROR: 'config_error',
  DISCOVERY_ANOMALY: 'discovery_anomaly',
  UNMAPPED_TEST: 'unmapped_test',
  UNMAPPED_SOURCE: 'unmapped_source',
  UNMAPPED_HELPER: 'unmapped_helper',
  SELECTION_ERROR: 'selection_error',
};

/** When several escalations fire at once, report the most actionable one. */
const ESCALATION_PRECEDENCE = [
  REASON.CHANGE_DETECTION_FAILED,
  REASON.CONFIG_ERROR,
  REASON.SELECTION_ERROR,
  REASON.DISCOVERY_ANOMALY,
  REASON.UNMAPPED_TEST,
  REASON.UNMAPPED_HELPER,
  REASON.UNMAPPED_SOURCE,
];

// ---------------------------------------------------------------------------
// changed-file entries
// ---------------------------------------------------------------------------

/**
 * Accepts plain paths or `{ path, status }` records and normalises to the latter.
 *
 * Status is one of A(dded) M(odified) D(eleted). Renames are expanded upstream into a
 * delete of the old path plus an add of the new one, because impact must be judged from
 * both ends: the old path is what other files may still reference, the new path is what
 * has to run.
 */
export function normaliseEntries(changedFiles) {
  const out = [];
  for (const item of changedFiles ?? []) {
    if (!item) continue;
    if (typeof item === 'string') {
      const p = normalisePath(item);
      if (p) out.push({ path: p, status: 'M' });
    } else if (item.path) {
      const p = normalisePath(item.path);
      if (p) out.push({ path: p, status: (item.status ?? 'M').toUpperCase() });
    }
  }
  // Deduplicate, keeping the most impactful status for a path seen twice.
  const byPath = new Map();
  for (const e of out) {
    const prev = byPath.get(e.path);
    if (!prev || (prev.status === 'D' && e.status !== 'D')) byPath.set(e.path, e);
  }
  return [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path));
}

/** Does a declared shared-helper entry (file, directory or glob) cover this path? */
export function helperCovers(entry, file) {
  return pathsMatch(file, entry) || isUnder(file, entry) || matchesAny(file, [entry]);
}

// ---------------------------------------------------------------------------
// selection
// ---------------------------------------------------------------------------

/**
 * Decide the execution scope for one diff.
 *
 * @param {object} opts
 * @param {object} opts.map              Loaded impact map.
 * @param {Array}  opts.changedFiles     Paths or { path, status } records.
 * @param {string} [opts.root]           Repository root.
 * @param {boolean} [opts.detectionFailed] The diff could not be computed.
 */
export function selectScope({ map, changedFiles = [], root = process.cwd(), detectionFailed = false }) {
  const allSuites = Object.keys(map.suites).sort();
  const { bySuite, anomalies } = discoverAllTests(map, root);
  const specs = map.coverageBridge?.enabled ? loadSpecCoverage(bySuite, root) : [];

  const entries = normaliseEntries(changedFiles);
  const classification = { ignored: [], tests: [], helpers: [], infrastructure: [], source: [], global: [] };
  const escalations = [];
  const notes = [];

  const escalate = (reason, file, why) => escalations.push({ reason, file, why });

  // Paths the diff says are gone. The diff outranks the working tree here: a file that
  // was deleted must never reach a runner even if a stale checkout still has it.
  const deleted = new Set(entries.filter((e) => e.status === 'D').map((e) => e.path));

  const assemble = (fullSuites, specific, reason) =>
    buildResult({ map, bySuite, allSuites, fullSuites, specific, deleted, reason, classification, escalations, notes });

  const everything = (reason, why) => {
    if (why) notes.push(why);
    return assemble(new Set(allSuites), new Map(), reason);
  };

  // ---- Step 0: could we even see the diff, and can we see the tests? --------
  if (detectionFailed) {
    return everything(REASON.CHANGE_DETECTION_FAILED, 'The changed-file list could not be determined.');
  }
  if (anomalies.length) {
    anomalies.forEach((a) => escalate(REASON.DISCOVERY_ANOMALY, null, a));
    return everything(REASON.DISCOVERY_ANOMALY, `Test discovery hit ${anomalies.length} anomaly(ies).`);
  }
  if (entries.length === 0) {
    notes.push('The diff is empty.');
    return assemble(new Set(), new Map(), REASON.NO_TESTS_NEEDED);
  }

  // ---- Step 1: global triggers win outright --------------------------------
  const globalHits = entries.filter((e) => matchesAny(e.path, map.globalTriggers));
  if (globalHits.length) {
    classification.global = globalHits.map((e) => e.path);
    return everything(
      REASON.GLOBAL_TRIGGER,
      `Global trigger: ${classification.global.join(', ')}.`,
    );
  }

  // ---- Step 2: classify what is left ---------------------------------------
  // Order is deliberate. `ignorePaths` first, because it is the only category that can
  // ever produce "run nothing" and it must be an explicit allowlist rather than a
  // leftover. Infrastructure outranks shared-helper so that a path listed in both takes
  // the broader interpretation.
  const helperEntries = Object.entries(map.sharedHelperPaths);
  for (const e of entries) {
    if (matchesAny(e.path, map.ignorePaths)) classification.ignored.push(e.path);
    else if (isTestFile(e.path, map)) classification.tests.push(e.path);
    else if (matchesAny(e.path, map.infrastructurePaths)) classification.infrastructure.push(e.path);
    else if (helperEntries.some(([, paths]) => paths.some((p) => helperCovers(p, e.path))))
      classification.helpers.push(e.path);
    else classification.source.push(e.path);
  }

  // ---- Step 3: infrastructure with no specific tests ------------------------
  if (classification.infrastructure.length && classification.tests.length === 0) {
    return everything(
      REASON.INFRASTRUCTURE_CHANGE,
      `Test infrastructure changed with no specific test to anchor on: ${classification.infrastructure.join(', ')}.`,
    );
  }

  const fullSuites = new Set();
  const specific = new Map();
  // Why a suite ended up in scope, tracked separately from the scope itself. A suite can
  // reach full scope two ways — a helper fanned out to it, or one of its tests was
  // deleted — and only the first of those is `shared_helper`.
  let specificOrigin = false;
  let helperOrigin = false;
  const addSpecific = (suite, file) => {
    if (!specific.has(suite)) specific.set(suite, new Set());
    specific.get(suite).add(file);
    specificOrigin = true;
  };

  // ---- Step 4: changed test files -> suites, longest prefix wins ------------
  const statusOf = new Map(entries.map((e) => [e.path, e.status]));
  for (const file of classification.tests) {
    const suite = suiteOwning(file, map);
    if (!suite) {
      escalate(
        REASON.UNMAPPED_TEST,
        file,
        'looks like a test but sits under no configured test_directory (or is excluded by every suite that could claim it)',
      );
      continue;
    }
    const gone = statusOf.get(file) === 'D' || !bySuite[suite].includes(file);
    if (gone) {
      // A path that is no longer on disk cannot be handed to a runner. Escalating its
      // suite to full scope keeps the deletion honest: whatever the rest of the diff did
      // to that suite still gets exercised.
      fullSuites.add(suite);
      specificOrigin = true;
      notes.push(`${file} was deleted or moved, so suite '${suite}' runs in full.`);
    } else {
      addSpecific(suite, file);
    }
  }

  // ---- Step 5: shared-helper fan-out, always at full-suite scope ------------
  for (const file of classification.helpers) {
    const hit = helperEntries.filter(([, paths]) => paths.some((p) => helperCovers(p, file)));
    if (!hit.length) {
      escalate(REASON.UNMAPPED_HELPER, file, 'classified as a shared helper but maps to no suite');
      continue;
    }
    for (const [suite] of hit) {
      if (!map.suites[suite]) {
        escalate(REASON.UNMAPPED_HELPER, file, `sharedHelperPaths names unknown suite '${suite}'`);
        continue;
      }
      fullSuites.add(suite);
      helperOrigin = true;
    }
  }

  // ---- Step 6: source files, via the @covers / @guards coverage bridge ------
  // A source file is not a test, a helper, infrastructure or ignorable. Left to the bare
  // algorithm it would contribute nothing and a change to server/routes.js would run zero
  // tests. Instead it is matched against the coverage each spec declares in its header,
  // and anything unclaimed escalates.
  for (const file of classification.source) {
    const covering = map.coverageBridge?.enabled ? specsCovering(file, specs) : [];
    if (!covering.length) {
      escalate(
        REASON.UNMAPPED_SOURCE,
        file,
        map.coverageBridge?.enabled
          ? 'no spec declares @covers or @guards coverage of this file'
          : 'the coverage bridge is disabled, so no source file can be mapped',
      );
      continue;
    }
    for (const spec of covering) {
      const suite = suiteOwning(spec, map);
      if (suite) addSpecific(suite, spec);
    }
  }

  if (escalations.length) {
    const reason =
      ESCALATION_PRECEDENCE.find((r) => escalations.some((e) => e.reason === r)) ?? REASON.SELECTION_ERROR;
    return everything(reason, `${escalations.length} change(s) could not be mapped safely.`);
  }

  // ---- Step 7: assemble ----------------------------------------------------
  // A suite selected both ways is upgraded to full scope: the helper may reach every spec
  // in it, so the specific list is no longer a safe subset.
  for (const s of [...specific.keys()]) {
    if (!fullSuites.has(s)) continue;
    specific.delete(s);
    notes.push(`Suite '${s}' was selected at both specific and full scope, so it runs in full.`);
  }

  let reason;
  if (helperOrigin && specificOrigin) reason = REASON.SPECIFIC_AND_HELPER;
  else if (helperOrigin) reason = REASON.SHARED_HELPER;
  else if (specificOrigin) reason = REASON.SPECIFIC_TESTS;
  else reason = REASON.NO_TESTS_NEEDED;

  // ---- alwaysRunTags -------------------------------------------------------
  // Applied only when something is already running. A docs-only PR must still be able to
  // reach no_tests_needed, so this can widen a scope but never create one.
  if (reason !== REASON.NO_TESTS_NEEDED && map.alwaysRunTags.length) {
    for (const spec of specs) {
      if (!spec.tags.some((t) => map.alwaysRunTags.includes(t))) continue;
      if (fullSuites.has(spec.suite)) continue;
      if (!specific.get(spec.suite)?.has(spec.file)) {
        addSpecific(spec.suite, spec.file);
        notes.push(`${spec.file} always runs (tagged ${map.alwaysRunTags.join(', ')}).`);
      }
    }
  }

  return assemble(fullSuites, specific, reason);
}

// ---------------------------------------------------------------------------
// matrix assembly
// ---------------------------------------------------------------------------

function buildResult({ map, bySuite, allSuites, fullSuites, specific, deleted = new Set(), reason, classification, escalations, notes }) {
  const shards = [];
  const selectedSuites = [];

  for (const key of allSuites) {
    const tests = (fullSuites.has(key) ? [...bySuite[key]] : [...(specific.get(key) ?? [])]).filter(
      (t) => !deleted.has(t),
    );
    if (!tests.length) continue;
    selectedSuites.push(key);
    shards.push(...shardSuite(key, map.suites[key], tests.sort()));
  }

  shards.sort((a, b) => a.suite.localeCompare(b.suite) || a.shard.localeCompare(b.shard));
  for (const s of shards) {
    s.test_count = s.tests.length;
    // Pre-joined so the workflow never has to do array plumbing in a template expression.
    s.spec_args = s.tests.join(' ');
  }

  const tests = [...new Set(shards.flatMap((s) => s.tests))].sort();

  return {
    reason,
    full_suite: fullSuites.size === allSuites.length && allSuites.length > 0,
    suites: selectedSuites,
    tests,
    matrix: { include: shards },
    has_tests: tests.length > 0,
    test_count: tests.length,
    suite_count: selectedSuites.length,
    shard_count: shards.length,
    total_test_count: Object.values(bySuite).reduce((n, f) => n + f.length, 0),
    scope: Object.fromEntries(
      selectedSuites.map((k) => [k, fullSuites.has(k) ? 'full-suite' : 'specific-tests']),
    ),
    classification,
    escalations,
    notes,
    map_version: map.metadata?.version ?? 'unknown',
  };
}

/**
 * The last line of defence. If anything above throws, CI still gets a well-formed answer,
 * and that answer is "hand this back to the full-suite job".
 */
export function safeSelect(options) {
  try {
    return selectScope(options);
  } catch (err) {
    return {
      reason: options?.map ? REASON.SELECTION_ERROR : REASON.CONFIG_ERROR,
      full_suite: true,
      suites: [],
      tests: [],
      matrix: { include: [] },
      has_tests: false,
      test_count: 0,
      suite_count: 0,
      shard_count: 0,
      total_test_count: 0,
      scope: {},
      classification: { ignored: [], tests: [], helpers: [], infrastructure: [], source: [], global: [] },
      escalations: [{ reason: REASON.SELECTION_ERROR, file: null, why: err.message }],
      notes: [`Blast Radius could not produce a matrix (${err.message}). Falling back to the full suite.`],
      map_version: 'unknown',
      failed: true,
    };
  }
}

// ---------------------------------------------------------------------------
// change detection
// ---------------------------------------------------------------------------

/**
 * Changed files between the merge base and HEAD.
 *
 * Three dots, never two: `git diff A..B` reports everything that landed on the target
 * branch since the PR opened, which is how a one-line PR ends up "changing" a global
 * trigger somebody else pushed. The merge base is the only honest baseline.
 *
 * Renames are decomposed into a delete plus an add so impact is judged from both paths.
 */
export function changedFilesFromGit(baseRef, headRef = 'HEAD', root = process.cwd()) {
  const git = (args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    const base = git(['merge-base', baseRef, headRef]).trim();
    if (!base) throw new Error(`empty merge base for ${baseRef}...${headRef}`);
    const raw = git(['diff', '--name-status', '--find-renames', base, headRef]);
    const entries = [];
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      const parts = line.split('\t');
      const code = parts[0][0];
      if (code === 'R' || code === 'C') {
        if (parts[1]) entries.push({ path: parts[1], status: code === 'R' ? 'D' : 'M' });
        if (parts[2]) entries.push({ path: parts[2], status: 'A' });
      } else {
        if (parts[1]) entries.push({ path: parts[1], status: code });
      }
    }
    return { entries, failed: false, base };
  } catch (err) {
    return { entries: [], failed: true, error: err.message };
  }
}

// ---------------------------------------------------------------------------
// reporting
// ---------------------------------------------------------------------------

const REASON_PROSE = {
  [REASON.SPECIFIC_TESTS]: 'specific tests were affected',
  [REASON.SHARED_HELPER]: 'a shared helper changed, so every suite that imports it runs in full',
  [REASON.SPECIFIC_AND_HELPER]: 'both a specific test and one of its shared helpers changed',
  [REASON.GLOBAL_TRIGGER]: 'a global trigger changed',
  [REASON.INFRASTRUCTURE_CHANGE]: 'test infrastructure changed with no specific test to anchor on',
  [REASON.NO_TESTS_NEEDED]: 'nothing in this diff can affect the E2E suite',
  [REASON.CHANGE_DETECTION_FAILED]: 'the changed-file list could not be determined',
  [REASON.CONFIG_ERROR]: 'the impact map could not be read',
  [REASON.DISCOVERY_ANOMALY]: 'test discovery hit something it could not resolve',
  [REASON.UNMAPPED_TEST]: 'a changed test belongs to no configured suite',
  [REASON.UNMAPPED_SOURCE]: 'a changed source file is not claimed by any spec',
  [REASON.UNMAPPED_HELPER]: 'a shared helper maps to no known suite',
  [REASON.SELECTION_ERROR]: 'the selector failed',
};

export function renderMarkdown(result) {
  const l = ['## 💥 Blast Radius', ''];
  l.push(`**Reason:** \`${result.reason}\` — ${REASON_PROSE[result.reason] ?? 'see below'}.`, '');

  if (!result.has_tests) {
    l.push('**No E2E tests will run for this pull request.**', '');
    if (result.notes.length) l.push(...result.notes.map((n) => `- ${n}`), '');
    return l.join('\n');
  }

  l.push(
    `**${result.test_count} of ${result.total_test_count}** spec(s), ` +
      `across **${result.suite_count}** suite(s), in **${result.shard_count}** shard(s).`,
    '',
    '| Shard | Suite | Scope | Specs |',
    '|---|---|---|---|',
  );
  for (const s of result.matrix.include) {
    const scope = result.scope[s.suite] === 'full-suite' ? 'full suite' : 'specific';
    const label = s.quarantine ? `${s.shard} 🚧` : s.shard;
    l.push(`| \`${label}\` | ${s.suite} | ${scope} | ${s.test_count} |`);
  }
  l.push('');

  for (const s of result.matrix.include) {
    l.push(`<details><summary><code>${s.shard}</code></summary>`, '');
    l.push(...s.tests.map((t) => `- \`${t}\``));
    l.push('', '</details>', '');
  }

  if (result.escalations.length) {
    l.push('### Why this escalated', '');
    for (const e of result.escalations) l.push(`- ${e.file ? `\`${e.file}\` — ` : ''}${e.why}`);
    l.push('');
  }
  if (result.notes.length) l.push('### Notes', '', ...result.notes.map((n) => `- ${n}`), '');

  l.push(`<sub>impact-map v${result.map_version}</sub>`);
  return l.join('\n');
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const args = { map: DEFAULT_MAP_PATH, root: process.cwd() };
  for (let i = 0; i < argv.length; i++) {
    const [flag, inline] = argv[i].split(/=(.*)/s);
    const value = () => (inline !== undefined ? inline : argv[++i]);
    switch (flag) {
      case '--map': args.map = value(); break;
      case '--root': args.root = value(); break;
      case '--changed': args.changed = value(); break;
      case '--changed-file': args.changedFile = value(); break;
      case '--git-base': args.gitBase = value(); break;
      case '--git-head': args.gitHead = value(); break;
      case '--out-json': args.outJson = value(); break;
      case '--out-markdown': args.outMarkdown = value(); break;
      case '--github-output': args.githubOutput = true; break;
      default: break;
    }
  }
  return args;
}

function emitGithubOutput(result) {
  const file = process.env.GITHUB_OUTPUT;
  if (!file) return;
  const kv = {
    // 'blast-radius' = run the generated matrix. 'full' = the engine could not answer;
    // the workflow must fall through to its untouched full-suite job.
    mode: result.failed ? 'full' : 'blast-radius',
    matrix: JSON.stringify(result.matrix),
    reason: result.reason,
    has_tests: String(result.has_tests),
    full_suite: String(result.full_suite),
    test_count: String(result.test_count),
    total_test_count: String(result.total_test_count),
    suite_count: String(result.suite_count),
    shard_count: String(result.shard_count),
    suites: result.suites.join(','),
    map_version: result.map_version,
  };
  const lines = Object.entries(kv).map(([k, v]) => `${k}<<__BLAST_RADIUS__\n${v}\n__BLAST_RADIUS__`);
  appendFileSync(file, `${lines.join('\n')}\n`);
}

function main() {
  const args = parseArgs(process.argv.slice(2));

  let map = null;
  let detectionFailed = false;
  let changedFiles = [];

  try {
    map = loadImpactMap(args.map, args.root);
  } catch (err) {
    const result = safeSelect({ map: null, changedFiles: [], root: args.root });
    result.notes = [`${err.message}`, ...result.notes];
    finish(result, args);
    return;
  }

  if (args.changed !== undefined) {
    changedFiles = args.changed.split(/[,\n]/).map((s) => s.trim()).filter(Boolean);
  } else if (args.changedFile) {
    try {
      changedFiles = readFileSync(args.changedFile, 'utf8').split('\n').map((s) => s.trim()).filter(Boolean);
    } catch (err) {
      detectionFailed = true;
      changedFiles = [];
      console.error(`::warning::could not read ${args.changedFile}: ${err.message}`);
    }
  } else if (args.gitBase) {
    const diff = changedFilesFromGit(args.gitBase, args.gitHead ?? 'HEAD', args.root);
    detectionFailed = diff.failed;
    changedFiles = diff.entries;
    if (diff.failed) console.error(`::warning::git diff failed: ${diff.error}`);
  } else {
    detectionFailed = true;
    console.error('::warning::no --changed, --changed-file or --git-base given.');
  }

  finish(safeSelect({ map, changedFiles, root: args.root, detectionFailed }), args);
}

function finish(result, args) {
  const markdown = renderMarkdown(result);
  if (args.outJson) writeFileSync(args.outJson, `${JSON.stringify(result, null, 2)}\n`);
  if (args.outMarkdown) writeFileSync(args.outMarkdown, `${markdown}\n`);
  if (args.githubOutput) emitGithubOutput(result);
  if (!args.outJson && !args.outMarkdown) console.log(JSON.stringify(result, null, 2));
  else console.log(markdown);
}

if (import.meta.url === `file://${process.argv[1]}`) main();
