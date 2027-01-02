"""Local Spellwright gate. Install once per clone or run against committed revisions."""

import argparse
from datetime import datetime, timezone
import os
from pathlib import Path
import shlex
import subprocess
import sys
import tempfile


def git(*args):
    return subprocess.check_output(["git", *args], text=True).strip()


def commit(ref):
    return git("rev-parse", "--verify", "--end-of-options", f"{ref}^{{commit}}")


def unsigned(base, head, published=None):
    # Git parses the trailer block. A name in the subject or body does not count.
    rev = f"{base}..{head}" if base else head
    log = subprocess.check_output([
        "git", "log", "-z",
        "--format=%H%x00%an <%ae>%x00%(trailers:key=Signed-off-by,valueonly,unfold)",
        rev, *([f"^{published}"] if published else []), "--",
    ])
    if not log:  # A rewind can have no new commits.
        return []
    fields = iter(log[:-1].split(b"\0"))
    return [sha.decode("ascii") for sha, author, trailers in zip(fields, fields, fields, strict=True)
            if author not in trailers.splitlines()]


def updates(remote, lines):
    """Git sends local ref, local object, remote ref, remote object for each update."""
    main = f"refs/remotes/{remote}/main"
    refs = git("for-each-ref", "--format=%(refname)", "refs/remotes").splitlines()
    published = commit(main) if main in refs else None
    for line in lines:
        _, local, destination, old = line.split()
        if not local.strip("0"):  # deletion
            continue
        if old.strip("0"):
            # A missing remote object must fail closed. Fetch the remote and retry.
            try:
                base = commit(old)
            except subprocess.CalledProcessError as exc:
                raise ValueError("Remote tip missing locally. Fetch the remote and retry.") from exc
        else:
            base = None
        # Updating a topic from main imports commits already on this remote.
        # A main push must still use its own advertised old tip exclusively.
        exclude = published if destination != "refs/heads/main" else None
        yield base, commit(local), exclude


def install():
    hooks = Path(git("rev-parse", "--path-format=absolute", "--git-path", "hooks"))
    if hooks.resolve() != (common_dir() / "hooks").resolve():
        raise ValueError("Custom core.hooksPath detected. Chain the pre-push command manually.")
    hooks.mkdir(exist_ok=True)
    hook = hooks / "pre-push"
    runner = hooks / "spellwright-validation.py"
    marker = "# Managed by Spellwright scripts/validate.py"
    for target, prefix in ((hook, "#!/bin/sh\n" + marker), (runner, marker)):
        if target.is_symlink() or (target.exists() and not target.read_bytes().startswith(prefix.encode())):
            raise ValueError(f"Refusing to overwrite {target}. Chain the pre-push command manually.")
    # The installed copy also works in linked worktrees and on older branches.
    python = shlex.quote(Path(sys.executable).as_posix())
    launcher = f'#!/bin/sh\n{marker}\nexec {python} "$(dirname "$0")/spellwright-validation.py" pre-push "$1"\n'
    runner.write_text(marker + "\n" + Path(__file__).read_text(encoding="utf-8"), encoding="utf-8", newline="\n")
    hook.write_text(launcher, encoding="utf-8", newline="\n")
    hook.chmod(0o755)
    print(f"Installed {hook}")


def common_dir():
    return Path(git("rev-parse", "--path-format=absolute", "--git-common-dir"))


def validate_tree(head, cache):
    # A private index keeps staged, unstaged and untracked files out of the proof.
    with tempfile.TemporaryDirectory(prefix="spellwright-") as tmp:
        root = Path(tmp) / "src"
        root.mkdir()
        env = dict(os.environ, GIT_INDEX_FILE=str(Path(tmp) / "index"))
        subprocess.run(["git", "read-tree", head], env=env, check=True)
        subprocess.run(["git", "checkout-index", "--all", f"--prefix={root.as_posix()}/"], env=env, check=True)

        env = os.environ.copy()
        for key in git("rev-parse", "--local-env-vars").splitlines():
            env.pop(key, None)
        env.update(SPELLWRIGHT_CPU_ONLY="1", CARGO_TARGET_DIR=str(cache / "target"))

        def run(*args):
            print("+", *args, flush=True)
            subprocess.run(args, cwd=root, env=env, check=True, stdin=subprocess.DEVNULL)

        run("cargo", "build", "--locked", "--all-targets")
        run("cargo", "test", "--locked", "--lib", "--bins", "--test", "loop_a")
        run("cargo", "test", "--locked", "--doc")

        tests = sorted((root / "kernel-contract/test").glob("*.test.mjs"))
        if not tests:
            raise ValueError("Missing kernel conformance tests")
        run("node", "--test", *(str(p.relative_to(root)) for p in tests))
        for name in ("witness", "pressure"):
            run("node", "realm-bridge/gpu/cast/verify.mjs", f"evidence/lane-7/{name}.jsonl")

        build = str(Path(tmp) / "cpu")
        options = ["-DCAST_VULKAN=OFF", "-DCMAKE_BUILD_TYPE=Release"]
        ssl = env.get("UE_OPENSSL")
        program_files = os.getenv("ProgramFiles")
        if not ssl and os.name == "nt" and program_files:
            bundled = Path(program_files) / "Epic Games/UE_5.4/Engine/Source/ThirdParty/OpenSSL/1.1.1t"
            if (bundled / "lib/Win64/VS2015/Release/libcrypto.lib").is_file():
                ssl = bundled.as_posix()
        if ssl:
            options.append(f"-DUE_OPENSSL={ssl}")
        run("cmake", "-S", "realm-bridge/gpu/cast", "-B", build, *options)
        run("cmake", "--build", build, "--config", "Release", "--parallel", "2")
        run("ctest", "--test-dir", build, "-C", "Release", "--no-tests=error", "--output-on-failure")


def validate(ranges):
    ranges = list(ranges)
    if not ranges:
        return
    if git("rev-parse", "--is-shallow-repository") == "true":
        raise ValueError("DCO requires complete history. Run git fetch --unshallow first.")
    tips = set()
    missing = set()
    for base, head, published in ranges:
        print(f"DCO {base or 'history'}..{head}" + (f" ^{published}" if published else ""), flush=True)
        missing.update(unsigned(base, head, published))
        tips.add(head)
    if missing:
        raise ValueError("Missing author-matched Signed-off-by trailer on " + ", ".join(sorted(missing)) +
                         ". Sign your own commits with git commit -s.")
    cache = common_dir() / "spellwright-validation"
    cache.mkdir(exist_ok=True)
    for head in sorted(tips):
        result = "FAIL"
        try:
            print(f"Validating {head}", flush=True)
            validate_tree(head, cache)
            result = "PASS"
        finally:
            record = f"{datetime.now(timezone.utc).isoformat()} {head} {result} Rust kernel CPU-cast"
            with (cache / "runs.log").open("a", encoding="utf-8") as log:
                print(record, file=log)
            print(record, flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("install")
    commands.add_parser("pre-push").add_argument("remote")
    check = commands.add_parser("check")
    check.add_argument("--base", default="origin/main")
    check.add_argument("--head", default="HEAD")
    args = parser.parse_args()
    os.environ["GIT_NO_REPLACE_OBJECTS"] = "1"
    if args.command == "install":
        install()
    elif args.command == "pre-push":
        validate(updates(args.remote, sys.stdin))
    else:
        validate([(commit(args.base), commit(args.head), None)])


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        sys.exit(f"Spellwright validation stopped: {error}")
