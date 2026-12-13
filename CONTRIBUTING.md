# Contributing

Issues and pull requests are welcome. For anything security-related, see
[SECURITY.md](SECURITY.md) instead of opening a public issue.

## Setup

```sh
git clone https://github.com/freddy-jay/self-hosted-mcps
cd self-hosted-mcps
python -m venv .venv
.venv/bin/python -m pip install -e '.[dev]'    # .venv\Scripts\python.exe on Windows
make check
```

`make check` runs Ruff (lint and format), strict mypy, pytest and the gateway's
Node tests over the whole codebase. CI runs the same command, plus a dependency
audit and a container smoke test. Without Make, run the commands in the
`Makefile` with your virtual environment's Python.

Node 22 is needed for the gateway tests.

## Tests never touch real infrastructure

Unit tests use temporary state and mocked Podman calls. `tests/conftest.py`
fails any test that would call the real `podman`, so patch what you need.

## Running a checkout

`mcps` refuses to run mutating commands (`add`, `rm`, `restart`, `init` and so
on) from a source checkout, so a development copy can't change servers you rely
on by accident. Read-only commands (`ls`, `doctor`, `logs`, `client`) and
`--help` always work.

To try a change for real:

1. Select a **disposable** Podman machine or connection. A separate `MCPS_HOME`
   alone does not isolate pods, secrets, volumes or image tags.
2. Point `MCPS_HOME` at a separate directory.
3. Set `MCPS_ALLOW_LIVE_CHANGES=1` for that shell only, never globally.

Keep your everyday `mcps` installation a non-editable copy of a release, and
never use servers you depend on as test fixtures.

## Pull requests

- Keep each PR to one change, with tests for success, failure and rebuild paths.
- A new way to reach a server must preserve existing URLs, authentication and
  access policy.
- Anything copied into the runtime image (`src/mcps/runtime/`) needs a new base
  image tag; `tests/test_runtime_image.py` tells you when.
