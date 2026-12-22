"""Check a reviewed Postiz tree against a disposable PostgreSQL instance (AGPL-3.0-only)."""

import argparse
import io
import json
import subprocess
import tarfile
from pathlib import Path
from tempfile import TemporaryDirectory
from uuid import uuid4

ROOT = Path(__file__).resolve().parents[1]
BASE = "9b382b32ca609d46f46e326489ec336c73aec74f"
IMAGE = (
    "ghcr.io/gitroomhq/postiz-app:v2.30.0@sha256:"
    "143966e2296d3f0fbd3567d7475a3afb511ea299f5424e49271d3bde6e20e8a3"
)
POSTGRES = (
    "postgres:17.11-bookworm@sha256:"
    "839fbb5a4942a7758dd93e18b42ea5649807491a0545b5eeeb8f0b8bb11857a5"
)
RUN = [
    "docker",
    "run",
    "--rm",
    "--pull=never",
    "--read-only",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    "--cpus=2",
    "--pids-limit=128",
]
DB = "postgresql://postgres@127.0.0.1:5432/postgres"
ENGINE = (
    "/root/.cache/prisma/master/173f8d54f8d52e692c7e27e72a88314ec7aeff60/"
    "linux-arm64-openssl-3.0.x/schema-engine"
)
QUERY = (
    "--env=PRISMA_QUERY_ENGINE_LIBRARY=/app/node_modules/.prisma/client/"
    "libquery_engine-linux-arm64-openssl-3.0.x.so.node"
)
PRISMA = [
    f"--env=PRISMA_SCHEMA_ENGINE_BINARY={ENGINE}",
    QUERY,
    "--env=HOME=/tmp",
    "--env=CHECKPOINT_DISABLE=1",
    "--env=PRISMA_GENERATE_SKIP_AUTOINSTALL=1",
]
SCHEMA = "libraries/nestjs-libraries/src/database/prisma/schema.prisma"
DELIVERY = "downstream/delivery.prisma"
STORE = f"--env=POSTIZ_DELIVERY_DATABASE_URL={DB}?schema=postiz_delivery"


def git(*args: str) -> bytes:
    return subprocess.check_output(["git", *args], cwd=ROOT, timeout=30)


def unpack(data: bytes, fixture: Path) -> None:
    with tarfile.open(fileobj=io.BytesIO(data)) as archive:
        for member in archive:
            if member.isdir():
                continue
            path = Path(member.name)
            if not member.isfile() or path.is_absolute() or ".." in path.parts:
                raise ValueError("Unexpected source path or symlink")
            if path.suffix in {".ts", ".tsx", ".cjs", ".js", ".json", ".prisma", ".css", ".scss"}:
                dst = fixture / path
                dst.parent.mkdir(parents=True, exist_ok=True, mode=0o755)
                with dst.open("xb") as target:
                    target.write(archive.extractfile(member).read())


def generate_client(fixture: Path) -> None:
    # A newer candidate may introduce columns the pinned image doesn't know.
    # Only execute the pinned generator, never a generator selected by the candidate.
    schema = (fixture / SCHEMA).read_text()
    base = git("show", f"{BASE}:{SCHEMA}").decode()
    header = base.split("model Organization {", 1)[0]
    if not schema.startswith(header) or schema.count("generator ") != 1:
        raise ValueError("Review the Prisma generator before updating the test image")
    schema = schema.replace("generator client {", 'generator client {\n  output = "/tmp/client"', 1)
    data = subprocess.check_output(
        [
            *RUN,
            "-i",
            "--network=none",
            "--memory=768m",
            "--tmpfs=/tmp:noexec,nosuid,nodev,size=64m",
            *PRISMA,
            "--entrypoint=bash",
            IMAGE,
            "-ec",
            """
            cat > /tmp/schema.prisma
            ln -s /app/node_modules /tmp/node_modules
            node node_modules/prisma/build/index.js generate --schema=/tmp/schema.prisma >&2
            tar -C /tmp --exclude='*.node' -cf - client
            """,
        ],
        input=schema.encode(),
        timeout=30,
    )
    unpack(data, fixture)


def delivery_client(fixture: Path) -> None:
    text = (fixture / DELIVERY).read_text()
    models = text[text.index("enum Transport {") :]
    if "generator" in models or "datasource" in models:
        raise ValueError("Unexpected delivery schema")
    data = subprocess.check_output(
        [
            *RUN,
            "-i",
            "--network=none",
            "--memory=768m",
            "--tmpfs=/tmp:noexec,nosuid,nodev,size=64m",
            *PRISMA,
            STORE,
            "--entrypoint=bash",
            IMAGE,
            "-ec",
            """
            cat > /tmp/schema.prisma
            ln -s /app/node_modules /tmp/node_modules
            node node_modules/prisma/build/index.js generate --schema=/tmp/schema.prisma >&2
            tar -C /tmp --exclude='*.node' -cf - store
            """,
        ],
        input=(
            'generator client {\n  provider = "prisma-client-js"\n  output = "/tmp/store"\n}\n'
            'datasource db {\n  provider = "postgresql"\n  url = env("POSTIZ_DELIVERY_DATABASE_URL")\n}\n'
            + models
        ).encode(),
        timeout=30,
    )
    unpack(data, fixture)


