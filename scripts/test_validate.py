"""Exercise the installed hook with real Git pushes confined to temporary repositories."""

import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import validate


class PushTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="spellwright hook test ")
        self.addCleanup(temp.cleanup)
        self.addCleanup(os.chdir, Path.cwd())
        os.chdir(temp.name)
        self.git("init", "-q", "-b", "main")
        self.git("config", "user.name", "Test Author")
        self.git("config", "user.email", "author@example.org")
        self.git("config", "commit.gpgsign", "false")
        self.git("config", "core.hooksPath", str(Path.cwd() / ".git/hooks"))
        self.git("init", "-q", "--bare", "destination.git")
        self.git("remote", "add", "origin", str(Path.cwd() / "destination.git"))
        self.base = self.commit("Existing history")
        self.git("push", "-q", "origin", "main")
        self.install()

    def git(self, *args):
        return subprocess.check_output(["git", *args], text=True).strip()

    def install(self):
        subprocess.run([sys.executable, validate.__file__, "install"], check=True)

    def commit(self, message, *flags):
        self.git("commit", "--allow-empty", "-q", *flags, "-m", message)
        return self.git("rev-parse", "HEAD")

    def blocked(self, *refs):
        result = subprocess.run(["git", "push", "origin", *refs], capture_output=True, text=True)
        self.assertNotEqual(result.returncode, 0)
        return result.stdout + result.stderr

    def test_new_branch_checks_entire_range_before_building(self):
        missing = self.commit("Missing")
        other = self.commit("Wrong signer\n\nSigned-off-by: Someone Else <else@example.org>")
        prose = self.commit("Body\n\nSigned-off-by: Test Author <author@example.org>\n\nMore prose")
        tip = self.commit("Valid tip", "-s")
        self.assertEqual(validate.unsigned(self.base, tip), [prose, other, missing])
        output = self.blocked("HEAD:refs/heads/topic")
        for sha in (missing, other, prose):
            self.assertIn(sha, output)
        self.assertNotIn("cargo build", output)
        self.assertEqual(self.git("ls-remote", "origin", "refs/heads/topic"), "")

    def test_existing_branch_and_non_head_push(self):
        missing = self.commit("Missing")
        self.commit("Valid", "-s")
        output = self.blocked(f"{missing}:refs/heads/main")
        self.assertIn("Missing author-matched", output)
        self.assertEqual(self.git("--git-dir=destination.git", "rev-parse", "main"), self.base)

    def test_failed_build_blocks_after_dco(self):
        # No Cargo.toml in this fixture. A successful sign-off alone cannot pass.
        self.commit("Signed", "-s")
        output = self.blocked("main")
        self.assertIn("cargo build --locked", output)
        self.assertIn("validation stopped", output)
        self.assertEqual(self.git("--git-dir=destination.git", "rev-parse", "main"), self.base)

    def test_topic_refresh_excludes_only_published_main_history(self):
        upstream = self.commit("Already published on main")
        self.git("update-ref", "refs/remotes/origin/main", upstream)
        self.git("checkout", "-q", "-b", "topic", self.base)
        old = self.commit("Old topic tip", "-s")
        self.git("merge", "--no-ff", "--signoff", "-m", "Refresh topic", upstream)
        tip = self.git("rev-parse", "HEAD")

        def check(dest, head, previous):
            line = f"HEAD {head} refs/heads/{dest} {previous}"
            return validate.unsigned(*next(validate.updates("origin", [line])))

        self.assertEqual(check("topic", tip, old), [])
        self.assertEqual(check("main", upstream, self.base), [upstream])
        missing = self.commit("Unsigned topic work")
        self.assertEqual(check("topic", self.commit("Signed tip", "-s"), old), [missing])

    def test_multi_ref_skips_deletion_and_deduplicates_tips(self):
        tip = self.commit("Signed", "-s")
        zero = "0" * len(tip)
        lines = [f"(delete) {zero} refs/heads/old {self.base}",
                 f"refs/heads/main {tip} refs/heads/main {self.base}",
                 f"refs/heads/main {tip} refs/heads/topic {zero}"]
        with patch.object(validate, "validate_tree") as run:
            validate.validate(validate.updates("origin", lines))
            run.assert_called_once()
            self.assertEqual(run.call_args.args[0], tip)

    def test_checkout_uses_specified_tip_and_preserves_staging(self):
        path = Path("tracked.txt")
        path.write_text("committed")
        self.git("add", str(path))
        tip = self.commit("Signed", "-s")
        path.write_text("staged")
        self.git("add", str(path))
        path.write_text("unstaged")
        Path("untracked").touch()
        real_run = subprocess.run

        def inspect(args, **kwargs):
            if args[0] == "cargo":
                snapshot = kwargs["cwd"]
                self.assertEqual((snapshot / path).read_text(), "committed")
                self.assertFalse((snapshot / "untracked").exists())
                raise StopIteration
            return real_run(args, **kwargs)

        with patch.object(subprocess, "run", inspect), self.assertRaises(StopIteration):
            validate.validate_tree(tip, Path.cwd())
        self.assertEqual(path.read_text(), "unstaged")
        self.assertEqual(self.git("show", ":tracked.txt"), "staged")

    def test_reinstall_preserves_unmanaged_hook(self):
        self.install()
        hook = Path(".git/hooks/pre-push")
        hook.write_text("# a different hook\n", encoding="utf-8")
        with self.assertRaises(ValueError):
            validate.install()
        self.assertEqual(hook.read_text(encoding="utf-8"), "# a different hook\n")


if __name__ == "__main__":
    unittest.main()
