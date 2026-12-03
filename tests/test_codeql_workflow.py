"""Executable contract for bounded, real CodeQL execution in GitHub Actions."""
from __future__ import annotations

import unittest
from pathlib import Path

WORKFLOW = Path(__file__).resolve().parents[1] / ".github/workflows/codeql.yml"


# Reviewed upstream commits: v4.39.3 and v4.39.4 (Dependabot #722).
CODEQL_APPROVED_PINS = (
    "33d7b85da1a04171e211befe2c739303b9a4c066",
    "1bd86f2fdb4b86187fa4059f16f31a3202acc9ea",
)


def approved_action_sequences():
    return [
        [
            "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
            f"github/codeql-action/init@{pin}",
            f"github/codeql-action/analyze@{pin}",
        ]
        for pin in CODEQL_APPROVED_PINS
    ]


class CodeQLWorkflowTests(unittest.TestCase):
    def test_codeql_init_analyze_share_exact_commit(self):
        """A one-sided Dependabot bump must not silently split action pins."""
        content = WORKFLOW.read_text(encoding="utf-8")
        refs = {}
        for action in ("init", "analyze"):
            prefix = f"uses: github/codeql-action/{action}@"
            matches = [
                line.strip().removeprefix(prefix)
                for line in content.splitlines()
                if line.strip().startswith(prefix)
            ]
            self.assertEqual(len(matches), 1, f"expected one {action} pin")
            self.assertRegex(matches[0], r"^[0-9a-f]{40}$")
            refs[action] = matches[0]
        self.assertEqual(refs["init"], refs["analyze"])


    def test_approved_action_sequences_reject_untrusted_or_mixed_pins(self):
        current, candidate = approved_action_sequences()
        self.assertEqual(len(CODEQL_APPROVED_PINS), 2)
        for pin in CODEQL_APPROVED_PINS:
            self.assertRegex(pin, r"^[0-9a-f]{40}$")
        self.assertIn(current, approved_action_sequences())
        self.assertIn(candidate, approved_action_sequences())
        invalid_sequences = (
            [current[0], current[1], candidate[2]],
            [current[0], candidate[1], current[2]],
            [current[0], "github/codeql-action/init@" + "0" * 40,
             "github/codeql-action/analyze@" + "0" * 40],
            [*current, "other/action@" + "0" * 40],
            [current[0], "github/codeql-action/init@v4",
             "github/codeql-action/analyze@v4"],
        )
        for actions in invalid_sequences:
            with self.subTest(actions=actions):
                self.assertNotIn(actions, approved_action_sequences())

    def test_dependabot_groups_codeql_action(self):
        """The two CodeQL entry points must be updated together."""
        config = (Path(__file__).resolve().parents[1] / ".github/dependabot.yml").read_text(
            encoding="utf-8"
        )
        actions_section = config.partition("  - package-ecosystem: github-actions\n")[2]
        self.assertTrue(actions_section, "missing github-actions ecosystem")
        self.assertIn("    groups:\n", actions_section)
        self.assertIn("      codeql-action:\n", actions_section)
        self.assertIn('          - "github/codeql-action/*"\n', actions_section)

    def test_codeql_workflow_is_bounded_and_minimal(self):
        content = WORKFLOW.read_text(encoding="utf-8")
        self.assertIn("name: CodeQL", content)
        self.assertIn("on:\n  pull_request:\n  push:\n    branches: [main]", content)
        self.assertIn("    name: Escanear JS-TS y Python\n", content)
        # Only the official github-advanced-security app may emit check `CodeQL`.
        self.assertNotIn("    name: CodeQL\n", content)
        self.assertIn("    timeout-minutes: 30\n", content)
        self.assertIn("      security-events: write\n", content)
        self.assertIn("      contents: read\n", content)
        self.assertIn("          persist-credentials: false\n", content)
        self.assertIn("          languages: javascript-typescript,python\n", content)
        self.assertIn("          build-mode: none\n", content)
        actions = [
            line.strip().removeprefix("uses: ")
            for line in content.splitlines()
            if line.strip().startswith("uses: ")
        ]
        self.assertIn(actions, approved_action_sequences())
        for forbidden in (
            "pull_request_target:", "workflow_dispatch:", "workflow_run:",
            "secrets.", "contents: write", "actions: write", "deploy",
            "npm publish", "gh pr merge", "curl ", "wget ",
        ):
            with self.subTest(forbidden=forbidden):
                self.assertNotIn(forbidden, content.lower())


if __name__ == "__main__":
    unittest.main()
