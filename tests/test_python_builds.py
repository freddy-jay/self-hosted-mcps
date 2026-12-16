"""Python servers build from what the author pinned, not the newest of everything."""

import shlex
import tempfile
import unittest
from pathlib import Path

from mcps import detect

PYPROJECT = """
[project]
name = "demo-mcp"
requires-python = ">=3.12"

[project.scripts]
demo-mcp = "demo:main"
"""


class PythonBuildTests(unittest.TestCase):
    def setUp(self) -> None:
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        (self.root / "pyproject.toml").write_text(PYPROJECT, encoding="utf-8")

    def install(self) -> str:
        install, command = detect.detect(detect.Source("demo", "owner/demo", self.root))
        self.assertEqual(command, "/opt/venv/bin/demo-mcp")
        return install

    def test_a_lockfile_is_installed_exactly_and_never_re_resolved(self) -> None:
        (self.root / "uv.lock").write_text("version = 1\n", encoding="utf-8")
        (self.root / ".python-version").write_text("3.12\n", encoding="utf-8")
        install = self.install()
        self.assertEqual(
            shlex.split(install),
            [
                "UV_PROJECT_ENVIRONMENT=/opt/venv",
                "uv",
                "sync",
                "--locked",
                "--no-dev",
                "--no-editable",
            ],
        )
        self.assertNotIn("pip install", install)

    def test_without_a_lock_the_pinned_python_wins_over_the_newest_allowed(
        self,
    ) -> None:
        (self.root / ".python-version").write_text(
            "# comment\n\n3.12\n3.13\n", encoding="utf-8"
        )
        self.assertEqual(
            self.install(),
            "uv venv --python 3.12 /opt/venv && VIRTUAL_ENV=/opt/venv uv pip install .",
        )

    def test_without_a_lock_or_pin_requires_python_is_used_as_before(self) -> None:
        self.assertEqual(
            self.install(),
            "uv venv --python '>=3.12' /opt/venv && VIRTUAL_ENV=/opt/venv uv pip install .",
        )

    def test_a_hostile_python_version_file_stays_one_quoted_argument(self) -> None:
        (self.root / ".python-version").write_text(
            "3.12; touch /pwned\n", encoding="utf-8"
        )
        words = shlex.split(self.install())
        self.assertEqual(words[3], "3.12; touch /pwned")


if __name__ == "__main__":
    unittest.main()
