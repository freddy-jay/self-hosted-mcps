"""Keep unit tests away from the machine's real Podman.

Unit tests must never create, inspect or remove real pods, secrets or volumes,
including on CI runners that happen to ship Podman. Any test that needs a
Podman call patches it; an unpatched call fails loudly instead.
"""

from __future__ import annotations

import subprocess
from collections.abc import Iterator

import pytest

_real_run = subprocess.run


def _is_podman(args: object) -> bool:
    argv = args if isinstance(args, (list, tuple)) else [args]
    return (
        bool(argv) and str(argv[0]).rsplit("/", 1)[-1].removesuffix(".exe") == "podman"
    )


def _guarded_run(
    args: object, *rest: object, **kwargs: object
) -> subprocess.CompletedProcess[object]:
    if _is_podman(args):
        raise AssertionError(f"unit test called the real podman: {args!r}")
    return _real_run(args, *rest, **kwargs)  # type: ignore[call-overload, no-any-return]


@pytest.fixture(autouse=True)
def no_real_podman(monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    monkeypatch.setattr(subprocess, "run", _guarded_run)
    yield
