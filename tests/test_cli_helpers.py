"""Small, pure pieces of `mcps add` that are worth pinning down on their own."""

import io
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import typer

from mcps import cli, podman


class ParseEnvTests(unittest.TestCase):
    def test_env_file_accepts_dotenv_shape_and_flags_win(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "server.env"
            path.write_text(
                "# comment\n"
                "\n"
                "PLAIN=a=b\n"
                'export QUOTED="two words"\n'
                "SINGLE='x'\n"
                "FLAG=from-file\n",
                encoding="utf-8",
            )
            pairs = cli.parse_env(["FLAG=from-flag"], path)
        self.assertEqual(
            pairs,
            {"FLAG": "from-flag", "PLAIN": "a=b", "QUOTED": "two words", "SINGLE": "x"},
        )

    def test_malformed_flag_fails(self) -> None:
        with self.assertRaises(typer.Exit):
            cli.parse_env(["NOEQUALS"], None)


class ResolveTokenTests(unittest.TestCase):
    def test_existing_token_is_kept(self) -> None:
        with patch.object(podman, "secret_get", return_value="k" * 43):
            self.assertEqual(
                cli.resolve_token("safe", from_stdin=False, rotate=False), "k" * 43
            )

    def test_rotation_ignores_the_existing_token(self) -> None:
        with patch.object(podman, "secret_get", return_value="k" * 43) as stored:
            fresh = cli.resolve_token("safe", from_stdin=False, rotate=True)
        stored.assert_not_called()
        self.assertNotEqual(fresh, "k" * 43)
        self.assertGreaterEqual(len(fresh), 43)

    def test_stdin_token_is_validated(self) -> None:
        with patch("sys.stdin", io.StringIO("short\n")), self.assertRaises(typer.Exit):
            cli.resolve_token("safe", from_stdin=True, rotate=False)
