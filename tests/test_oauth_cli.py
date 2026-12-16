"""OAuth sign-in through tsidp: settings, the app container, and the CLI."""

import json
import tempfile
import threading
import unittest
from collections.abc import Iterator, Mapping
from contextlib import ExitStack, contextmanager
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from unittest.mock import MagicMock, patch

import typer
from typer.testing import CliRunner, Result

from mcps import (
    cli,
    clients,
    companions,
    config,
    detect,
    nodename,
    oauth,
    podman,
    probe,
)

ISSUER = "https://idp.tail1234.ts.net"
TSIDP = {"issuer": ISSUER, "client_id": "client-1", "allow": "me@example.com"}
CFG = {"https": True, "tailnet": "tail1234.ts.net", "ts_extra_args": "", "tsidp": TSIDP}
URL = "https://mcp-safe.tail1234.ts.net/mcp"


def flat(result: Result) -> str:
    return " ".join(result.output.split())


class SettingsTests(unittest.TestCase):
    def test_only_a_tsidp_origin_on_the_tailnet_is_an_issuer(self) -> None:
        self.assertEqual(oauth.issuer("https://IDP.tail1234.ts.net/"), ISSUER)
        for bad in (
            "https://accounts.google.com",
            "http://idp.tail1234.ts.net",
            "https://idp.tail1234.ts.net/path",
            "https://idp.tail1234.ts.net?x=1",
            "",
        ):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                oauth.issuer(bad)

    def test_the_allowlist_takes_logins_and_numeric_user_ids(self) -> None:
        self.assertEqual(
            oauth.allowlist(["Me@Example.com", "sub:1234", "me@example.com"]),
            "me@example.com,sub:1234",
        )
        for bad in ([], [""], ["no-at-sign"], ["sub:abc"], ["a b@c"], ["a@b,c@d"]):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                oauth.allowlist(bad)

    def test_a_client_id_is_plain_text(self) -> None:
        self.assertEqual(oauth.client_id("a1b2-c3_d.4"), "a1b2-c3_d.4")
        for bad in ("", "a b", "a\nb", "x" * 129):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                oauth.client_id(bad)

    def test_the_callback_is_on_the_server_origin(self) -> None:
        self.assertEqual(
            oauth.callback_url(URL), "https://mcp-safe.tail1234.ts.net/oauth/callback"
        )

    def test_an_ip_allowlist_also_admits_the_tailnet_for_browser_sign_in(self) -> None:
        self.assertEqual(oauth.with_tailnet(""), "")
        cidrs = oauth.with_tailnet("160.79.104.0/21,100.64.0.0/10").split(",")
        self.assertEqual(
            cidrs, ["160.79.104.0/21", "100.64.0.0/10", "fd7a:115c:a1e0::/48"]
        )


class AppArgsTests(unittest.TestCase):
    def args(self, allow_cidrs: str = "") -> tuple[str, ...]:
        with patch.object(podman, "secret_get", return_value="stored"):
            return cli.app_args("safe", [], False, allow_cidrs, oauth_cfg=CFG)

    def test_the_gateway_gets_tsidp_settings_and_no_bearer_token(self) -> None:
        args = self.args()
        for expected in (
            "MCP_AUTH=oauth",
            f"MCP_OAUTH_ISSUER={ISSUER}",
            "MCP_OAUTH_CLIENT_ID=client-1",
            "MCP_OAUTH_ALLOW=me@example.com",
            "MCP_OAUTH_HOST_SUFFIX=.tail1234.ts.net",
            "MCP_OAUTH_STATE=/var/lib/mcps-oauth/state.json",
            "mcps-tsidp-client-secret,type=env,target=MCP_OAUTH_CLIENT_SECRET",
            "mcps-oauth-safe:/var/lib/mcps-oauth",
        ):
            self.assertIn(expected, args)
        self.assertFalse(any("MCP_TOKEN" in a for a in args), args)
        self.assertNotIn("stored", args, "secret values never go on the command line")

    def test_an_ip_allowlist_keeps_the_tailnet_open_for_sign_in(self) -> None:
        self.assertIn(
            "MCP_ALLOW_CIDRS=160.79.104.0/21,100.64.0.0/10,fd7a:115c:a1e0::/48",
            self.args("160.79.104.0/21"),
        )

    def test_missing_settings_or_secret_stop_the_build(self) -> None:
        with self.assertRaises(ValueError):
            oauth.app_args("safe", {"https": True})
        with (
            patch.object(podman, "secret_get", return_value=""),
            self.assertRaises(ValueError),
        ):
            oauth.app_args("safe", CFG)

    def test_users_cannot_set_the_gateways_oauth_variables(self) -> None:
        for key in ("MCP_AUTH", "MCP_OAUTH_ISSUER", "MCP_OAUTH_CLIENT_SECRET"):
            with self.subTest(key=key), self.assertRaises(typer.Exit):
                cli.validate_env(key)


