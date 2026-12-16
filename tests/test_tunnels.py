import json
import tempfile
import time
import unittest
from contextlib import ExitStack
from pathlib import Path
from unittest.mock import patch

import typer
from typer.testing import CliRunner

from mcps import cli, config, detect, podman, probe, tunnels

TUNNEL_ID = "tunnel_" + "a" * 32
PINNED = "ghcr.io/openai/tunnel-client@sha256:" + "a" * 64


class TunnelTests(unittest.TestCase):
    def test_invalid_saved_tunnel_stops_rebuild_before_fetch(self) -> None:
        previous = cli.read_meta("safe")
        for saved in (
            {"tunnel_id": "invalid", "tunnel_image": "invalid"},
            {"tunnel_id": "tunnel_" + "a" * 32},
            {"tunnel_id": "tunnel_" + "a" * 32, "tunnel_image": "invalid"},
            {"tunnel_id": "tunnel_" + "a" * 32, "tunnel_image": None},
        ):
            with self.subTest(saved=saved):
                cli.write_meta("safe", {**previous, **saved})
                with (
                    patch.object(podman, "preflight"),
                    patch.object(cli, "migrate_authkey"),
                    patch.object(cli, "read_authkey", return_value="fake-key"),
                    patch.object(config, "load", return_value={"https": True}),
                    patch.object(podman, "pod_exists", return_value=True),
                    patch.object(podman, "secret_get", return_value="t" * 43),
                    patch.object(
                        detect, "fetch", side_effect=AssertionError("must not fetch")
                    ) as fetch,
                    patch.object(podman, "destroy") as destroy,
                ):
                    result = CliRunner().invoke(
                        cli.app, ["add", "pypi:example", "--name", "safe", "--force"]
                    )
                self.assertNotEqual(result.exit_code, 0)
                fetch.assert_not_called()
                destroy.assert_not_called()

    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.meta = patch.object(cli, "META_DIR", Path(self.temp.name))
        self.meta.start()
        self.addCleanup(self.meta.stop)
        cli.write_meta(
            "safe",
            {
                "name": "safe",
                "url": "https://mcp-safe.example/mcp",
                "public": True,
                "public_url": "https://mcp-safe.example/mcp",
                "token_fingerprint": "existing",
                "allow_cidrs": "192.0.2.0/24",
                "silent": True,
            },
        )

    def test_invalid_tunnel_id_cannot_change_existing_server(self) -> None:
        with (
            patch.object(podman, "preflight"),
            patch.object(podman, "pod_exists", return_value=True),
            patch.object(podman, "run") as run,
        ):
            result = CliRunner().invoke(
                cli.app,
                ["tunnel", "safe", "--tunnel-id", "../invalid", "--key-stdin"],
                input="test-secret\n",
            )
        self.assertNotEqual(result.exit_code, 0)
        self.assertIn("tunnel ID", result.output)
        run.assert_not_called()
        self.assertTrue(cli.read_meta("safe")["public"])

    def test_missing_key_leaves_public_server_untouched(self) -> None:
        with (
            patch.object(podman, "preflight"),
            patch.object(podman, "pod_exists", return_value=True),
            patch.object(podman, "secret_get", return_value=""),
            patch.object(podman, "run") as run,
        ):
            result = CliRunner().invoke(
                cli.app,
                ["tunnel", "safe", "--tunnel-id", "tunnel_" + "a" * 32, "--key-stdin"],
                input="",
            )
        self.assertNotEqual(result.exit_code, 0)
        self.assertIn("runtime API key", result.output)
        run.assert_not_called()
        self.assertTrue(cli.read_meta("safe")["public"])

    def test_readiness_requires_recent_successful_openai_poll(self) -> None:
        self.assertFalse(tunnels.poll_is_recent("# no polls yet\n", now=1000))
        self.assertFalse(
            tunnels.poll_is_recent(
                "commands_poll_last_successful_timestamp_seconds 0\n", now=1000
            )
        )
        self.assertFalse(
            tunnels.poll_is_recent(
                "commands_poll_last_successful_timestamp_seconds 100\n", now=1000
            )
        )
        self.assertTrue(
            tunnels.poll_is_recent(
                'commands_poll_last_successful_timestamp_seconds{channel="main"} 990\n',
                now=1000,
            )
        )

    def test_failed_readiness_does_not_disable_working_public_endpoint(self) -> None:
        with (
            patch.object(podman, "preflight"),
            patch.object(podman, "pod_exists", return_value=True),
            patch.object(tunnels, "pull_image", return_value="digest"),
            patch.object(podman, "secret_set"),
            patch.object(tunnels, "start"),
            patch.object(tunnels, "wait_ready", return_value=False),
            patch.object(podman, "write_serve_config") as serve,
        ):
            result = CliRunner().invoke(
                cli.app,
                ["tunnel", "safe", "--tunnel-id", "tunnel_" + "a" * 32, "--key-stdin"],
                input="test-secret\n",
            )
        self.assertNotEqual(result.exit_code, 0)
        self.assertTrue(cli.read_meta("safe")["public"])
        serve.assert_not_called()

    def test_remove_cannot_reenable_public_access(self) -> None:
        meta = cli.read_meta("safe")
        meta.update(public=False, tunnel_id="tunnel_" + "a" * 32, tunnel_image="digest")
        cli.write_meta("safe", meta)
        with (
            patch.object(podman, "preflight"),
            patch.object(podman, "pod_exists", return_value=True),
            patch.object(podman, "run"),
            patch.object(podman, "secret_rm"),
        ):
            result = CliRunner().invoke(cli.app, ["tunnel", "safe", "--remove"])
        self.assertEqual(result.exit_code, 0, result.output)
        self.assertFalse(cli.read_meta("safe")["public"])
        self.assertNotIn("tunnel_id", cli.read_meta("safe"))

    def test_setup_preserves_public_access_and_keeps_key_out_of_metadata(self) -> None:
        previous = cli.read_meta("safe")
        calls: list[tuple[str, ...]] = []

        def run(
            *args: str,
            check: bool = True,
            capture: bool = True,
            stdin: str | None = None,
        ) -> str:
            calls.append(args)
            if args[:2] == ("image", "inspect"):
                return "ghcr.io/openai/tunnel-client@sha256:" + "a" * 64
            return ""

        with (
            patch.object(podman, "preflight"),
            patch.object(podman, "pod_exists", return_value=True),
            patch.object(podman, "run", side_effect=run),
            patch.object(podman, "secret_set") as secret,
            patch.object(
                podman,
                "secret_get",
                side_effect=lambda n: "p" * 43 if n == "mcps-safe-bridge" else "",
            ),
            patch.object(config, "load", return_value={"https": False}),
            patch.object(podman, "write_serve_config") as serve,
            patch.object(tunnels, "wait_ready", return_value=True),
        ):
            result = CliRunner().invoke(
                cli.app,
                ["tunnel", "safe", "--tunnel-id", "tunnel_" + "a" * 32, "--key-stdin"],
                input="test-secret\n",
            )
        self.assertEqual(result.exit_code, 0, result.output)
        meta = cli.read_meta("safe")
        for key, value in previous.items():
            self.assertEqual(meta[key], value, key)
        self.assertEqual(meta["tunnel_id"], "tunnel_" + "a" * 32)
        self.assertNotIn("test-secret", json.dumps(meta) + result.output + repr(calls))
        secret.assert_any_call("mcps-safe-openai-key", "test-secret")
        # The tunnel reaches the bridge under its secret path, passed as a secret.
        secret.assert_any_call(
            "mcps-safe-bridge-url", f"http://127.0.0.1:8081/{'p' * 43}/mcp"
        )
        sidecar = next(c for c in calls if "mcps-safe-tunnel" in c and "-d" in c)
        self.assertIn("mcps-safe-bridge-url,type=env,target=MCP_SERVER_URL", sidecar)
        self.assertNotIn("p" * 43, repr(sidecar))
        self.assertIn("HEALTH_LISTEN_ADDR=127.0.0.1:8082", sidecar)
        self.assertIn(
            "mcps-safe-openai-key,type=env,target=CONTROL_PLANE_API_KEY", sidecar
        )
        self.assertNotIn("-p", sidecar)
        serve.assert_not_called()
        self.assertFalse(any(c[0] == "restart" for c in calls))

    def test_setup_preserves_private_access(self) -> None:
        previous = {
            "name": "safe",
            "url": "http://mcp-safe.example/mcp",
            "public": False,
        }
        cli.write_meta("safe", previous)
        with (
            patch.object(podman, "preflight"),
            patch.object(podman, "pod_exists", return_value=True),
            patch.object(tunnels, "pull_image", return_value="digest"),
            patch.object(podman, "secret_set"),
            patch.object(tunnels, "start"),
            patch.object(tunnels, "wait_ready", return_value=True),
            patch.object(podman, "write_serve_config") as serve,
            patch.object(podman, "run") as run,
        ):
            result = CliRunner().invoke(
                cli.app,
                ["tunnel", "safe", "--tunnel-id", "tunnel_" + "a" * 32, "--key-stdin"],
                input="test-secret\n",
            )
        self.assertEqual(result.exit_code, 0, result.output)
        for key, value in previous.items():
            self.assertEqual(cli.read_meta("safe")[key], value, key)
        serve.assert_not_called()
        run.assert_not_called()

    def test_removing_tunnel_preserves_public_access(self) -> None:
        previous = cli.read_meta("safe")
        cli.write_meta(
            "safe",
            dict(previous, tunnel_id="tunnel_" + "a" * 32, tunnel_image="digest"),
        )
        with (
            patch.object(podman, "preflight"),
            patch.object(podman, "pod_exists", return_value=True),
            patch.object(podman, "run") as run,
            patch.object(podman, "secret_rm") as secret,
            patch.object(podman, "write_serve_config") as serve,
        ):
            result = CliRunner().invoke(cli.app, ["tunnel", "safe", "--remove"])
        self.assertEqual(result.exit_code, 0, result.output)
        self.assertEqual(cli.read_meta("safe"), previous)
        run.assert_called_once_with("rm", "-f", "--ignore", "mcps-safe-tunnel")
        secret.assert_called_once_with("mcps-safe-openai-key")
        serve.assert_not_called()

    def test_restart_does_not_report_success_for_broken_tunnel(self) -> None:
        meta = cli.read_meta("safe")
        meta.update(public=False, tunnel_id="tunnel_" + "a" * 32)
        cli.write_meta("safe", meta)
        with (
            patch.object(podman, "pod_exists", return_value=True),
            patch.object(podman, "run"),
            patch.object(
                cli, "wait_online", return_value=("mcp-safe.example", "100.64.0.1")
            ),
            patch.object(config, "load", return_value={"https": True}),
            patch.object(podman, "secret_get", return_value=""),
            patch.object(tunnels, "wait_ready", return_value=False),
        ):
            result = CliRunner().invoke(cli.app, ["restart", "safe"])
        self.assertNotEqual(result.exit_code, 0)
        self.assertIn("tunnel", result.output)
        self.assertNotIn("is back", result.output)

    def test_rebuild_preserves_public_access_and_tunnel(self) -> None:
        previous = cli.read_meta("safe")
        previous.update(
            tunnel_id="tunnel_" + "a" * 32,
            tunnel_image="ghcr.io/openai/tunnel-client@sha256:" + "a" * 64,
        )
        cli.write_meta("safe", previous)
        for flags, public, policy, silent, stored_policy in (
            ([], True, previous["allow_cidrs"], True, previous["allow_cidrs"]),
            (
                ["--public"],
                True,
                previous["allow_cidrs"],
                True,
                previous["allow_cidrs"],
            ),
            (["--private"], False, "", True, previous["allow_cidrs"]),
            (
                ["--allow", "any", "--no-silent"],
                True,
                "",
                False,
                previous["allow_cidrs"],
            ),
            ([], True, "", True, ""),
        ):
            with self.subTest(flags=flags):
                cli.write_meta("safe", dict(previous, allow_cidrs=stored_policy))
                with ExitStack() as stack:
                    for obj, attr, value in (
                        (podman, "preflight", None),
                        (cli, "migrate_authkey", None),
                        (cli, "read_authkey", "fake-key"),
                        (config, "load", {"https": True}),
                        (podman, "pod_exists", True),
                        (podman, "secret_get", "t" * 43),
                        (
                            detect,
                            "fetch",
                            detect.Source("safe", "pypi:example", Path(self.temp.name)),
                        ),
                        (detect, "detect", ("pip install example", "example")),
                        (podman, "ensure_base_image", None),
                        (podman, "stream", 0),
                        (podman, "destroy", None),
                        (cli, "store_env", []),
                        (podman, "secret_set", None),
                        (tunnels, "wait_ready", True),
                        (cli, "wait_online", ("mcp-safe.example", "100.64.0.1")),
                        (probe, "initialize", "example"),
                        (cli, "show_endpoint", None),
                    ):
                        stack.enter_context(patch.object(obj, attr, return_value=value))
                    serve = stack.enter_context(
                        patch.object(podman, "write_serve_config")
                    )
                    run = stack.enter_context(patch.object(podman, "run"))
                    start = stack.enter_context(patch.object(tunnels, "start"))
                    # Not the machine's own ~/.mcps/allowlist.txt.
                    stack.enter_context(
                        patch.object(
                            config, "ALLOWLIST_PATH", Path(self.temp.name) / "none"
                        )
                    )
                    result = CliRunner().invoke(
                        cli.app,
                        ["add", "pypi:example", "--name", "safe", "--force", *flags],
                    )
                self.assertEqual(result.exit_code, 0, result.output)
                meta = cli.read_meta("safe")
                self.assertEqual(meta["public"], public)
                self.assertEqual(meta["allow_cidrs"], policy)
                self.assertEqual(meta["silent"], silent)
                self.assertEqual(meta["tunnel_id"], previous["tunnel_id"])
                self.assertEqual(
                    meta["public_url"], previous["public_url"] if public else ""
                )
                self.assertEqual(
                    meta["token_fingerprint"],
                    cli.token_fingerprint("t" * 43) if public else "",
                )
                self.assertEqual(
                    next(
                        iter(
                            json.loads(serve.call_args.args[1])["AllowFunnel"].values()
                        )
                    ),
                    public,
                )
                start.assert_called_once_with(
                    "safe",
                    tunnel_id=previous["tunnel_id"],
                    image=previous["tunnel_image"],
                )
                app = next(
                    c.args for c in run.call_args_list if "mcps-safe-app" in c.args
                )
                self.assertEqual("MCP_REQUIRE_TOKEN=1" in app, public)
                self.assertEqual("MCP_SILENT=1" in app, silent)
                self.assertEqual("MCP_ALLOW_CIDRS=192.0.2.0/24" in app, bool(policy))

    def test_rebuild_with_a_missing_tunnel_key_stops_before_fetch(self) -> None:
        cli.write_meta(
            "safe",
            {**cli.read_meta("safe"), "tunnel_id": TUNNEL_ID, "tunnel_image": PINNED},
        )
        with (
            patch.object(podman, "preflight"),
            patch.object(cli, "migrate_authkey"),
            patch.object(cli, "read_authkey", return_value="fake-key"),
            patch.object(config, "load", return_value={"https": True}),
            patch.object(podman, "pod_exists", return_value=True),
            patch.object(
                podman,
                "secret_get",
                side_effect=lambda n: "" if n.endswith("openai-key") else "t" * 43,
            ),
            patch.object(
                detect, "fetch", side_effect=AssertionError("must not fetch")
            ) as fetch,
            patch.object(podman, "destroy") as destroy,
        ):
            result = CliRunner().invoke(
                cli.app, ["add", "pypi:example", "--name", "safe", "--force"]
            )
        self.assertEqual(result.exit_code, 1, result.output)
        self.assertIn("mcps tunnel safe --remove", " ".join(result.output.split()))
        fetch.assert_not_called()
        destroy.assert_not_called()

    def test_remove_works_after_the_pod_is_gone(self) -> None:
        cli.write_meta(
            "safe",
            {**cli.read_meta("safe"), "tunnel_id": TUNNEL_ID, "tunnel_image": PINNED},
        )
        with (
            patch.object(podman, "preflight"),
            patch.object(podman, "pod_exists", return_value=False),
            patch.object(podman, "run"),
            patch.object(podman, "secret_rm") as secret,
        ):
            result = CliRunner().invoke(cli.app, ["tunnel", "safe", "--remove"])
        self.assertEqual(result.exit_code, 0, result.output)
        self.assertNotIn("tunnel_id", cli.read_meta("safe"))
        secret.assert_called_once_with("mcps-safe-openai-key")

    def test_key_stdin_without_tunnel_id_never_reads_the_key_as_the_id(self) -> None:
        with (
            patch.object(podman, "preflight"),
            patch.object(podman, "pod_exists", return_value=True),
            patch.object(typer, "launch") as launch,
            patch.object(podman, "secret_set") as secret,
        ):
            result = CliRunner().invoke(
                cli.app, ["tunnel", "safe", "--key-stdin"], input="sk-test-secret\n"
            )
        self.assertEqual(result.exit_code, 1, result.output)
        self.assertIn("--tunnel-id", result.output)
        self.assertNotIn("sk-test-secret", result.output)
        launch.assert_not_called()
        secret.assert_not_called()

    def test_key_is_stored_before_the_image_pull_so_a_retry_reuses_it(self) -> None:
        with (
            patch.object(podman, "preflight"),
            patch.object(podman, "pod_exists", return_value=True),
            patch.object(podman, "secret_get", return_value=""),
            patch.object(podman, "secret_set") as secret,
            patch.object(
                tunnels, "pull_image", side_effect=podman.PodmanError("offline")
            ),
            patch.object(tunnels, "start") as start,
        ):
            result = CliRunner().invoke(
                cli.app,
                ["tunnel", "safe", "--tunnel-id", TUNNEL_ID, "--key-stdin"],
                input="test-secret\n",
            )
        self.assertEqual(result.exit_code, 1, result.output)
        secret.assert_called_once_with("mcps-safe-openai-key", "test-secret")
        start.assert_not_called()
        self.assertNotIn("tunnel_id", cli.read_meta("safe"))

    def test_readiness_compares_the_poll_with_the_pods_own_clock(self) -> None:
        metrics = "commands_poll_last_successful_timestamp_seconds 990\n"
        with (
            patch.object(podman, "run", return_value=json.dumps([200, metrics, 1000])),
            patch.object(time, "time", return_value=99999.0),
        ):
            self.assertTrue(tunnels.ready("safe"))
        with patch.object(podman, "run", return_value=json.dumps([200, metrics, 5000])):
            self.assertFalse(tunnels.ready("safe"))
        with patch.object(podman, "run", return_value=json.dumps([200, metrics])):
            self.assertFalse(tunnels.ready("safe"))

    def test_saved_image_must_come_from_ghcr_io(self) -> None:
        self.assertEqual(tunnels.validate_image(PINNED), PINNED)
        for ref in (PINNED.replace("ghcr.io", "ghcr-io"), PINNED.replace(".", "x")):
            with (
                self.subTest(ref=ref),
                self.assertRaises(tunnels.TunnelConfigurationError),
            ):
                tunnels.validate_image(ref)


class AllowlistRebuildTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.meta = patch.object(cli, "META_DIR", Path(self.temp.name) / "meta")
        self.meta.start()
        self.addCleanup(self.meta.stop)
        self.context = Path(self.temp.name) / "context"
        self.context.mkdir()
        self.default_file = Path(self.temp.name) / "allowlist.txt"

    def rebuild(self, saved: dict[str, object], *flags: str) -> dict[str, object]:
        cli.write_meta("safe", {"name": "safe", **saved})
        with ExitStack() as stack:
            for obj, attr, value in (
                (podman, "preflight", None),
                (cli, "migrate_authkey", None),
                (cli, "read_authkey", "fake-key"),
                (config, "load", {"https": True}),
                (config, "ALLOWLIST_PATH", None),
                (podman, "pod_exists", True),
                (podman, "secret_get", "t" * 43),
                (
                    detect,
                    "fetch",
                    detect.Source("safe", "pypi:example", self.context),
                ),
                (detect, "detect", ("pip install example", "example")),
                (podman, "ensure_base_image", None),
                (podman, "stream", 0),
                (podman, "destroy", None),
                (cli, "store_env", []),
                (podman, "secret_set", None),
                (podman, "write_serve_config", None),
                (podman, "run", ""),
                (cli, "wait_online", ("mcp-safe.example", "100.64.0.1")),
                (probe, "initialize", "example"),
                (cli, "show_endpoint", None),
            ):
                if attr == "ALLOWLIST_PATH":
                    stack.enter_context(patch.object(obj, attr, self.default_file))
                else:
                    stack.enter_context(patch.object(obj, attr, return_value=value))
            result = CliRunner().invoke(
                cli.app, ["add", "pypi:example", "--name", "safe", "--force", *flags]
            )
        self.assertEqual(result.exit_code, 0, result.output)
        return cli.read_meta("safe")

    def test_going_public_applies_the_default_allowlist_file(self) -> None:
        self.default_file.write_text("192.0.2.0/24\n", encoding="utf-8")
        meta = self.rebuild({"public": False, "allow_cidrs": ""}, "--public")
        self.assertEqual(meta["allow_cidrs"], "192.0.2.0/24")

    def test_rebuild_rereads_an_edited_default_allowlist_file(self) -> None:
        self.default_file.write_text("198.51.100.0/24\n", encoding="utf-8")
        for saved in (
            {"public": True, "allow_cidrs": "192.0.2.0/24"},
            {"public": True, "allow_cidrs": "192.0.2.0/24", "allow_source": "file"},
        ):
            with self.subTest(saved=saved):
                self.assertEqual(self.rebuild(saved)["allow_cidrs"], "198.51.100.0/24")

    def test_explicit_policy_survives_a_rebuild_despite_a_default_file(self) -> None:
        self.default_file.write_text("198.51.100.0/24\n", encoding="utf-8")
        cleared = self.rebuild(
            {"public": True, "allow_cidrs": "192.0.2.0/24"}, "--allow", "any"
        )
        self.assertEqual(cleared["allow_cidrs"], "")
        self.assertEqual(self.rebuild(cleared)["allow_cidrs"], "")
        chosen = self.rebuild(cleared, "--allow", "203.0.113.7")
        self.assertEqual(self.rebuild(chosen)["allow_cidrs"], "203.0.113.7/32")

    def test_saved_policy_is_kept_when_there_is_no_default_file(self) -> None:
        meta = self.rebuild({"public": True, "allow_cidrs": "192.0.2.0/24"})
        self.assertEqual(meta["allow_cidrs"], "192.0.2.0/24")

    def test_a_preset_is_saved_by_name_and_expanded_again_on_rebuild(self) -> None:
        from mcps import access

        chosen = self.rebuild(
            {"public": True, "allow_cidrs": ""}, "--allow", "anthropic"
        )
        self.assertEqual(chosen["allow_entries"], ["anthropic"])
        self.assertEqual(chosen["allow_cidrs"], ",".join(access.PRESETS["anthropic"]))
        # A later release with new ranges applies them on the next rebuild.
        with patch.dict(access.PRESETS, {"anthropic": ("198.51.100.0/24",)}):
            rebuilt = self.rebuild(chosen)
        self.assertEqual(rebuilt["allow_cidrs"], "198.51.100.0/24")
        self.assertEqual(rebuilt["allow_source"], "explicit")

    def test_a_default_file_can_name_a_preset(self) -> None:
        from mcps import access

        self.default_file.write_text("anthropic\n", encoding="utf-8")
        meta = self.rebuild({"public": False, "allow_cidrs": ""}, "--public")
        self.assertEqual(meta["allow_cidrs"], ",".join(access.PRESETS["anthropic"]))
        self.assertEqual(meta["allow_entries"], ["anthropic"])


if __name__ == "__main__":
    unittest.main()
