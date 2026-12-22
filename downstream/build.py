"""Build an offline local candidate from committed, reviewed Postiz source (AGPL-3.0-only)."""

import hashlib
import json
import subprocess
from pathlib import Path

from check import BASE, IMAGE, git

ROOT = Path(__file__).resolve().parents[1]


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
    archive = git("archive", "--format=tar", revision)
    tag = f"postiz-direct:local-{revision[:12]}"
    print(
        json.dumps(
            {
                "source": revision,
                "base": BASE,
                "rollback": IMAGE,
                "tag": tag,
                "archive": hashlib.sha256(archive).hexdigest(),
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
            "--resource=memory=3700m",
            "--resource=cpu-quota=200000",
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
