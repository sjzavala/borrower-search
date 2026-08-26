# Blast Radius — design

Blast Radius decides which end-to-end specs a pull request can actually affect, and runs
only those, split into balanced parallel shards.

Its governing rule, which outranks every optimisation in the system:

> **Narrowing never happens on a guess.**

Anything the engine cannot explain runs the full suite. The worst acceptable outcome is
that CI does the work it used to do. The unacceptable outcome is a regression that ships
because a spec was quietly skipped.

---

## 1. Architecture

```
                 .blast-radius/impact-map.json          declarative: suites, helpers, triggers
                              │
   PR diff ────────────────►  engine  ────────────────►  { matrix, reason, counts }
   (merge base ... HEAD)      │                                    │
                              │                                    ▼
                              │                          GitHub Actions matrix
                    scripts/blast-radius/                 one job per non-empty shard
                      lib.mjs           shared primitives
                      generate-matrix   selection + sharding + CLI
                      validate-config       ┐
                      validate-distribution ├ guardrails, run on every PR
                      validate-shared-deps  ┘
```

Everything is Node 22 ESM with **no dependencies** — `node:` builtins only. That matches
the rest of this repository's tooling and means the guardrails job needs no `npm ci`.

`lib.mjs` is the single source of truth for "which suite owns this file". The engine and
all three validators import it, so a validator can never disagree with the selector about
ownership. A validator that could disagree would be worse than no validator.

**Files**

| File | Role |
|---|---|
| `.blast-radius/impact-map.json` | the whole configuration |
| `scripts/blast-radius/lib.mjs` | globs, ownership, discovery, bucketing, header parsing, import scanning |
| `scripts/blast-radius/generate-matrix.mjs` | the selection algorithm, the matrix, the CLI |
| `scripts/blast-radius/validate-*.mjs` | the three guardrails |
| `scripts/blast-radius/*.test.mjs` | 116 tests, `node --test` |
| `.github/workflows/pr-tests.yml` | gate → select → shards → summary, alongside the untouched full-suite job |

---

## 2. Change detection

```bash
BASE=$(git merge-base "$BASE_SHA" "$HEAD_SHA")
git diff --name-status --find-renames "$BASE" "$HEAD_SHA"
```

Three dots, conceptually — never a two-dot `A..B`. A two-dot diff reports everything that
landed on the target branch since the PR opened, so somebody else's `package.json` change
becomes "this PR touched a global trigger" and every PR escalates for reasons that have
nothing to do with it.

The workflow passes `base.sha` and `head.sha` explicitly rather than branch names, because
on a `pull_request` event the checkout is a merge commit and `HEAD` is not the PR head.
`fetch-depth: 0` is required — the merge base is not reachable from a shallow clone.

Statuses are handled as:

| git status | treated as |
|---|---|
| `A`, `M` | changed |
| `D` | deleted — see below |
| `R`, `C` | decomposed into a delete of the old path **and** an add of the new one |

A **deleted spec** escalates its own suite to full scope rather than being ignored, and is
filtered out of every shard so a runner is never handed a path that no longer exists. The
diff outranks the working tree here: a file the diff says is gone stays out of the matrix
even if a stale checkout still has it.

If the diff cannot be computed at all, the engine reports `change_detection_failed` and
the full suite runs.

---

## 3. The selection algorithm

Order matters; the first rule that fires wins.

**0 — Preconditions.** Diff unavailable → `change_detection_failed`, full suite. Test
discovery hit something it could not resolve (a broken symlink, an unreadable directory,
a link escaping the repository) → `discovery_anomaly`, full suite.

**1 — Global triggers.** Any changed file matching `globalTriggers` → `global_trigger`,
entire matrix, stop. Nothing later can narrow it back down.

**2 — Classify** the rest, in this order, first match wins:

| Category | Matcher | Meaning |
|---|---|---|
| ignorable | `ignorePaths` | cannot affect runtime behaviour |
| test | `testFileGlob` | a spec |
| infrastructure | `infrastructurePaths` | invalidates assumptions about *how* tests run |
| shared helper | any `sharedHelperPaths` entry | imported by specs |
| source | everything else | application code |

`ignorePaths` is checked first because it is the only category that can produce "run
nothing", and that has to be an explicit allowlist rather than a leftover. Infrastructure
is checked before shared helpers so that a path listed in both takes the broader reading.

**3 — Infrastructure with no specific tests** → `infrastructure_change`, all suites. If
infrastructure *and* specific tests changed, selection continues from those tests.

