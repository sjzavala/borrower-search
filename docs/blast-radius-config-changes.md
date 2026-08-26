# When do I need to edit the Blast Radius config?

Blast Radius runs only the E2E specs your pull request can affect. It reads one file:
`.blast-radius/impact-map.json`.

**Most of the time, you don't need to touch it.** This page tells you when you do.

If you only remember one thing: the config maps **directories**, not files. Adding files
inside a directory it already knows about is free.

---

## Quick answer

| What you're doing | Config change? |
|---|---|
| Adding a spec to a directory that already has specs | **No** |
| Adding a spec to a brand-new directory | **Yes** — new suite |
| Adding a shared helper, fixture or page object | **Yes** — `sharedHelperPaths` |
| Adding a repo-wide dependency (a config file, a lockfile) | **Maybe** — see below |
| Moving specs between suites | **No**, but read §5 — behaviour changes |
| Deleting or renaming a spec | **No** |
| Renaming a directory that is a `test_directory` | **Yes** |
| Editing application code | **No** — but see §4 about `@covers` |
| Editing docs | **No** |

Whatever you do, `npm run blast-radius:validate` will tell you if you got it wrong. It also
runs on every PR.

---

## 1. Adding a new test to an existing mapped directory

### **NO CONFIG CHANGE**

```
tests/borrower-export.spec.js          ← new file, works immediately
tests/isolation/second-worker.spec.js  ← also works immediately
```

`test_directory` is a *prefix*. Any file matching `testFileGlob` (`**/*.spec.js`) under a
mapped directory is discovered automatically, on every run, from the filesystem. There is
no list of specs anywhere to keep in sync.

This is the single most important property of the design, and there is an acceptance test
that creates a brand-new spec, asserts it gets selected, and asserts the config file is
byte-identical afterwards.

---

## 2. Creating a new suite or test root

### **CONFIG CHANGE REQUIRED**

A new *directory* that is meant to run differently from its parent — different runner
flags, its own sharding, its own quarantine — needs its own suite.

You do **not** need a new suite just because you made a subdirectory. A subdirectory of an
existing `test_directory` is already covered; it inherits its parent's sharding and runner
flags. Add a suite only when you want *different* behaviour.

```jsonc
"suites": {
  "outbound-wires": {
    "description": "Why this suite exists and why it is separate.",
    "test_directory": "tests/outbound-wires",
    "exclude_pattern": null,
    "runner_fields": { "project": "chromium" },
    "splits": {
      "distribution_strategy": "hash",
      "bucket_count": 4,
      "bucket_prefix": "outbound-wires-pt-",
      "special_subdirs": { "quarantine": "outbound-wires-flaky" }
    }
  }
}
```

Checklist:

- The directory must **exist**. `validate-config` fails on a `test_directory` that doesn't —
  a typo there would silently disable the entire suite, which is the exact failure this
  system exists to prevent.
- If you set `special_subdirs`, that directory must exist too. A `README.md` in it is
  enough.
- `bucket_prefix` and every special shard name must be unique across the file. Two shards
  answering to one name is an error.
- Set `splits: null` for a suite that must run as one job (see `isolation`).
- Run `npm run blast-radius:validate`.

**`runner_fields` is the pass-through.** Anything the runner needs — project, workers,
grep filters — goes here and is turned into command-line flags by the workflow, not by the
engine. That is what keeps the selector runner-agnostic.

---

## 3. Adding a shared helper

### **CONFIG CHANGE REQUIRED**

A helper is any local module your specs import: fixtures, page objects, factories, custom
matchers. Because a helper change can break every spec that imports it, helper changes run
those suites **in full**.

```jsonc
"sharedHelperPaths": {
  "isolation": ["tests/fixtures.js"],
  "outbound-wires": ["tests/fixtures.js", "tests/support"]
}
```

- List it under **every** suite that imports it. One helper, many suites, all of them run.
- An entry can be a file, a directory (covers everything inside — usually what you want) or
  a glob.
- Over-declaring is safe. It only ever widens a run, and shows up as a warning.

**You will not get this wrong silently.** `validate-shared-deps` reads what your specs
actually import — transitively, through re-export chains — and fails the build if a helper
isn't declared, printing the exact JSON to paste:

```
❌ suite 'isolation' depends on 1 undeclared helper(s):
      tests/support/borrower-factory.js  ← tests/isolation/reset-keeps-session.spec.js
    A change to any of them would select NO tests. Add to .blast-radius/impact-map.json:
      "sharedHelperPaths": {
        "isolation": ["tests/fixtures.js", "tests/support/borrower-factory.js"]
      }
```

