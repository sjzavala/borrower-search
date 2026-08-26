# `tests/quarantine/`

Specs moved here run in their own Blast Radius shard (`e2e-flaky`), marked non-blocking, and are
kept out of the ordinary hash buckets entirely. A flaky spec therefore cannot fail a merge,
and cannot distort how the real shards are packed either.

This directory is normally empty. That is the healthy state.

## This is the manual lever. flake-radar is the automatic one.

Two quarantine mechanisms exist in this repo and they are not competitors:

| | flake-radar | `tests/quarantine/` |
|---|---|---|
| Decides | automatically, from scored history | a human, deliberately |
| Keyed on | test **title** (`.flake-radar/quarantine.json`) | file **path** |
| Applies on | the trunk build (`flake-radar.yml`) | pull requests, via Blast Radius |
| Releases | automatically, once clean runs accumulate | someone moves the file back |

flake-radar is the one you should normally let do the work — it can release a test on
evidence, and a title-keyed list does not need the file to move. Reach for this directory
when a spec has to stop blocking PRs *now* and you would rather not wait for a score to
settle.

## Moving a spec in or out

```bash
git mv tests/some-flaky.spec.js tests/quarantine/some-flaky.spec.js
```

No `impact-map.json` edit is required in either direction — `special_subdirs` names the
directory, not its contents. Two things do change, and both are intentional:

- The spec leaves its hash bucket and joins `e2e-flaky`. Every other spec's bucket is
  unaffected: buckets are keyed on basename, and the special subdirectory is removed
  before bucketing rather than after.
- `@covers` still works. Coverage-bridge selection finds the spec at its new path, so a
  source change that only that spec guards will still pull it in — into the quarantine
  shard, where it reports without blocking.

Leaving a spec here forever is the failure mode to watch for. Quarantine is a place to
recover from, not a place to store tests nobody trusts.
