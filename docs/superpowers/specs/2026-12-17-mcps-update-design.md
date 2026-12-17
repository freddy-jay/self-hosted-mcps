# `mcps update`: keep servers current without retyping them

## Intent

Updating a server today means `mcps add <source> --force` again with every
flag. Forget `--name` and you get a second server instead of an update (this
happened on 2026-12-16 and led to deleted tokens and credentials). The owner
wants one command that updates one or all servers in place, says what changes,
and can be undone.

## Goals

- `mcps update <name>...` and `mcps update --all` rebuild servers from their
  saved settings: same name, node, URL, token, credentials, allowlist, silent
  and header settings, companion and OpenAI tunnel.
- Show the version a server runs and the version it would get; skip servers
  that are already current.
- `mcps update --check` (alone or with names or `--all`) only reports.
- A failed update puts the previous version back automatically;
  `mcps rollback <name>` does the same on request.

## Non-goals

- Unattended updates. Nothing installs on a schedule; the owner runs
  `mcps update`. (A scheduled `--check` with a place to see its result is a
  possible follow-up, not part of this work.)
- Updating the `mcps` tool itself (`uv tool upgrade`, by hand, per AGENTS.md).
- Changing a server's settings. `update` takes no settings flags; use
  `mcps add ... --force` for that.
- Companion images. `update` keeps the companion image as saved (pulled only
  when missing); a newer companion could already have migrated its data volume,
  which a rollback could not undo. The docs say so.

## Anti-goals

- An update that changes a server's name, URL or token, or drops its secrets,
  companion data or tunnel.
- An update that leaves a server down when the previous version still worked.
- An update that moves a server off a version pin.

## Constraints

- Unit tests mock every Podman call (`tests/conftest.py` fails any real one).
- Works on Windows, macOS and Linux hosts, as the rest of the CLI does.
- Network lookups for versions go to the source's own host: `git ls-remote`
  for git, `registry.npmjs.org` for npm, `pypi.org` for PyPI. A lookup that
  fails reports "unknown"; it never blocks `update` from rebuilding.

## Approaches

1. **New `update` command that reuses the existing deploy path** (picked).
   Move the body of `add` into a plain `deploy(...)` function; `add`, `update`
   and `rollback` call it. Reuses every guarantee `add --force` already has
   (node identity, token, secrets, tunnel, companion) instead of
   re-implementing them.
2. Rebuild only the app container (like `restart_app`). Cheaper, but skips the
   checks `add` runs (handshake, tunnel, companion) and cannot recover a pod
   that a failed attempt removed.
3. A shell or scheduled wrapper around `mcps add --force`. Needs the settings
   that are not saved today (`--ref`, `--subdir`, `--cmd`), so it would repeat
   the `--name` trap in another form.

## Design

### Saved settings (metadata, `~/.mcps/servers/<name>.json`)

`add` also records:

- `ref`, `subdir`: as given ("" when not given).
- `cmd_override`: the `--cmd` value, "" when the command was detected.
- `version`: git commit (`git rev-parse HEAD` before `.git` is removed), or the
  package version the registry reported as current at build time.
- `previous_version`: the `version` the server had before this build.
- `base_image`, `ts_image`: the runtime images it was built with
  (`podman.BASE_IMAGE`, `podman.TS_IMAGE`).

### Package builds skip the layer cache

An `npm:`/`pypi:` build context holds only the package name, so a rebuild is a
full cache hit and keeps the old package. `build_image` passes `--no-cache` for
package targets, so a rebuild installs what the registry serves now. (This
also fixes `add --force` on package servers, which has the same problem today.)

### Versions (`src/mcps/versions.py`)

- `pinned(origin, ref)`: npm spec with a version (`pkg@1.2`, `@scope/pkg@1.2`),
  PyPI spec with a specifier (`==`, `>=`, `~=` and so on). A git `--ref` is
  not "pinned": a branch moves, a tag does not, and `ls-remote` shows which.
- `latest(origin, ref)`: git: `git ls-remote` of `HEAD`, or of the ref
  (peeled tag first, then tag, then branch); npm: `/<pkg>/latest`; PyPI:
  `/pypi/<pkg>/json`. Returns "" on any failure, with a short timeout.

### `mcps update [NAMES...] [--all] [--check] [--force]`

- Needs names or `--all`, not both, not neither.
- For each server: current = saved `version`, latest = `latest(...)`.
  - pinned package: report "pinned", skip.
  - saved `base_image` or `ts_image` differs from the installed mcps runtime:
    "runtime update", rebuild even when the source is current. This is how
    servers move onto a new gateway after `uv tool upgrade mcps`.
  - current and latest known and equal: "up to date", skip unless `--force`.
  - otherwise: report `current -> latest` (`unknown` where missing).
- `--check` stops there. Exit code 0.
- Otherwise rebuild each server that needs it, one at a time, by calling
  `deploy` with target = saved `origin`, `--name`, saved `ref`, `subdir`,
  `cmd_override`, `force=True`, and every settings flag left unset so the
  saved values apply.
- Servers saved before this change have no `ref`/`subdir`/`cmd_override`
  keys. They update from the default branch, and the output says once:
  "built before mcps saved --ref/--subdir; pass them to mcps add --force if
  this server was pinned". Their saved `cmd` is compared with the freshly
  detected one: equal means it was detected (recorded `cmd_override` = "");
  different means it was a `--cmd` (kept and recorded as the override).
- With several servers, one failure does not stop the rest; the summary lists
  each result and the exit code is 1 if any failed.

### Keeping the previous version

- Before `deploy` builds a new image for a server whose image exists, it tags
  `localhost/mcps-<name>:latest` as `localhost/mcps-<name>:previous`.
- `deploy` records whether it got as far as replacing the running pod (the
  `podman.destroy` before `pod create`). `update`: if `deploy` fails after that
  point and a `:previous` image exists, it rolls back automatically. A failure
  before that point (fetch, detect, build) left the running pod untouched, so
  there is nothing to undo.
- Rollback: tag `:previous` as `:latest`, then `deploy` with the prebuilt image
  (no fetch, no build) and the saved settings; restore `version` from
  `previous_version`.
- `mcps rollback <name>`: the same, on request. Fails clearly when there is no
  `:previous` image.
- `mcps rm` also removes the `:previous` image (unless `--keep-image`).

## What is left to the builder

- Exact output wording and table layout.
- Splitting `deploy` out of `add` without changing `add`'s behavior; the
  existing tests must pass unchanged.
- Docs: README command table, `docs/configuration.md` section.
