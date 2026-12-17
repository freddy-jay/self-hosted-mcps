# mcps update Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `mcps update <name>... | --all [--check] [--force]` and `mcps rollback <name>`, rebuilding servers from saved settings with automatic rollback.

**Architecture:** A new `versions` module answers "what is current upstream". The body of `add` moves into `deploy(...)`, which `add`, `update` and `rollback` call; `deploy` now saves the settings `update` needs and keeps the previous image as `:previous`.

**Tech Stack:** Python 3.11+, Typer, Rich, Podman CLI, git CLI, urllib for registries; pytest with `unittest.mock`.

**Spec:** `docs/superpowers/specs/2026-12-17-mcps-update-design.md`

## Global Constraints

- Unit tests never call real Podman (`tests/conftest.py`); patch every `podman.*` call.
- Version lookups: `git ls-remote`, `https://registry.npmjs.org/<pkg>/latest`, `https://pypi.org/pypi/<pkg>/json`; any failure returns "" (shown as `unknown`), never raises.
- `update` takes no settings flags; settings come from metadata exactly as `add --force` with no flags would use them.
- Existing tests pass unchanged after `deploy` is extracted.
- `make check` (ruff, ruff format, mypy, pytest, node tests) passes after every task.

## Review Focus

1. Private or unreachable git remote during `--check`: must not hang on a credential prompt; shows `unknown`. (Task 1: `GIT_TERMINAL_PROMPT=0`, timeout.)
2. `update` naming a server that does not exist, among valid ones: that one reports "no server named", the rest still update, exit 1. (Task 4.)
3. `mcps rollback` with no `:previous` image: clear error, exit 1, nothing destroyed. (Task 4.)
4. `update --all` with no servers: "No MCP servers yet", exit 0. (Task 4.)
5. Server saved before this change (no `ref`/`subdir`/`cmd_override`/`version`): updates, shows the legacy note once, detected-vs-saved `cmd` rule applies. (Tasks 3 and 4.)

---

### Task 1: versions module

**Files:**
- Create: `src/mcps/versions.py`
- Test: `tests/test_versions.py`

**Interfaces:**
- Produces: `pinned(origin: str) -> bool`; `latest(origin: str, ref: str) -> str`; `git_head(context: Path) -> str`.

- [ ] **Step 1: Write the failing tests**

```python
def test_pinned_package_specs():
    for origin, expected in (
        ("npm:pkg", False), ("npm:@scope/pkg", False),
        ("npm:pkg@1.2.3", True), ("npm:@scope/pkg@1.2.3", True),
        ("pypi:pkg", False), ("pypi:pkg[extra]", False),
        ("pypi:pkg==1.2", True), ("pypi:pkg>=1", True), ("pypi:pkg~=1.2", True),
        ("https://github.com/o/r", False),
    ):
        assert versions.pinned(origin) is expected

def test_git_latest_prefers_peeled_tag_then_tag_then_branch():
    # subprocess.run patched; stdout lines "<sha>\t<ref>"
    # ref "v1": lines for refs/tags/v1 (aaa) and refs/tags/v1^{} (bbb) -> "bbb"
    # ref "main": refs/heads/main (ccc) -> "ccc"; ref "": HEAD (ddd) -> "ddd"
    # asserts the command is ["git", "ls-remote", "--", url, ...] and env has GIT_TERMINAL_PROMPT="0"

def test_git_latest_failure_is_unknown():      # returncode 128 or TimeoutExpired -> ""
def test_npm_latest_reads_version():           # urlopen patched -> {"version": "1.4.0"}; scoped name URL-encodes "/" as %2F
def test_pypi_latest_reads_info_version():     # {"info": {"version": "2.0"}}
def test_registry_failure_is_unknown():        # URLError / bad JSON -> ""
def test_pinned_package_latest_is_empty():     # latest("npm:pkg@1.2", "") == ""
```