**4 — Changed specs → suites**, by longest matching `test_directory` prefix (§4). A spec
under no configured directory → `unmapped_test`, full suite.

**5 — Shared-helper fan-out** (§5) — every suite declaring that helper, at full scope.

**6 — Source files → the coverage bridge** (§6). Anything unclaimed → `unmapped_source`,
full suite.

**7 — Assemble.** A suite selected at both specific and full scope is upgraded to full.
Deduplicate. Emit one matrix entry per non-empty shard.

### Reasons

| Reason | Scope |
|---|---|
| `specific_tests` | just the affected specs |
| `shared_helper` | full scope for every suite importing the helper |
| `specific_and_helper` | as above, plus specifics elsewhere |
| `global_trigger` | everything |
| `infrastructure_change` | every suite |
| `no_tests_needed` | nothing |
| `change_detection_failed`, `config_error`, `discovery_anomaly`, `unmapped_test`, `unmapped_helper`, `unmapped_source`, `selection_error` | everything |

The last group are **escalations**. They exist so a full-suite run is never reported as an
anonymous "just in case" — each one names the specific thing the engine did not understand,
and most of them name a config gap somebody should close.

`specific_and_helper` is reported whenever both a specific selection and a helper fan-out
occurred anywhere in the diff, not only within one suite; it is the more useful of the two
labels because it tells you the run is wider than the file list suggests.

---

## 4. Why longest-prefix suite matching

`test_directory` is a **prefix, not a list**. That single decision is what makes the
config low-maintenance: a new spec dropped into an already-mapped directory participates
immediately, with no edit to `impact-map.json`. This repository's acceptance suite asserts
exactly that, and asserts the config file is byte-identical afterwards.

Prefixes overlap, so ties need a rule, and most-specific-wins is the only one that lets a
nested suite exist at all:

```
tests/                     → suite  e2e         (hash-sharded, --grep-invert @flake-demo)
tests/isolation/           → suite  isolation   (one job, --workers=4)
```

`tests/isolation/reset-keeps-session.spec.js` matches both. It resolves to `isolation`,
which matters here for a concrete reason: that suite proves per-worker Postgres schema
isolation, and *four workers racing each other is the assertion*. Sharding it, or running
it at default parallelism, deletes the thing it exists to demonstrate.

The same function answers ownership for **both** selection and enumeration. When `e2e` runs
at full scope it enumerates `tests/` and then re-checks ownership per file, so it never
swallows the specs that belong to `isolation`. Selection and discovery agree by
construction rather than by coincidence.

`exclude_pattern` removes files from a suite; an excluded file falls through to the
next-shortest claimant, and if nothing claims it, it escalates.

---

## 5. Shared-helper fan-out

A helper is imported by many specs, so a change to it can break any of them. Helper changes
therefore select **every suite that declares the helper, at full-suite scope** — never a
subset.

```
tests/fixtures.js  →  suite isolation  (full)
```

A helper may map to several suites, and all of them run. If a suite is selected both
because one of its specs changed and because one of its helpers changed, it is upgraded to
full scope: the helper may reach every spec in it, so the specific list is no longer a safe
subset.

This is the most dangerous mapping in the system, because a helper that nobody declared
silently produces *zero* selected tests. `validate-shared-deps` (§10) exists solely to make
that impossible.

---

## 6. The coverage bridge, and full-suite fallback rules

The algorithm as specified has a gap: an application source file is not a test, not a
helper, not infrastructure and not ignorable. Left alone it would contribute nothing, and
a change to `server/routes.js` would run **zero tests**.

