import subprocess
import tempfile
import unittest
from unittest.mock import patch

from dco import unsigned


class SignOffTest(unittest.TestCase):
    def test_entire_range(self):
        with tempfile.TemporaryDirectory() as repo:
            def git(*args):
                return subprocess.check_output(["git", *args], cwd=repo, text=True).strip()

            def commit(message, *flags):
                git("commit", "--allow-empty", "-q", *flags, "-m", message)
                return git("rev-parse", "HEAD")

            git("init", "-q")
            git("config", "user.name", "Test Author")
            git("config", "user.email", "author@example.org")
            git("config", "commit.gpgsign", "false")
            base = commit("Pre-existing unsigned history")
            signed = commit("Valid", "-s")
            missing = commit("Missing")
            other = commit("Wrong signer\n\nSigned-off-by: Someone Else <else@example.org>")
            prose = commit("Body\n\nSigned-off-by: Test Author <author@example.org>\n\nMore prose")
            tip = commit("Valid tip", "-s")

            with patch.dict("os.environ", {"GIT_DIR": repo + "/.git"}):
                self.assertEqual(unsigned(base, signed), [])
                self.assertEqual(unsigned(base, tip), [prose, other, missing])
                with self.assertRaises(ValueError):
                    unsigned(tip, tip)


if __name__ == "__main__":
    unittest.main()