- [ ] **Step 2: Run** `.venv/bin/python -m pytest tests/test_versions.py -q` — Expected: FAIL (module missing).
- [ ] **Step 3: Implement `src/mcps/versions.py`.** Timeout 15 s for git and registries. Strip extras/markers from PyPI names before the URL. `git_head` runs `git -C <context> rev-parse HEAD`, "" on failure.
- [ ] **Step 4: Run** the same command — Expected: PASS. Then `make check`.
- [ ] **Step 5: Commit** `feat(versions): look up the current upstream version of a server source`.

### Task 2: record the built version; package builds skip the cache

**Files:**
- Modify: `src/mcps/detect.py` (`Source`, `fetch`), `src/mcps/cli.py` (`build_image`)
- Test: `tests/test_update.py` (new file; later tasks add to it)

**Interfaces:**
- Consumes: `versions.git_head`, `versions.latest`, `versions.pinned`.
- Produces: `Source.version: str = ""` (git commit; package: registry version when not pinned, else "").

- [ ] **Step 1: Failing tests:** `test_fetch_records_the_cloned_commit` (git clone and rev-parse patched; `fetch(...).version == "abc123"`, and rev-parse runs before `.git` is removed); `test_package_build_skips_the_layer_cache` (`build_image("npm:pkg", ...)` → `podman.stream` args contain `--no-cache`); `test_git_build_keeps_the_layer_cache` (no `--no-cache`).
- [ ] **Step 2: Run** `pytest tests/test_update.py -q` — Expected: FAIL.
- [ ] **Step 3: Implement.** In `fetch`, set `version` from `versions.git_head(context)` before `force_rmtree(context / ".git")`; for packages, `"" if versions.pinned(target) else versions.latest(target, "")`. In `build_image`, add `--no-cache` when `target` starts with `npm:` or `pypi:`.
- [ ] **Step 4: Run** tests, then `make check` — Expected: PASS.
- [ ] **Step 5: Commit** `feat(build): record the source version; rebuild package servers without cache`.

### Task 3: extract `deploy`, save update settings, keep `:previous`

**Files:**
- Modify: `src/mcps/cli.py` (`add`, `remove`)
- Test: `tests/test_update.py`

**Interfaces:**
- Produces:
  `deploy(target: str, *, name: str = "", cmd: str = "", ref: str = "", subdir: str = "", env: list[str] | None = None, env_file: Path | None = None, public: bool | None = None, silent: bool | None = None, header_only: bool | None = None, new_token: bool = False, token_stdin: bool = False, allow: list[str] | None = None, allow_file: Path | None = None, rebuild_base: bool = False, companion: str = "", companion_volume: list[str] | None = None, companion_env: list[str] | None = None, no_companion: bool = False, new_node: bool = False, force: bool = False, prebuilt_image: str = "", legacy_cmd: str | None = None, state: dict[str, bool] | None = None) -> None`
  `previous_image(name: str) -> str` returns `f"localhost/mcps-{name}:previous"`.
  Metadata gains `ref`, `subdir`, `cmd_override`, `version`, `previous_version`, `base_image`, `ts_image`.
- `add` keeps its Typer signature and calls `deploy(...)` with every argument.

- [ ] **Step 1: Failing tests** (reuse the `RebuildCliTests.add` harness pattern from `tests/test_rebuild_identity.py`):
  - `test_add_saves_the_settings_update_needs`: `add pypi:example --name safe --ref v1 --subdir srv --cmd "x"` → meta `ref == "v1"`, `subdir == "srv"`, `cmd_override == "x"`, `version` from the patched Source, `base_image == podman.BASE_IMAGE`, `ts_image == podman.TS_IMAGE`.
  - `test_rebuild_keeps_the_previous_image`: image exists → `podman.run("tag", "localhost/mcps-safe:latest", "localhost/mcps-safe:previous")` happens before the build; `previous_version` == the old `version`.
  - `test_first_add_tags_nothing`: image missing → no `tag` call.
  - `test_prebuilt_deploy_skips_fetch_and_build`: `prebuilt_image` set → `detect.fetch` and `podman.stream` not called; app container runs that image; meta keeps saved `origin`, `cmd`, `ref`, `subdir`, `cmd_override`, `version`.
  - `test_legacy_cmd_equal_to_detected_is_not_an_override` and `test_legacy_cmd_that_differs_is_kept_as_override`.
  - `test_state_marks_when_the_running_pod_was_replaced`: build fails → `state == {}`-ish (`replaced` falsy); later failure (`wait_online` raises) → `state["replaced"] is True`.
  - `test_rm_removes_the_previous_image`: `rmi -f localhost/mcps-safe:previous` called; not with `--keep-image`.
