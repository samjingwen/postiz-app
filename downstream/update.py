"""Rebuild Page receipt handling from its verified ARM64 parent (AGPL-3.0-only)."""

import hashlib
import json
import re
import subprocess
import sys

from build import BASE, ROOT, context, git

PARENT = "7548accba2c91ff663d4830593974266d6aeb9f1"
POSTS = "libraries/nestjs-libraries/src/database/prisma/posts/"


def main():
    revision = git("rev-parse", "HEAD").decode().strip()
    if git("status", "--porcelain") or git("rev-parse", "HEAD^").decode().strip() != PARENT:
        sys.exit("Expected a clean, direct child of the reviewed parent")
    files = {
        POSTS + "direct.ts",
        POSTS + "direct.claims.ts",
        POSTS + "direct.attempt.ts",
        POSTS + "posts.service.ts",
        "libraries/nestjs-libraries/src/integrations/social/facebook.direct.ts",
        "libraries/nestjs-libraries/src/integrations/social/meta.direct.transport.ts",
        "apps/orchestrator/src/workflows/index.ts",
        "apps/orchestrator/src/workflows/post-workflows/direct.page.reel.v1.ts",
    }
    files.update(
        f"downstream/{name}"
        for name in (
            "README.md",
            "direct.test.cjs",
            "compiler/update.cjs",
            "Dockerfile.update",
            "update.py",
        )
    )
    if set(git("diff", "--name-only", PARENT, revision).decode().splitlines()) != files:
        sys.exit("Different change set. Use the full build instead.")
    parent = f"postiz-direct:local-{PARENT[:12]}"
    image = subprocess.check_output(
        [
            "docker",
            "image",
            "inspect",
            "--format",
            '{{.Id}} {{.Architecture}} {{index .Config.Labels "org.opencontainers.image.revision"}}',
            parent,
        ],
        text=True,
        timeout=20,
    ).strip()
    if not re.fullmatch("sha256:[0-9a-f]{64} arm64 " + PARENT, image):
        sys.exit("Missing reviewed ARM64 parent")
    if len(sys.argv) != 2 or image.split()[0] != sys.argv[1]:
        sys.exit("Pass the exact previously qualified local image ID")
    source = hashlib.sha256(
        git("archive", "--format=tar.gz", "--prefix=postiz/", PARENT)
    ).hexdigest()
    archive, digest = context(revision)
    tag = f"postiz-direct:local-{revision[:12]}"
    print(
        json.dumps(
            {
                "source": revision,
                "tag": tag,
                "corresponding_source": digest,
                "patch": hashlib.sha256(
                    git("diff", "--binary", "--full-index", BASE, revision)
                ).hexdigest(),
            }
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
            "--resource=memory=2736m",
            "--resource=memory-swap=2736m",
            "--resource=cpu-quota=100000",
            f"--build-arg=PREVIOUS={parent}",
            f"--build-arg=PREVIOUS_SOURCE={source}",
            f"--build-arg=REVISION={revision}",
            "--file=downstream/Dockerfile.update",
            "--tag",
            tag,
            "-",
        ],
        input=archive,
        cwd=ROOT,
        check=True,
        timeout=420,
    )
    subprocess.run(
        ["docker", "image", "inspect", "--format", "{{.Id}} {{.Architecture}}", tag],
        check=True,
        timeout=30,
    )


if __name__ == "__main__":
    main()
