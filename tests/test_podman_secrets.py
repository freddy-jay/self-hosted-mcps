"""Reading secrets on Podman with and without `secret inspect --showsecret` (4.7+)."""

import subprocess
import unittest
from collections.abc import Callable
from unittest.mock import patch

from mcps import podman

UNKNOWN_FLAG = "Error: unknown flag: --showsecret\nSee 'podman secret inspect --help'\n"


def done(code: int, out: str = "", err: str = "") -> subprocess.CompletedProcess[str]:
    return subprocess.CompletedProcess([], code, out, err)


class SecretReadTests(unittest.TestCase):
    def setUp(self) -> None:
        podman._showsecret = None
        podman._read_back.clear()
        self.addCleanup(podman._read_back.clear)
        self.addCleanup(setattr, podman, "_showsecret", None)

    def podman_says(
        self, answer: Callable[[list[str]], subprocess.CompletedProcess[str]]
    ) -> list[list[str]]:
        calls: list[list[str]] = []

        def run(args: list[str], **_: object) -> subprocess.CompletedProcess[str]:
            calls.append(list(args))
            return answer(list(args))

        patcher = patch.object(subprocess, "run", side_effect=run)
        patcher.start()
        self.addCleanup(patcher.stop)
        return calls

    @staticmethod
    def old_podman(
        stored: dict[str, str], container_fails: bool = False
    ) -> Callable[[list[str]], subprocess.CompletedProcess[str]]:
        def answer(args: list[str]) -> subprocess.CompletedProcess[str]:
            if "--showsecret" in args:
                return done(125, err=UNKNOWN_FLAG)
            if args[1:3] == ["secret", "inspect"]:
                return done(0 if args[3] in stored else 125, err="no such secret")
            if args[1] == "run":
                if container_fails:
                    return done(125, err="image not known")
                return done(0, out=stored[args[-1].rsplit("/", 1)[1]] + "\n")
            return done(0)

        return answer

    def test_new_podman_reads_with_showsecret_and_runs_no_container(self) -> None:
        calls = self.podman_says(lambda a: done(0, out="value\n"))
        self.assertEqual(podman.secret_get("mcps-a"), "value")
        self.assertEqual(len(calls), 1)
        self.assertIn("--showsecret", calls[0])

    def test_new_podman_reports_a_missing_secret_as_empty(self) -> None:
        self.podman_says(lambda a: done(125, err="Error: no such secret"))
        self.assertEqual(podman.secret_get("mcps-a"), "")
        self.assertIsNot(podman._showsecret, False)

    def test_old_podman_reads_through_a_container_without_network(self) -> None:
        calls = self.podman_says(self.old_podman({"mcps-a": "value"}))
        self.assertEqual(podman.secret_get("mcps-a"), "value")
        run = next(c for c in calls if c[1] == "run")
        self.assertEqual(
            run[run.index("--network") + 1 : run.index("--network") + 2], ["none"]
        )
        for flag in ("--rm", "--cap-drop", "no-new-privileges"):
            self.assertIn(flag, run)
        self.assertIn(podman.TS_IMAGE, run)
        self.assertEqual(run[-1], "/run/secrets/mcps-a")
        self.assertNotIn("value", " ".join(run))

    def test_old_podman_is_detected_once_and_each_value_read_once(self) -> None:
        calls = self.podman_says(self.old_podman({"mcps-a": "value"}))
        podman.secret_get("mcps-a")
        podman.secret_get("mcps-a")
        podman.secret_get("mcps-b")
        self.assertEqual(sum("--showsecret" in c for c in calls), 1)
        self.assertEqual(sum(c[1] == "run" for c in calls), 1)

    def test_old_podman_reports_a_missing_secret_as_empty_without_a_container(
        self,
    ) -> None:
        calls = self.podman_says(self.old_podman({}))
        self.assertEqual(podman.secret_get("mcps-a"), "")
        self.assertFalse(any(c[1] == "run" for c in calls))

    def test_a_failed_read_of_an_existing_secret_is_an_error_not_empty(self) -> None:
        # "" would make add mint a new token or drop an API key.
        self.podman_says(self.old_podman({"mcps-a": "value"}, container_fails=True))
        with self.assertRaisesRegex(podman.PodmanError, "4.7"):
            podman.secret_get("mcps-a")

    def test_setting_or_removing_a_secret_forgets_the_value_read_back(self) -> None:
        stored = {"mcps-a": "old"}
        self.podman_says(self.old_podman(stored))
        self.assertEqual(podman.secret_get("mcps-a"), "old")
        stored["mcps-a"] = "new"
        podman.secret_set("mcps-a", "new")
        self.assertEqual(podman.secret_get("mcps-a"), "new")
        podman.secret_rm("mcps-a")
        del stored["mcps-a"]
        self.assertEqual(podman.secret_get("mcps-a"), "")

    def test_existence_never_reads_the_value(self) -> None:
        calls = self.podman_says(lambda a: done(0))
        self.assertTrue(podman.secret_exists("mcps-a"))
        self.assertEqual(calls, [["podman", "secret", "inspect", "mcps-a"]])


if __name__ == "__main__":
    unittest.main()
