"""Require a Git sign-off matching the author of each commit in BASE..HEAD."""

import re
import subprocess
import sys


def unsigned(base, head):
    if not all(re.fullmatch(r"[0-9a-f]{40}", sha) for sha in (base, head)):
        raise ValueError("Expected full base and head commit IDs")
    # Let Git parse trailers. A matching line in the subject or prose is insufficient.
    log = subprocess.check_output([
        "git", "log", "-z",
        "--format=%H%x00%an <%ae>%x00%(trailers:key=Signed-off-by,valueonly,unfold)",
        f"{base}..{head}", "--",
    ])
    if not log:
        raise ValueError("No commits found in the DCO range")
    fields = iter(log[:-1].split(b"\0"))
    return [sha.decode("ascii") for sha, author, trailers in zip(fields, fields, fields, strict=True)
            if author not in trailers.splitlines()]


if __name__ == "__main__":
    missing = unsigned(*sys.argv[1:])
    for commit in missing:
        print(f"::error::Commit {commit} needs a Signed-off-by trailer matching its author. "
              "Use git commit -s for your own contributions.")
    sys.exit(bool(missing))