def prepare(tree: str, fixture: Path) -> None:
    # Test only reviewed Git objects. No home directory, .env, ignored files,
    # developer dependencies, Compose mounts or repository metadata are shared.
    sources = ("apps/backend/src", "apps/frontend/src", "apps/orchestrator/src", "libraries")
    target = git("rev-parse", "--verify", "--end-of-options", f"{tree}^{{tree}}").decode().strip()
    git(
        "diff",
        "--exit-code",
        "--quiet",
        BASE,
        target,
        "--",
        "pnpm-lock.yaml",
        "tsconfig.base.json",
    )
    base = json.loads(git("show", f"{BASE}:package.json"))
    base["scripts"]["postinstall"] += (
        " && pnpm exec prisma generate --schema downstream/delivery.prisma"
    )
    if base != json.loads(git("show", f"{target}:package.json")):
        raise ValueError("Review dependency or build changes before updating the test image")
    changes = git("diff", "--name-only", "--diff-filter=AM", BASE, target, "--", *sources)
    files = [p for p in changes.decode().splitlines() if p.endswith((".ts", ".tsx"))]
    if not any(p.endswith("/posts/direct.ts") for p in files):
        raise ValueError("Expected a downstream source tree")
    data = git(
        "archive", "--format=tar", target, "--", *sources, "downstream/direct.test.cjs", DELIVERY
    )
    unpack(data, fixture)
    generate_client(fixture)
    delivery_client(fixture)
    (fixture / "changed.json").write_text(json.dumps(files))
    fixture.chmod(0o755)
    for entry in fixture.rglob("*"):
        entry.chmod(0o755 if entry.is_dir() else 0o444)
    print(f"Postiz tree {target}, {len(files)} changed TypeScript files", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--tree", default="HEAD", help="Reviewed local commit or merge tree")
    parser.add_argument("--types", action="store_true", help="Check changed TypeScript files only")
    args = parser.parse_args()
    with TemporaryDirectory() as mount:
        fixture = Path(mount).resolve()
        if "," in str(fixture):
            raise ValueError("Invalid temporary mount directory")
        prepare(args.tree, fixture)
        for filename, pattern in (
            []
            if args.types
            else [
                ("synthetic.mp4", "testsrc2=size=540x960:rate=30:duration=4"),
                ("story.mp4", "smptebars=size=540x960:rate=30:duration=4"),
            ]
        ):
            subprocess.run(
                [
                    "ffmpeg",
                    "-nostdin",
                    "-v",
                    "error",
                    "-f",
                    "lavfi",
                    "-i",
                    pattern,
                    "-f",
                    "lavfi",
                    "-i",
                    "sine=frequency=440:sample_rate=48000:duration=4",
                    "-c:v",
                    "libx264",
                    "-threads",
                    "2",
                    "-preset",
                    "veryfast",
                    "-pix_fmt",
                    "yuv420p",
                    "-c:a",
                    "aac",
                    "-movflags",
                    "+faststart",
                    str(fixture / filename),
                ],
                stdin=subprocess.DEVNULL,
                timeout=30,
                check=True,
            )
            (fixture / filename).chmod(0o444)
        bind = f"type=bind,src={fixture},dst=/fixture,readonly"
        test = [
            "--user=65534:65534",
            QUERY,
            STORE,
            "--memory=3300m" if args.types else "--memory=2048m",
            "--tmpfs=/tmp:rw,noexec,nosuid,nodev,size=96m",
            "--mount",
            bind,
            "--entrypoint=node",
            IMAGE,
            "--max-old-space-size=2880" if args.types else "--max-old-space-size=1664",
            "/fixture/downstream/direct.test.cjs",
        ]
        if args.types:
            for group in ("frontend", "server"):
                subprocess.run(
                    [*RUN, "--network=none", f"--env=DATABASE_URL={DB}", *test, "--check", group],
                    check=True,
                    timeout=120,
                )
            return
        # Only the short-lived synthetic DB and test process share this loopback.
        # A closed stdin tears down the server even if a test fails.
        name = f"direct-test-{uuid4().hex}"
        command = [
            *RUN,
            "-i",
            "--network=none",
            f"--name={name}",
            "--memory=384m",
            "--user=postgres",
            "--tmpfs=/var/lib/postgresql/data:rw,nosuid,nodev,noexec,uid=999,gid=999,size=128m",
            "--tmpfs=/tmp:rw,nosuid,nodev,noexec,size=8m",
            "--entrypoint=bash",
            POSTGRES,
            "-ec",
            """
            initdb -A trust --no-sync > /dev/null
            pg_ctl -l /tmp/log -o "-k /tmp -h 127.0.0.1 -c shared_buffers=16MB" -w start
            echo ready
            read -rt 180 || true
            pg_ctl -m fast -w stop
            """,
        ]
        with subprocess.Popen(
            command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True
        ) as db:
            try:
                if not any(line.strip() == "ready" for line in db.stdout):
                    raise RuntimeError("Isolated PostgreSQL did not start")
                runner = [*RUN, f"--network=container:{name}", f"--env=DATABASE_URL={DB}"]

                # Only the stock Prisma CLI needs its image-owned root cache.
                def sync(schema):
                    subprocess.run(
                        [
                            *runner,
                            "--memory=512m",
                            "--tmpfs=/tmp:size=16m",
                            *PRISMA,
                            STORE,
                            "--mount",
                            bind,
                            "--entrypoint=node",
                            IMAGE,
                            "node_modules/prisma/build/index.js",
                            "db",
                            "push",
                            "--skip-generate",
                            f"--schema=/fixture/{schema}",
                        ],
                        check=True,
                        timeout=30,
                    )

                sync(SCHEMA)
                sync(DELIVERY)
                subprocess.run([*runner, *test], check=True, timeout=110)
                # Repeat the stock startup operation and prove the claims survive.
                sync(SCHEMA)
                subprocess.run([*runner, *test, "--recovery"], check=True, timeout=30)
            finally:
                db.stdin.close()
                db.wait(timeout=15)
            if db.returncode:
                raise RuntimeError("Isolated PostgreSQL failed")


if __name__ == "__main__":
    main()
