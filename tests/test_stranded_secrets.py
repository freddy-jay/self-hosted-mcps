"""`mcps add --name X` must not leave secrets stored for the default name unused."""

import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from typer.testing import CliRunner

from mcps import cli, podman

SOURCE = "freddy-jay/icloud-mail-mcp"  # default name: icloud-mail-mcp
KEYS = ["ICLOUD_MAIL_ACCOUNT", "ICLOUD_MAIL_PASSWORD"]


class StrandedSecretsTests(unittest.TestCase):
    def setUp(self) -> None:
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        meta = patch.object(cli, "META_DIR", Path(temp.name) / "meta")
        meta.start()
        self.addCleanup(meta.stop)
        for obj, attr, value in (
            (podman, "pod_exists", False),
            (podman, "preflight", None),
            (cli, "migrate_authkey", None),
            (cli, "read_authkey", "tskey-auth-x"),
        ):
            patcher = patch.object(obj, attr, return_value=value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def store_for_default(self) -> None:
        # What `mcps secrets add icloud-mail-mcp --name ...` leaves behind.
        cli.write_meta("icloud-mail-mcp", {"name": "icloud-mail-mcp", "env_keys": KEYS})

    def test_secrets_for_the_default_name_are_reported(self) -> None:
        self.store_for_default()
        self.assertEqual(
            cli.stranded_secrets("icloud-mail", SOURCE), ("icloud-mail-mcp", KEYS)
        )

    def test_no_report_for_the_default_name_itself_or_without_secrets(self) -> None:
        self.assertIsNone(cli.stranded_secrets("icloud-mail", SOURCE))
        self.store_for_default()
        self.assertIsNone(cli.stranded_secrets("icloud-mail-mcp", SOURCE))

    def test_a_deployed_server_under_the_default_name_keeps_its_secrets(self) -> None:
        cli.write_meta(
            "icloud-mail-mcp", {"env_keys": KEYS, "url": "http://icloud-mail-mcp/mcp"}
        )
        self.assertIsNone(cli.stranded_secrets("icloud-mail", SOURCE))
        self.store_for_default()
        with patch.object(podman, "pod_exists", return_value=True):
            self.assertIsNone(cli.stranded_secrets("icloud-mail", SOURCE))

    def test_add_refuses_before_it_builds_and_names_both_ways_out(self) -> None:
        self.store_for_default()
        with patch.object(cli, "build_image") as build:
            result = CliRunner().invoke(
                cli.app, ["add", SOURCE, "--name", "icloud-mail"]
            )
        self.assertEqual(result.exit_code, 1, result.output)
        build.assert_not_called()
        text = " ".join(result.output.split())
        self.assertIn("stored for 'icloud-mail-mcp', not for 'icloud-mail'", text)
        self.assertIn(f"mcps add {SOURCE} --name icloud-mail-mcp", text)
        self.assertIn("mcps secrets add icloud-mail --name ICLOUD_MAIL_ACCOUNT", text)

    def test_add_goes_on_when_the_new_name_has_secrets_of_its_own(self) -> None:
        self.store_for_default()
        cli.write_meta("icloud-mail", {"name": "icloud-mail", "env_keys": KEYS})
        with patch.object(cli, "build_image", side_effect=RuntimeError("built")):
            result = CliRunner().invoke(
                cli.app, ["add", SOURCE, "--name", "icloud-mail"]
            )
        self.assertIsInstance(result.exception, RuntimeError)


if __name__ == "__main__":
    unittest.main()
