import json
import shlex
import tempfile
import tomllib
import unittest
from pathlib import Path
from unittest.mock import patch

import typer
from typer.testing import CliRunner

from mcps import cli, config, detect, podman, probe, validation


class SecurityTests(unittest.TestCase):
    def test_reserved_env_namespace_cannot_collide_between_servers(self) -> None:
        for name in ("a-env-b", "a-env", "env"):
            with self.assertRaises(ValueError):
                podman.secret_name(name, "token")

    def test_legacy_environment_secret_ids_stay_stable(self) -> None:
        self.assertEqual(
            podman.env_secret_name("safe", "FOO__BAR"), "mcps-safe-env-foo-bar"
        )
        self.assertEqual(
            podman.env_secret_name("safe", "_TOKEN"), "mcps-safe-env-token"
        )
        self.assertEqual(
            podman.env_secret_name("safe", "lowercase"), "mcps-safe-env-lowercase"
        )

    def test_colliding_environment_names_fail_before_storing(self) -> None:
        with patch.object(podman, "secret_set") as write:
            with self.assertRaises(typer.Exit):
                cli.store_env("safe", {"FOO__BAR": "secret"}, {"env_keys": ["FOO_BAR"]})
            write.assert_not_called()

    def test_generated_build_file_cannot_follow_symlink(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp) / "repo"
            root.mkdir()
            victim = Path(temp) / "outside"
            victim.write_text("untouched")
            try:
                (root / "Containerfile.mcps").symlink_to(victim)
            except OSError:
                self.skipTest("symlink creation requires host permission")
            with self.assertRaises(ValueError):
                validation.build_file(root)
            self.assertEqual(victim.read_text(), "untouched")

    def test_subdir_cannot_escape_or_inject_containerfile(self) -> None:
        for value in ("../other", "/root", "a/../../other", "a\nRUN evil", "C:\\temp"):
            with self.assertRaises(ValueError):
                validation.workdir(value)

    def test_failed_base_build_aborts(self) -> None:
        with (
            patch.object(podman, "image_exists", return_value=False),
            patch.object(podman, "stream", return_value=1),
        ):
            with self.assertRaises(podman.PodmanError):
                podman.ensure_base_image()

    def test_names_cannot_escape_state_directory(self) -> None:
        for name in ("../escape", "..", "a/b", "a\\b", "-option", "C:\\temp"):
            with self.subTest(name=name), self.assertRaises((ValueError, SystemExit)):
                cli.meta_path(name)

    def test_environment_files_cannot_override_gateway(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            env = Path(temp) / "input.env"
            env.write_text("MCP_SILENT=1\n")
            with (
                patch.object(podman, "preflight"),
                patch.object(cli, "read_authkey", return_value="fake"),
                patch.object(config, "load", return_value={"https": True}),
                patch.object(podman, "pod_exists", return_value=True),
                patch.object(podman, "destroy") as destroy,
                patch.object(
                    detect,
                    "fetch",
                    side_effect=AssertionError("must reject before fetch"),
                ) as fetch,
            ):
                result = CliRunner().invoke(
                    cli.app,
                    [
                        "add",
                        "owner/repo",
                        "--name",
                        "safe",
                        "--force",
                        "--env-file",
                        str(env),
                    ],
                )
                self.assertNotEqual(result.exit_code, 0)
                self.assertIn("MCP_SILENT", result.output)
                destroy.assert_not_called()
                fetch.assert_not_called()

    def test_package_arguments_are_not_shell_code(self) -> None:
        for origin in ("npm:pkg; echo injected", "pypi:pkg; echo injected"):
            install, command = detect.detect(detect.Source("safe", origin, Path(".")))
            self.assertEqual(shlex.split(command)[-1], "pkg; echo injected")
            self.assertEqual(shlex.split(install)[-1], "pkg; echo injected")

    def test_missing_public_secret_does_not_disable_auth(self) -> None:
        with patch.object(podman, "secret_get", return_value=""):
            args = cli.app_args("safe", [], True, "")
            self.assertIn("MCP_REQUIRE_TOKEN=1", args)

    def test_header_only_is_passed_only_with_a_token(self) -> None:
        with patch.object(podman, "secret_get", return_value=""):
            on = cli.app_args("safe", [], True, "", header_only=True)
            off = cli.app_args("safe", [], True, "", header_only=False)
            private = cli.app_args("safe", [], False, "", header_only=True)
        self.assertIn("MCP_TOKEN_HEADER_ONLY=1", on)
        self.assertNotIn("MCP_TOKEN_HEADER_ONLY=1", off)
        self.assertNotIn("MCP_TOKEN_HEADER_ONLY=1", private)

    def test_restart_keeps_the_saved_token_form(self) -> None:
        for saved in (True, False):
            with (
                self.subTest(saved=saved),
                patch.object(
                    cli,
                    "read_meta",
                    return_value={"public": True, "header_only": saved, "image": "i"},
                ),
                patch.object(cli, "app_args", return_value=()) as app_args,
                patch.object(podman, "run"),
                patch.object(podman, "secret_get", return_value=""),
            ):
                cli.restart_app("safe")
                self.assertEqual(app_args.call_args.args[-1], saved)

    def test_claude_ai_instructions_follow_the_token_form(self) -> None:
        url = "https://mcp-safe.tail1234.ts.net/mcp"
        for header_only, shown, hidden in (
            (True, "refuses the token in the URL", "token-in-URL"),
            (False, "--header-only", "refuses the token in the URL"),
        ):
            with (
                self.subTest(header_only=header_only),
                patch.object(cli, "funnel_active", return_value=True),
                patch.object(probe, "resolves_publicly", return_value=True),
                patch.object(cli.console, "print") as printed,
            ):
                cli.show_endpoint(
                    "safe", url, url, "t" * 43, True, "ts", "", header_only
                )
            output = " ".join(str(c.args[0]) for c in printed.call_args_list)
            self.assertIn(shown, output)
            self.assertNotIn(hidden, output)
            self.assertIn("Authorization", output)
            self.assertNotIn("t" * 43, output)

    def test_users_cannot_set_the_header_only_switch(self) -> None:
        with self.assertRaises(typer.Exit):
            cli.validate_env("MCP_TOKEN_HEADER_ONLY")

    def test_every_server_is_served_through_the_gateway(self) -> None:
        # The bridge port is reachable from the tailnet, so no route may skip the gateway.
        for https in (True, False):
            for public in (True, False):
                serve = json.loads(cli.serve_config(https, public))
                (handlers,) = [site["Handlers"] for site in serve["Web"].values()]
                self.assertEqual(
                    handlers["/"]["Proxy"], f"http://127.0.0.1:{cli.GATEWAY_PORT}"
                )
                self.assertNotIn(str(cli.BRIDGE_PORT), json.dumps(serve))

    def test_bridge_path_is_passed_to_the_app_as_a_secret(self) -> None:
        with patch.object(
            podman,
            "secret_get",
            side_effect=lambda n: "p" * 43 if n == "mcps-safe-bridge" else "",
        ):
            args = cli.app_args("safe", [], False, "")
        self.assertIn("mcps-safe-bridge,type=env,target=MCP_BRIDGE_PATH", args)
        self.assertNotIn("p" * 43, repr(args))

    def test_bridge_path_is_created_once_and_kept_across_rebuilds(self) -> None:
        with (
            patch.object(podman, "secret_get", return_value=""),
            patch.object(podman, "secret_set") as store,
        ):
            cli.ensure_bridge_path("safe")
        (name, value), _ = store.call_args
        self.assertEqual(name, "mcps-safe-bridge")
        self.assertRegex(value, r"^[A-Za-z0-9_-]{43}$")
        with (
            patch.object(podman, "secret_get", return_value="p" * 43),
            patch.object(podman, "secret_set") as store,
        ):
            cli.ensure_bridge_path("safe")
        store.assert_not_called()

    def test_rotation_recreates_app_before_reporting_success(self) -> None:
        with (
            patch.object(podman, "pod_exists", return_value=True),
            patch.object(podman, "secret_set"),
            patch.object(cli, "read_meta", return_value={"public": True}),
            patch.object(cli, "write_meta"),
            patch.object(cli, "restart_app") as restart,
        ):
            result = CliRunner().invoke(cli.app, ["token", "safe", "--rotate"])
            self.assertEqual(result.exit_code, 0, result.output)
            restart.assert_called_once_with("safe")

    def test_client_codex_outputs_parseable_config_without_reading_secrets(
        self,
    ) -> None:
        with (
            patch.object(
                cli,
                "require_server",
                return_value={"url": "https://mcp-safe.example/mcp", "public": True},
            ),
            patch.object(
                podman,
                "secret_get",
                side_effect=AssertionError("must not read secrets"),
            ),
        ):
            result = CliRunner().invoke(
                cli.app, ["client", "safe", "--client", "codex"]
            )
            self.assertEqual(result.exit_code, 0, result.output)
            config = tomllib.loads(result.output)["mcp_servers"]["safe"]
            self.assertEqual(config["url"], "https://mcp-safe.example/mcp")
            self.assertEqual(config["bearer_token_env_var"], "MCPS_SAFE_TOKEN")

    def test_openai_example_uses_environment_auth_and_approvals(self) -> None:
        with patch.object(
            cli,
            "require_server",
            return_value={"url": "https://mcp-safe.example/mcp", "public": True},
        ):
            result = CliRunner().invoke(
                cli.app, ["client", "safe", "--client", "openai"]
            )
            self.assertEqual(result.exit_code, 0, result.output)
            compile(result.output, "<example>", "exec")
            self.assertIn('os.environ["MCPS_SAFE_TOKEN"]', result.output)
            self.assertIn('"require_approval": "always"', result.output)

    def test_openai_refuses_private_endpoint(self) -> None:
        with patch.object(
            cli,
            "require_server",
            return_value={"url": "https://mcp-safe.example/mcp", "public": False},
        ):
            result = CliRunner().invoke(
                cli.app, ["client", "safe", "--client", "openai"]
            )
            self.assertNotEqual(result.exit_code, 0)
            self.assertIn("--public", result.output)


if __name__ == "__main__":
    unittest.main()
