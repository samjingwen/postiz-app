# Direct video upload branch

This branch is an experimental modification of [Postiz v2.30.0](https://github.com/gitroomhq/postiz-app/releases/tag/v2.30.0), dated 2026-12-22 and distributed under the [upstream AGPLv3 license](../LICENSE).
The base commit is `9b382b32ca609d46f46e326489ec336c73aec74f`.

The composer and API can enroll a new, single-video Meta draft using `settings.direct_upload: "v1"`.
Enrollment defaults to off.
The server checks the selected workspace, connection, native account, brand, account type and format against an operator-managed allowlist.
The server assigns a reserved draft ID so removing the setting cannot select the hosted provider on replay.
Direct scheduling and provider writes remain blocked in this version.
Existing jobs keep their original delivery method.

## Public repository boundaries

Only generic code, documentation and synthetic tests belong here.
Keep allowlists, account details, credentials, callbacks, approvals, production configuration, media and diagnostic output outside the checkout.
Never attach a real export to a bug report or a test.
Use a GitHub noreply address for public commits.
Inspect `git diff --cached` before pushing.

## Updating the fork

`origin` is the fork.
`upstream` is the official project.
Keep `main` a fast-forward mirror and put feature changes on `downstream/direct-upload`.
Do not rewrite a published branch, push upstream or use a release tag for a test.

For a fresh clone, configure the upstream remote once:

```sh
git remote add --no-tags -t main upstream https://github.com/gitroomhq/postiz-app.git
git remote set-url --push upstream disabled://upstream
git config --local remote.pushDefault origin
git config --local pull.ff only
git fetch upstream
git switch downstream/direct-upload
```

Fetch and inspect an update without changing the feature branch:

```sh
git fetch upstream
git log --oneline HEAD..upstream/main
git diff --stat HEAD...upstream/main
git merge-tree --write-tree HEAD upstream/main
```

Review changes to dependencies, build scripts, schema, provider settings, post edits, scheduling and worker retry behavior.
If the merge is clean, Git prints a tree ID.
After reviewing the code, test that tree using `--tree` below.
If Git reports conflicts, resolve them on a separate integration branch and review the result.
Keep frozen Temporal workflows intact.

For a release, verify the chosen upstream tag and its commit, then create an integration branch from the downstream branch and merge that exact commit there.
For an urgent targeted fix, use `git cherry-pick -x` on the integration branch and record the upstream commit.
Review upstream changes even when Git accepts the merge.
Update the test image and dependency pins for the chosen release.
Rebuild all three applications, regenerate Prisma, test the schema and replay histories before promoting a release.
Fast-forward the downstream branch only after review.
Deployment is a separate operation.

## Offline checks

The test runner requires Python 3.12, Git, Docker and the two locally cached ARM64 image digests in [check.py](check.py).
It uses the official image for dependencies and a disposable PostgreSQL database isolated on loopback.
The runner archives the selected Git tree, so working directory edits and local environment files are excluded.
It refuses a changed package manifest, lockfile or base TypeScript configuration until the pins are reviewed.

```sh
python3 -IB downstream/check.py
python3 -IB downstream/check.py --types
```

Both commands accept `--tree <reviewed-tree-id>` to rehearse a merge.
The integration tests call the real controller, service, Prisma and activity methods and mount the composer control in a simulated DOM.
They use synthetic identities and exercise no live platform, OAuth, Temporal server or production queue.
These checks do not certify a production build.

## Distribution

Retain upstream notices and date downstream modifications.
Before providing network access to a modified build, prominently offer its users the complete corresponding source for that exact build, including the build and installation scripts, at no charge.
Keep a record of the source commit, image digest, tested rollback image and outstanding jobs for each release.
Follow [upstream contribution rules](../CONTRIBUTING.md) for any separate proposal to upstream.