That message is the whole point of the validator. Without the mapping, editing the helper
would select **zero** tests and CI would go green.

> **Dynamic imports.** `import('./helpers/thing.js')` is fine — a literal specifier is
> followed. ``import(`./helpers/${name}.js`)`` **fails validation**: Blast Radius cannot
> follow a computed specifier, so it cannot promise the right tests run. Use a literal
> import, or declare the directory in `sharedHelperPaths`.

---

## 4. Adding a repository-wide or global dependency

### **MAY REQUIRE A CONFIG CHANGE**

Three lists decide how broadly a non-test file escalates.

**`globalTriggers` — run the entire matrix.** For files where no narrowing is defensible:
`package.json`, the lockfile, `playwright.config.js`, `vite.config.js`,
`docker-compose.yml`, the app bootstrap, the DB schema and seed. Also
`.blast-radius/**` and `scripts/blast-radius/**` — a PR that edits the selector must never
be narrowed by the selector it is editing.

Add here when: a change to the file could plausibly affect any spec, and you can't say
which.

**`infrastructurePaths` — run every suite, unless specific specs also changed.** Test-mode
plumbing: workflow files, `server/test-routes.js`, the pooling and per-worker schema code,
the flake-radar state. Slightly softer than a global trigger — infra plus a changed spec
narrows to that spec.

**`ignorePaths` — run nothing.** The *only* list that can produce `no_tests_needed`.
Markdown, `docs/**`, `LICENSE`, `reference-specs/**`. Be conservative: this is the one list
where a mistake hides a regression instead of costing CI minutes.

**Ordinary application code needs no entry at all.** A source file is mapped through the
`@covers` / `@guards` header in each spec:

```js
/**
 * @covers  server/routes.js client/src/App.jsx
 */
```

Editing `server/routes.js` selects the specs that name it. A source file **no spec claims**
escalates to the full suite (`unmapped_source`) — safe, and visible in the PR comment. If
you see that reason a lot, the fix is usually a `@covers` line on a spec, not an edit here.

---

## 5. Moving tests between suites

### **NO CONFIG CHANGE — but the behaviour changes**

Ownership is decided by the **longest matching `test_directory` prefix**, so moving a file
re-decides which suite owns it, automatically:

```
tests/foo.spec.js             → e2e        (tests/)
tests/isolation/foo.spec.js   → isolation  (tests/isolation/ is longer, and wins)
```

Move a spec into `tests/isolation/` and it starts running at `--workers=4` in the isolation
job. Move it back out and it returns to the hash-bucketed `e2e` shards. No edit required in
either direction.

Two consequences worth knowing:

- **The shard usually stays the same.** Buckets are keyed on the *basename*, so moving a
  file between directories keeps its bucket. Renaming the file changes it.
- **`tests/quarantine/` is special.** A spec moved there gets its own non-blocking shard
  and leaves the hash buckets entirely — without repacking anybody else's shard. See
  [`tests/quarantine/README.md`](../tests/quarantine/README.md).

**Renaming a directory that *is* a `test_directory` does require a config change**, and
`validate-config` will fail loudly until you make it.

---

## 6. Checking your work

```bash
npm run blast-radius:validate        # config, shard spread, helper mappings
npm run blast-radius:test            # the engine's own tests

# What would this PR run?
npm run blast-radius -- --git-base origin/main

# What would these files run?
npm run blast-radius -- --changed "server/routes.js,tests/smoke.spec.js"
```

The last one prints the reason, the suites, the shards and the exact spec list — the
fastest way to check an intuition about the config.

---

## 7. If something looks wrong

Blast Radius always explains itself. Read the `reason` in the PR comment first.

| Reason you see | What it means |
|---|---|
| `no_tests_needed` | every changed file was in `ignorePaths` |
| `specific_tests` | narrowed, via changed specs and/or `@covers` |
| `shared_helper` / `specific_and_helper` | a helper changed, so its suites run in full |
| `global_trigger` / `infrastructure_change` | a broad dependency changed |
| `unmapped_source` | a source file no spec claims — add a `@covers` line |
| `unmapped_test` | a spec under no `test_directory` — add a suite, or move it |
| `config_error` / `selection_error` / `change_detection_failed` | Blast Radius couldn't answer; the full suite ran |

The last four all mean **the full suite ran**, so nothing was skipped. They are prompts to
improve the map, not incidents.

**If you think a needed test was skipped, that is a bug worth reporting** — it is the one
outcome the whole design is built to prevent. Put `run-all-tests` on the PR to unblock
yourself immediately, then open an issue with the PR link and the reason from the comment.

Design rationale lives in
[`docs/blast-radius-architecture.md`](./blast-radius-architecture.md).