class TsidpCommandTests(unittest.TestCase):
    def run_tsidp(
        self, *flags: str, stdin: str = "s3cret"
    ) -> tuple[Result, MagicMock, MagicMock]:
        with (
            patch.object(config, "load", return_value={"https": True}),
            patch.object(config, "save") as save,
            patch.object(podman, "secret_get", return_value=""),
            patch.object(podman, "secret_set") as store,
        ):
            result = CliRunner().invoke(cli.app, ["tsidp", *flags], input=stdin)
        return result, save, store

    def test_settings_go_to_the_config_and_the_secret_to_podman(self) -> None:
        result, save, store = self.run_tsidp(
            "--issuer", ISSUER, "--client-id", "client-1",
            "--allow", "me@example.com", "--secret-stdin",
        )  # fmt: skip
        self.assertEqual(result.exit_code, 0, result.output)
        store.assert_called_once_with("mcps-tsidp-client-secret", "s3cret")
        saved = save.call_args.args[0]
        self.assertEqual(saved["tsidp"], TSIDP)
        self.assertNotIn("s3cret", json.dumps(saved))

    def test_a_wrong_issuer_stores_nothing(self) -> None:
        result, save, store = self.run_tsidp(
            "--issuer", "https://accounts.google.com", "--client-id", "c",
            "--allow", "me@example.com", "--secret-stdin",
        )  # fmt: skip
        self.assertEqual(result.exit_code, 1)
        self.assertIn("tsidp", flat(result))
        save.assert_not_called()
        store.assert_not_called()

    def test_an_empty_secret_is_refused(self) -> None:
        result, save, store = self.run_tsidp(
            "--issuer", ISSUER, "--client-id", "c",
            "--allow", "me@example.com", "--secret-stdin", stdin="",
        )  # fmt: skip
        self.assertEqual(result.exit_code, 1)
        store.assert_not_called()


class AddTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        meta = patch.object(cli, "META_DIR", Path(self.temp.name) / "meta")
        meta.start()
        self.addCleanup(meta.stop)
        self.context = Path(self.temp.name) / "context"
        self.context.mkdir()

    def add(
        self,
        *flags: str,
        cfg: Mapping[str, object] = CFG,
        reachable: bool = True,
        previous: dict[str, object] | None = None,
    ) -> tuple[Result, list[tuple[str, ...]], MagicMock, MagicMock]:
        if previous is not None:
            cli.write_meta("safe", {"name": "safe", "url": URL, **previous})
        calls: list[tuple[str, ...]] = []

        def run(*args: str, **kwargs: object) -> str:
            calls.append(args)
            return ""

        with ExitStack() as stack:
            for obj, attr, value in (
                (podman, "preflight", None),
                (cli, "migrate_authkey", None),
                (cli, "read_authkey", "tskey-auth-x"),
                (config, "load", dict(cfg)),
                (podman, "pod_exists", previous is not None),
                (podman, "secret_get", "t" * 43),
                (detect, "fetch", detect.Source("safe", "pypi:example", self.context)),
                (detect, "detect", ("pip install example", "example")),
                (podman, "ensure_base_image", None),
                (podman, "stream", 0),
                (cli, "store_env", []),
                (podman, "secret_set", None),
                (podman, "write_serve_config", None),
                (podman, "destroy", None),
                (cli, "wait_online", ("mcp-safe.tail1234.ts.net", "100.64.0.1")),
                (probe, "initialize", "example"),
                (probe, "oauth_challenge", "OAuth sign-in"),
                (cli, "tsidp_reachable", reachable),
            ):
                stack.enter_context(patch.object(obj, attr, return_value=value))
            stack.enter_context(
                patch.object(config, "ALLOWLIST_PATH", Path(self.temp.name) / "none")
            )
            stack.enter_context(patch.object(podman, "run", side_effect=run))
            stack.enter_context(
                patch.object(
                    nodename, "claim", side_effect=lambda n, c, dns, timeout=20: dns
                )
            )
            removed = stack.enter_context(patch.object(podman, "secret_rm"))
            shown = stack.enter_context(patch.object(cli, "show_endpoint"))
            result = CliRunner().invoke(
                cli.app, ["add", "pypi:example", "--name", "safe", *flags]
            )
        return result, calls, removed, shown

    @staticmethod
    def app_run(calls: list[tuple[str, ...]]) -> tuple[str, ...]:
        (args,) = [c for c in calls if c[:1] == ("run",) and "mcps-safe-app" in c]
        return args

    def test_oauth_replaces_the_bearer_token(self) -> None:
        result, calls, removed, shown = self.add("--public", "--oauth")
        self.assertEqual(result.exit_code, 0, result.output)
        args = self.app_run(calls)
        self.assertIn("MCP_AUTH=oauth", args)
        self.assertFalse(any("MCP_TOKEN" in a for a in args), args)
        removed.assert_any_call("mcps-safe-token")
        meta = cli.read_meta("safe")
        self.assertEqual(meta["auth"], "oauth")
        self.assertEqual(meta["token_fingerprint"], "")
        self.assertTrue(shown.call_args.kwargs["oauth"])

    def test_the_handshake_checks_the_oauth_challenge_not_a_token(self) -> None:
        with patch.object(probe, "initialize") as initialize:
            result, _, _, _ = self.add("--public", "--oauth")
        self.assertEqual(result.exit_code, 0, result.output)
        initialize.assert_not_called()

    def test_a_rebuild_keeps_oauth(self) -> None:
        result, calls, _, _ = self.add(
            "--force", previous={"public": True, "auth": "oauth"}
        )
        self.assertEqual(result.exit_code, 0, result.output)
        self.assertIn("MCP_AUTH=oauth", self.app_run(calls))

    def test_no_oauth_goes_back_to_a_bearer_token(self) -> None:
        result, calls, _, _ = self.add(
            "--force", "--no-oauth", previous={"public": True, "auth": "oauth"}
        )
        self.assertEqual(result.exit_code, 0, result.output)
        self.assertIn("MCP_REQUIRE_TOKEN=1", self.app_run(calls))
        self.assertEqual(cli.read_meta("safe")["auth"], "")

    def test_oauth_needs_public_access_settings_and_no_silent_mode(self) -> None:
        for flags, cfg, words in (
            (("--oauth",), CFG, "--public"),
            (("--public", "--oauth"), {**CFG, "tsidp": {}}, "mcps tsidp"),
            (("--public", "--oauth", "--silent"), CFG, "silent"),
        ):
            with self.subTest(flags=flags):
                result, calls, _, _ = self.add(*flags, cfg=cfg)
                self.assertEqual(result.exit_code, 1, result.output)
                self.assertIn(words, flat(result))
                self.assertFalse([c for c in calls if c[:2] == ("pod", "create")])

    def test_a_server_that_cannot_reach_tsidp_fails_with_the_fix(self) -> None:
        result, _, _, _ = self.add("--public", "--oauth", reachable=False)
        self.assertEqual(result.exit_code, 1, result.output)
        self.assertIn("-funnel", flat(result))


class TsidpReachableTests(unittest.TestCase):
    def test_the_check_runs_inside_the_app_container(self) -> None:
        with patch.object(
            podman, "exec_in", return_value=MagicMock(returncode=0)
        ) as run:
            self.assertTrue(cli.tsidp_reachable("mcps-safe-app", ISSUER))
        argv = run.call_args.args
        self.assertEqual(argv[:2], ("mcps-safe-app", "node"))
        # The URL is an argument, never spliced into the script.
        self.assertEqual(argv[-1], ISSUER)
        self.assertIn("/.well-known/openid-configuration", argv[-2])
        self.assertNotIn(ISSUER, argv[-2])
        with patch.object(podman, "exec_in", return_value=MagicMock(returncode=1)):
            self.assertFalse(cli.tsidp_reachable("mcps-safe-app", ISSUER))


