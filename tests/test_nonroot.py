import re
import unittest

from mcps import podman


class NonRootRuntimeTests(unittest.TestCase):
    """The hosted server and the gateway must not run as root in the app container."""

    def test_app_image_switches_to_unprivileged_user_before_cmd(self) -> None:
        template = (podman.RUNTIME / "mcp.Containerfile.tmpl").read_text(
            encoding="utf-8"
        )
        users = re.findall(r"^USER\s+(\S+)", template, re.MULTILINE)
        self.assertEqual(users, ["mcp"])
        # The install step still runs as root: USER comes after it, before CMD.
        self.assertLess(template.index("RUN __INSTALL__"), template.index("USER mcp"))
        self.assertLess(template.index("USER mcp"), template.index("CMD "))
        self.assertIn("COPY --chown=mcp:mcp . /app", template)

    def test_base_image_creates_the_user_and_keeps_tools_out_of_root_home(self) -> None:
        base = (podman.RUNTIME / "base.Containerfile").read_text(encoding="utf-8")
        self.assertIn("useradd --uid ${MCP_UID}", base)
        self.assertIn("install -d -o mcp -g mcp /app", base)
        # /root is mode 700: a tool installed there is unreachable for the user.
        self.assertNotIn("/root", base)
        self.assertIn("UV_TOOL_DIR=/opt/uv-tools", base)


if __name__ == "__main__":
    unittest.main()
