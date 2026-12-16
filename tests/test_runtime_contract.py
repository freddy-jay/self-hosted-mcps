"""The CLI and the runtime image must agree on the rules they each keep a copy of.

The CLI (Python, on the host) and the gateway (Node, in the image) are released
together but built and run apart, so a rule changed on one side only fails on
servers rebuilt later. These tests read the runtime sources and fail when the
copies drift. When one fails, change both sides, not the test.
"""

import json
import re
import unittest
from pathlib import Path
from unittest.mock import patch

from mcps import cli, oauth, podman

GATEWAY = (podman.RUNTIME / "gateway.js").read_text()
OAUTH = (podman.RUNTIME / "oauth.js").read_text()
CONTAINERFILE = (podman.RUNTIME / "base.Containerfile").read_text()
# tsidp's ID token claims and the identities the gateway makes of them; the
# Node tests check the gateway side against the same file.
TSIDP_TOKEN = json.loads(
    (Path(__file__).parent / "fixtures" / "tsidp-id-token.json").read_text()
)

# Variables the gateway reads but passes on to the hosted process: the command
# it runs and the port, neither of which is a credential.
CHILD_KEEPS = {"MCP_CMD", "MCP_PORT"}


def only(pattern: str, text: str, what: str) -> re.Match[str]:
    matches = list(re.finditer(pattern, text))
    if len(matches) != 1:
        raise AssertionError(
            f"expected one {what}, found {len(matches)}: update this test"
        )
    return matches[0]


def runtime_env_names() -> set[str]:
    return set(re.findall(r"\benv\.(MCP_[A-Z0-9_]+)", GATEWAY + OAUTH))


class GatewayEnvironmentTests(unittest.TestCase):
    def test_the_scan_finds_the_gateway_settings(self) -> None:
        # Guards the scan itself: an empty result would pass every test below.
        self.assertTrue(
            {"MCP_TOKEN", "MCP_AUTH", "MCP_BRIDGE_PATH", "MCP_OAUTH_ISSUER"}
            <= runtime_env_names()
        )

    def test_users_cannot_set_any_variable_the_gateway_reads(self) -> None:
        for name in sorted(runtime_env_names()):
            with self.subTest(name=name):
                self.assertTrue(
                    name in cli.RESERVED_ENV or name.startswith("MCP_OAUTH_"),
                    f"{name} is read by the gateway but not reserved in cli.RESERVED_ENV",
                )

    def test_every_reserved_name_is_one_the_gateway_reads(self) -> None:
        stale = cli.RESERVED_ENV - runtime_env_names()
        self.assertEqual(stale, set(), "reserved in the CLI but unused by the gateway")

    def test_the_hosted_process_gets_no_gateway_setting_but_the_command_and_port(
        self,
    ) -> None:
        source = only(
            r"if \(/(\^MCP_[^/]+\$)/\.test\(key\)\) delete childEnv\[key\]",
            GATEWAY,
            "child environment filter",
        ).group(1)
        stripped = re.compile(source)
        for name in sorted(runtime_env_names() | cli.RESERVED_ENV):
            with self.subTest(name=name):
                self.assertEqual(
                    bool(stripped.match(name)),
                    name not in CHILD_KEEPS,
                    f"{name}: the gateway filter and CHILD_KEEPS disagree",
                )


class OAuthRuleTests(unittest.TestCase):
    def test_every_identity_the_gateway_makes_can_be_allowlisted(self) -> None:
        self.assertEqual(oauth.issuer(TSIDP_TOKEN["issuer"]), TSIDP_TOKEN["issuer"])
        for case in TSIDP_TOKEN["cases"]:
            for identity in case["identities"]:
                with self.subTest(case=case["name"], identity=identity):
                    self.assertEqual(oauth.allowlist([identity]), identity)

    def test_the_cli_and_gateway_accept_the_same_tsidp_issuers(self) -> None:
        source = only(r"const TSIDP_ISSUER = /(.+)/;", OAUTH, "TSIDP_ISSUER").group(1)
        self.assertEqual(
            source.removeprefix("^").removesuffix("$").replace(r"\/", "/"),
            oauth._ISSUER.pattern,
        )

    def test_the_callback_url_is_a_route_the_gateway_serves(self) -> None:
        path = (
            "/" + oauth.callback_url("https://srv.tail1234.ts.net/mcp").split("/", 3)[3]
        )
        self.assertIn(f'"GET {path}"', OAUTH)
        self.assertIn(f"${{origin}}{path}`", OAUTH)

    def test_the_gateway_loads_the_oauth_module_where_the_image_puts_it(self) -> None:
        gateway_dir = only(
            r"COPY gateway\.js (/\S+)/[^/\s]+\n", CONTAINERFILE, "gateway COPY"
        ).group(1)
        oauth_path = only(
            r"COPY oauth\.js (/\S+)\n", CONTAINERFILE, "oauth COPY"
        ).group(1)
        required = only(
            r'join\(__dirname, "([^"]+)"\)', GATEWAY, "OAuth module require"
        ).group(1)
        self.assertEqual(oauth_path, f"{gateway_dir}/{required}")

    def test_the_state_file_is_in_the_directory_the_image_creates(self) -> None:
        self.assertRegex(
            CONTAINERFILE, rf"install -d -o mcp -g mcp -m 700 {oauth.STATE_DIR}\n"
        )
        tsidp = {
            "issuer": "https://idp.tail1234.ts.net",
            "client_id": "client-1",
            "allow": "me@example.com",
        }
        with patch.object(podman, "secret_get", return_value="secret"):
            args = oauth.app_args("srv", {"tailnet": "tail1234.ts.net", "tsidp": tsidp})
        self.assertIn(f"MCP_OAUTH_STATE={oauth.STATE_DIR}/state.json", args)
        self.assertIn(f"{oauth.volume('srv')}:{oauth.STATE_DIR}", args)


if __name__ == "__main__":
    unittest.main()