Blast Radius closes it by reusing what this repository already maintains — the traceability
header `qa-tms:codegen` writes into every spec, and which
[`sjzavala/playwright-test-selector`](https://github.com/sjzavala/playwright-test-selector)
already parses:

```js
/**
 * @covers  server/routes.js client/src/App.jsx      explicit globs, authoritative
 * @guards  BUG-6 — ... (server/routes.js:37-39)     prose, but the cited path counts
 */
```

A changed source file selects every spec declaring coverage of it. A source file **no spec
claims** is the blind spot that makes narrowing unsafe, so it escalates:
`unmapped_source`, full suite.

That keeps one source of truth. The cost is a real coupling: **changing the header format
in `qa-tms` breaks both this bridge and the published action.** Set
`coverageBridge.enabled` to `false` to sever it, at the price of every source change
escalating to the full suite.

**Everything that escalates**

| Situation | Reason |
|---|---|
| global trigger touched | `global_trigger` |
| infrastructure changed, no specs changed | `infrastructure_change` |
| a spec belongs to no suite | `unmapped_test` |
| a source file no spec claims | `unmapped_source` |
| a helper mapping to no known suite | `unmapped_helper` |
| the diff could not be computed | `change_detection_failed` |
| the impact map is missing or malformed | `config_error` |
| discovery hit a broken symlink or unreadable directory | `discovery_anomaly` |
| the engine threw | `selection_error` |

The last three do not produce a matrix at all. They emit `mode=full`, and the workflow
hands the PR to the untouched full-suite job.

---

## 7. Sharding

Each suite may declare `splits`. Specs under a `special_subdirs` directory are pulled out
**first**, into their own named shard, and only then is the remainder bucketed:

```python
bucket = int(md5(basename(file)).hexdigest()[:8], 16) % bucket_count
```

Properties this preserves: deterministic, stable across runs and machines, no network or
service dependency, and simple enough to reproduce by hand when debugging.

Keying on the **basename** has a consequence worth stating plainly: moving a spec between
directories keeps its bucket (stable — good), while two specs sharing a basename in
different directories always share a bucket (a mild balance cost — accepted). A golden-value
test pins the hash, so changing it is a deliberate act rather than an accident that quietly
repacks every open PR.

`round_robin` and `alphabetical` are also implemented, for suites where an even split by
count matters more than stability under renames.

One matrix entry per **non-empty** shard, so a high `bucket_count` on a small suite costs
idle jobs, not correctness.

**Special subdirectories.** `tests/quarantine/` routes to the `e2e-flaky` shard with
`continue_on_error: true`, mirroring the non-blocking quarantine job in `flake-radar.yml`.
Because quarantined specs are removed before bucketing, moving a spec in or out never
repacks the other shards — asserted in the acceptance suite. See
[`tests/quarantine/README.md`](../tests/quarantine/README.md) for how this relates to
flake-radar's automatic, title-keyed quarantine.

---

## 8. CI integration

`pr-tests.yml` runs two mutually exclusive paths:

```
guardrails ─────────────────────────────────────── always, ~20s, no npm install
gate (labels)
 ├─ run-all-tests present ──────────────► full-suite   (forced)
 ├─ use-intelligent-runner present ────► blast-radius-select
 │                                        ├─ mode=blast-radius → blast-radius-test (matrix, fail-fast: false)
 │                                        │                     → blast-radius-summary
 │                                        └─ mode=full ────────► full-suite
 └─ neither ────────────────────────────► full-suite   (today's behaviour, unchanged)
```

Selection exposes `mode`, `matrix`, `reason`, `has_tests`, `full_suite`, `test_count`,
`total_test_count`, `suite_count`, `shard_count`, `suites` and `map_version`, writes a
markdown explanation to the job summary, and posts one rolling PR comment.

Details that are load-bearing:

- **`blast-radius-select` exits 0 even when it fails.** A red selector job would go red
  instead of falling back, and a red selector teaches people to switch the selector off.
  Failure is communicated as `mode=full`, not as an exit status.
- **`full-suite` also runs when the selection job *crashed*.** If that job dies outright
  its outputs are empty, so a condition testing only `mode == 'full'` would skip the
  fallback too, and the PR would run nothing while looking green.
- **The legacy annotation selector inside `full-suite` is skipped whenever Blast Radius
  engaged and handed back.** The opt-in label is still on the PR, so that action would
  narrow on its own — and a fallback that narrows is not a fallback.
- **`fail-fast: false`**, because the point of the run is to learn everything the change
  broke, not the first thing.
- **`blast-radius-summary` uses `always()` gated on `needs.blast-radius-select.result ==
  'success'`**, so a skipped entry gate cascades and no summary is published for a run
  that never happened.
- **Runner flags are assembled in YAML from `runner_fields`**, not in the engine. The
  selector knows nothing about Playwright's command line, which is what keeps it usable
  with a different runner.
- **`paths-ignore`** skips the workflow for markdown, `docs/**`, `LICENSE` and
  `.gitignore`. This repository has no branch protection today. **If `Playwright` is ever
  made a required status check, delete `paths-ignore`** — a workflow that never triggers
  never reports, and a required check that never reports blocks the merge forever.

---

## 9. Safety philosophy

Every ambiguity resolves toward running more tests. The design consequences:

- Unknown means everything. Unmapped file, unknown suite, malformed config, parser
  failure, git failure — all escalate, and all say which one it was.
- Only an explicit `ignorePaths` allowlist can produce `no_tests_needed`. "Nothing matched"
  never can.
- The engine has a top-level catch that still returns a well-formed answer; that answer is
  always "hand this back to the full-suite job".
- Deleted paths never reach a runner, and their suite runs in full.
- A computed import (`import(\`./h/${name}.js\`)`) is a **validation failure**, not a
  shrug — Blast Radius cannot follow it, so it cannot promise the right tests run.
- False positives are acceptable; false negatives are not. Over-declaring a helper only
  ever widens a run, so `validate-shared-deps` warns about it. Under-declaring one hides a
  regression, so it fails.

---

## 10. Guardrails

All three run on every PR in the `guardrails` job and locally via
`npm run blast-radius:validate`.

**`validate-config`** — the map parses; required fields exist; every `test_directory` and
`special_subdirs` directory exists; no two suites claim the same prefix; suite keys are
unique (checked against the *raw* JSON, because `JSON.parse` silently keeps the last of two
identical keys and a vanished suite is a suite that never runs); every glob compiles;
`bucket_count` is a positive integer; special shard names are unique and do not collide
with the bucket prefix; helper paths resolve; and at least one suite actually owns a test.
A typo must not silently disable coverage.

**`validate-distribution`** — prints the live spread per suite and fails when one shard
holds more than `max_shard_share` (70%) of a suite, provided the suite has at least
`min_tests_for_balance_check` (8) specs. Below that threshold the spread says more about
arithmetic than about the hash, and failing on it would train people to ignore the
validator. Empty buckets warn.

**`validate-shared-deps`** — statically reads what specs actually import (`import`,
`export … from`, `require`, literal `import()`), **transitively**, and requires every local
module reachable from a suite's specs to be declared in that suite's `sharedHelperPaths`.
The error prints the JSON to paste. Unresolvable and computed specifiers fail.
Declared-but-unused warns.

---

## 11. Rollout

Blast Radius is opt-in and must not become the default silently.

1. **Now — shadow.** Guardrails run on every PR. Nothing else changes; without a label,
   PRs take exactly the path they take today.
2. **Opt in per PR.** Add `use-intelligent-runner`. The PR comment states the reason, the
   suites, the spec count and the shard spread, so the decision is reviewable rather than
   invisible. `run-all-tests` forces the full suite and outranks the opt-in label.
3. **Watch the reasons.** A steady stream of `unmapped_source` means specs are missing
   `@covers` headers, not that Blast Radius is broken. Every escalation names its cause.
4. **Raise `bucket_count`** as the suite grows; `validate-distribution` reports the spread
   on every PR. It is `2` today because the `e2e` suite holds three specs.
5. **Consider `alwaysRunTags: ["@smoke"]`.** Shipped empty so selection is exactly as
   narrow as specified. Setting it adds a permanent smoke net to every non-empty
   selection — the recommended hardening once the suite is large enough for the extra spec
   to be free. It can widen a scope but never create one, so docs-only PRs still reach
   `no_tests_needed`.
6. **Flip the default** only after the escalation rate is understood — by inverting the
   gate so the absence of a label means Blast Radius, and adding `run-all-tests` where
   full coverage is wanted.

### Known limits

- **The 80–95% target is a property of a large suite.** This one is four specs; the
  architecture, the guardrails and the sharding are what produce that reduction elsewhere.
- **Selection narrows for source changes only as far as `@covers` headers reach.** A spec
  without a header claims nothing, so changes near it escalate. That is the safe direction,
  and it is visible in the reason.
- **The coverage bridge couples to the `qa-tms` header format.** Changing the format there
  breaks it here and in the published action.
- **Cross-file JS reasoning is textual, not a real module graph.** Re-export chains and
  literal dynamic imports are followed; a genuinely computed specifier is rejected rather
  than guessed at.
- **`@covers` is a human claim.** Nothing verifies a spec truly exercises the file it
  names. `validate-shared-deps` closes the import-side hole; the coverage side is trust.

---

## 12. A reliability layer, later

Deliberately not built. The pieces already here that it would sit on:

- `flake-radar` already scores flakes from retry evidence, quarantines by title, and
  releases automatically. Blast Radius already routes path-quarantined specs to a
  non-blocking shard.
- A future layer could classify a red shard as *real failure / known flake /
  environment or infrastructure issue / dependency failure*, and use `reason` plus the
  owning suite to suggest likely ownership.

The right sequencing is to leave it alone until the escalation reasons in step 3 above have
been read for a few weeks. Failure classification built on guesses about how CI fails is
the same mistake as test selection built on guesses about what a change touches.