class OtherCommandTests(unittest.TestCase):
    def test_token_explains_that_oauth_servers_have_none(self) -> None:
        with (
            patch.object(podman, "pod_exists", return_value=True),
            patch.object(
                cli, "read_meta", return_value={"public": True, "auth": "oauth"}
            ),
            patch.object(podman, "secret_set") as store,
        ):
            for flags in ([], ["--rotate"]):
                result = CliRunner().invoke(cli.app, ["token", "safe", *flags])
                self.assertEqual(result.exit_code, 1, result.output)
                self.assertIn("OAuth", flat(result))
        store.assert_not_called()

    def test_rm_deletes_the_oauth_state_unless_data_is_kept(self) -> None:
        for flags, deleted in (([], True), (["--keep-data"], False)):
            with (
                self.subTest(flags=flags),
                patch.object(podman, "pod_exists", return_value=True),
                patch.object(podman, "destroy"),
                patch.object(podman, "secret_rm"),
                patch.object(podman, "secret_names", return_value=[]),
                patch.object(companions, "remove_volumes"),
                patch.object(podman, "run") as run,
                patch.object(cli, "meta_path", return_value=Path("/nonexistent/x")),
            ):
                result = CliRunner().invoke(cli.app, ["rm", "safe", *flags])
                self.assertEqual(result.exit_code, 0, result.output)
                volume_rm = ("volume", "rm", "-f", "mcps-oauth-safe")
                self.assertEqual(
                    any(c.args[:4] == volume_rm for c in run.call_args_list), deleted
                )

    def test_restart_app_keeps_oauth(self) -> None:
        with (
            patch.object(
                cli, "read_meta", return_value={"public": True, "auth": "oauth"}
            ),
            patch.object(config, "load", return_value=dict(CFG)),
            patch.object(podman, "secret_get", return_value="stored"),
            patch.object(podman, "run") as run,
        ):
            cli.restart_app("safe")
        self.assertIn("MCP_AUTH=oauth", run.call_args_list[-1].args)

    def test_client_setup_for_oauth_servers_has_no_token(self) -> None:
        meta = {"url": URL, "public": True, "auth": "oauth"}
        self.assertNotIn("bearer_token_env_var", clients.render("safe", meta, "codex"))
        with self.assertRaises(ValueError):
            clients.render("safe", meta, "openai")


@contextmanager
def server(status: int, headers: dict[str, str], prm: object) -> Iterator[str]:
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args: object) -> None:
            pass

        def do_POST(self) -> None:
            self.rfile.read(int(self.headers.get("content-length", 0)))
            self.send_response(status)
            for key, value in headers.items():
                self.send_header(key, value)
            self.end_headers()

        def do_GET(self) -> None:
            body = json.dumps(prm).encode()
            self.send_response(200)
            self.send_header("content-type", "application/json")
            self.end_headers()
            self.wfile.write(body)

    httpd = HTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{httpd.server_port}"
    finally:
        httpd.shutdown()


class OAuthChallengeProbeTests(unittest.TestCase):
    def test_a_401_pointing_at_metadata_for_this_url_passes(self) -> None:
        # Filled in once the port is known: the metadata must name this URL.
        headers: dict[str, str] = {}
        prm: dict[str, str] = {}
        with server(401, headers, prm) as base:
            url = f"{base}/mcp"
            headers["WWW-Authenticate"] = (
                f'Bearer resource_metadata="{base}/.well-known/oauth-protected-resource/mcp"'
            )
            prm["resource"] = url
            self.assertEqual(probe.oauth_challenge(url, attempts=1), "OAuth sign-in")
            prm["resource"] = "https://other.example/mcp"
            with self.assertRaises(probe.ProbeError):
                probe.oauth_challenge(url, attempts=1)

    def test_a_server_that_answers_without_sign_in_fails(self) -> None:
        for status, headers in (
            (200, {}),
            (401, {"WWW-Authenticate": 'Bearer realm="mcp"'}),
        ):
            with self.subTest(status=status), server(status, headers, {}) as base:
                with self.assertRaises(probe.ProbeError):
                    probe.oauth_challenge(f"{base}/mcp", attempts=1)


if __name__ == "__main__":
    unittest.main()


class StateDirectoryTests(unittest.TestCase):
    def test_the_image_gives_the_oauth_state_directory_to_the_server_user(self) -> None:
        containerfile = (podman.RUNTIME / "base.Containerfile").read_text()
        # An empty named volume takes the owner of the directory it mounts over.
        self.assertRegex(
            containerfile, r"install -d -o mcp -g mcp -m 700 /var/lib/mcps-oauth"
        )
        self.assertEqual(oauth.STATE_DIR, "/var/lib/mcps-oauth")