- [ ] **Step 2: Run** — Expected: FAIL.
- [ ] **Step 3: Implement.** Move `add`'s body into `deploy` unchanged except: tag `:previous` right before `build_image` when `force` and `podman.image_exists(image)` and not prebuilt; with `prebuilt_image`, skip `build_image` and take `origin`/`cmd` from `previous`; with `legacy_cmd`, after detection use `legacy_cmd` as the run command and record it as override only if it differs from the detected one; set `state["replaced"] = True` immediately before the `podman.destroy` that precedes `pod create`.
- [ ] **Step 4: Run** `pytest -q` (all existing tests must pass unchanged), then `make check`.
- [ ] **Step 5: Commit** `refactor(cli): deploy() behind add; save update settings and the previous image`.

### Task 4: `mcps update` and `mcps rollback`

**Files:**
- Modify: `src/mcps/cli.py`
- Test: `tests/test_update.py`

**Interfaces:**
- Consumes: `deploy`, `previous_image`, `versions.pinned`, `versions.latest`.
- Produces: `update(names: list[str], all_: bool ("--all"), check: bool, force: bool)`, `rollback(name: str)`; helper `update_status(meta: dict) -> tuple[str, str, str]` returning `(current, latest, reason)` where reason is one of `"pinned"`, `"up to date"`, `"runtime update"`, `"update"`.

- [ ] **Step 1: Failing tests** (`deploy` patched unless stated):
  - `test_check_reports_and_builds_nothing` (reason column per server; `deploy` not called; exit 0).
  - `test_up_to_date_is_skipped_unless_forced`.
  - `test_runtime_change_rebuilds_a_current_server` (`base_image` differs → `deploy` called).
  - `test_pinned_package_is_skipped`.
  - `test_update_passes_only_saved_source_settings`: `deploy` called with `target=meta["origin"]`, `name`, `ref`, `subdir`, `cmd=meta["cmd_override"]`, `force=True`, no settings kwargs.
  - `test_legacy_server_updates_with_a_note` (no `ref` key → note printed once; `legacy_cmd=meta["cmd"]`).
  - `test_failure_after_replace_rolls_back` (`deploy` sets `state["replaced"]` then raises `typer.Exit(1)`; `:previous` exists → tag previous→latest, second `deploy` with `prebuilt_image="localhost/mcps-safe:latest"`; output names the rollback; exit 1).
  - `test_failure_before_replace_does_not_roll_back`.
  - `test_one_failure_does_not_stop_the_rest` and `test_unknown_name_is_reported_and_others_continue` (exit 1).
  - `test_all_with_no_servers`.
  - `test_names_and_all_together_are_refused` and `test_neither_names_nor_all_is_refused`.
  - `test_rollback_redeploys_the_previous_image_and_version`.
  - `test_rollback_without_previous_image_fails_cleanly` (no `deploy`, exit 1).
- [ ] **Step 2: Run** — Expected: FAIL.
- [ ] **Step 3: Implement** the two commands. Servers for `--all` come from `podman.list_pods()` labels. Output: one line per server `name  current -> latest  reason`, short commits (7 chars). After a rollback restore `version` from `previous_version`.
- [ ] **Step 4: Run** tests, then `make check`.
- [ ] **Step 5: Commit** `feat(cli): mcps update and mcps rollback`.

### Task 5: docs

**Files:**
- Modify: `README.md` (command table), `docs/configuration.md` (new "Updating servers" section: what update keeps, `--check`, rollback, companions frozen, legacy note, runtime updates after `uv tool upgrade`).

- [ ] **Step 1:** Write both. **Step 2:** `make check`. **Step 3: Commit** `docs: mcps update and rollback`.
