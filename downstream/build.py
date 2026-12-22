"""Build an offline local candidate from committed, reviewed Postiz source (AGPL-3.0-only)."""

import hashlib
import io
import json
import re
import subprocess
import tarfile
from pathlib import Path

from check import BASE, IMAGE, git

ROOT = Path(__file__).resolve().parents[1]


def context(revision: str) -> tuple[bytes, str]:
    """Attach the exact reviewed source to the image; never archive a local directory."""
    archive = io.BytesIO(git("archive", "--format=tar", revision))
    bundle = git("archive", "--format=tar.gz", "--prefix=postiz/", revision)
    with tarfile.open(fileobj=archive, mode="a") as tar:
        names = set(tar.getnames())
        if (
            not {"LICENSE", "downstream/Dockerfile", "downstream/build.py", "pnpm-lock.yaml"}
            <= names
        ):
            raise ValueError("Missing source or build inputs")
        for member in tar.getmembers():
            name = member.name
            if member.isdir() or name in {
                ".env.example",
                "apps/frontend/src/app/(app)/api/uploads/[[...path]]/route.ts",
            }:
                continue
            if not member.isfile() or re.search(
                r"(^|/)(\.git|\.env[^/]*|private|uploads|secrets)(/|$)|"
                r"\.(pem|key|p12|pfx|mov|mp4|srt|vtt|dump|sqlite3?|log)$",
                name,
                re.IGNORECASE,
            ):
                raise ValueError("Unexpected private artifact in the source tree")
        entry = tarfile.TarInfo("source.tar.gz")
        entry.size = len(bundle)
        tar.addfile(entry, io.BytesIO(bundle))
    return archive.getvalue(), hashlib.sha256(bundle).hexdigest()


def main() -> None:
    if git("status", "--porcelain"):
        raise SystemExit("Build from a clean checkout.")
    revision = git("rev-parse", "HEAD").decode().strip()
    git("merge-base", "--is-ancestor", BASE, revision)
    git(
        "diff",
        "--quiet",
        BASE,
        revision,
        "--",
        "pnpm-lock.yaml",
        "tsconfig.base.json",
        "libraries/nestjs-libraries/src/database/prisma/schema.prisma",
    )
    manifest = json.loads(git("show", f"{BASE}:package.json"))
    manifest["scripts"]["postinstall"] += (
        " && pnpm exec prisma generate --schema downstream/delivery.prisma"
    )
    if manifest != json.loads(git("show", f"{revision}:package.json")):
        raise SystemExit("Review the locked dependency set before building.")
    archive, bundle_hash = context(revision)
    tag = f"postiz-direct:local-{revision[:12]}"
    print(
        json.dumps(
            {
                "source": revision,
                "base": BASE,
                "rollback": IMAGE,
                "tag": tag,
                "archive": hashlib.sha256(archive).hexdigest(),
                "corresponding_source": bundle_hash,
                "patch": hashlib.sha256(
                    git("diff", "--binary", "--full-index", BASE, revision)
                ).hexdigest(),
                "lock": hashlib.sha256(git("show", f"{revision}:pnpm-lock.yaml")).hexdigest(),
            },
            indent=2,
        ),
        flush=True,
    )
    subprocess.run(
        [
            "docker",
            "buildx",
            "build",
            "--platform=linux/arm64",
            "--load",
            "--network=none",
            "--pull=false",
            "--progress=plain",
            # Keep compilation from swapping out a colocated scheduler.
            "--resource=memory=3200m",
            "--resource=memory-swap=3200m",
            "--resource=cpu-quota=100000",
            f"--build-arg=REVISION={revision}",
            "--file=downstream/Dockerfile",
            "--tag",
            tag,
            "-",
        ],
        input=archive,
        cwd=ROOT,
        check=True,
        timeout=1800,
    )
    subprocess.run(
        ["docker", "image", "inspect", "--format", "{{.Id}} {{.Architecture}}", tag],
        check=True,
        timeout=30,
    )


if __name__ == "__main__":
    main()
