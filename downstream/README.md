# Direct video upload branch

This branch is an experimental modification of [Postiz v2.30.0](https://github.com/gitroomhq/postiz-app/releases/tag/v2.30.0), dated 2026-12-22 and distributed under the [upstream AGPLv3 license](../LICENSE).
The base commit is `9b382b32ca609d46f46e326489ec336c73aec74f`.

The composer and API can enroll a new, single-video Meta draft using `settings.direct_upload: "v1"`.
Enrollment defaults to off.
The server checks the selected workspace, connection, native account, brand, account type and format against an operator-managed allowlist.
The server assigns a reserved draft ID so removing the setting cannot select the hosted provider on replay.
The scheduling and dispatch checks require an independent approval, the original destination, exact content and a private MP4 snapshot.
New direct Facebook Page Reels use `directPageReelV1` on the existing Postiz queues.
The other formats keep `postWorkflowV113`.
Both use the same Postiz worker activities.
The [read-only inspector](../libraries/nestjs-libraries/src/integrations/social/meta.direct.inspect.ts) checks the Postiz connection against the Graph API before attempting a transfer.
An environment switch alone cannot qualify an account.
An unverified login, missing creation rights or unavailable native disclosure evidence holds the placement.
The existing linked Instagram connection does not prove the Facebook Login for Business configuration or compatibility of its upload grant.
Instagram stays on hold until both can be established.
Facebook Story authorization also requires independently verified unused footage.
Existing jobs keep their original delivery method.

## Public repository boundaries

Only generic code, documentation and synthetic tests belong here.
Keep allowlists, account details, credentials, callbacks, approvals, production configuration, media and diagnostic output outside the checkout.
Never attach a real export to a bug report or a test.
Use a GitHub noreply address for public commits.
Inspect `git diff --cached` before pushing.

## Private inputs

Keep `POSTIZ_DIRECT_V1` unset to disable enrollment.
An operator can configure an array of exact [destination pins](../libraries/nestjs-libraries/src/database/prisma/posts/direct.ts) for an isolated rehearsal.
`POSTIZ_DIRECT_ORIGINS` lists the comma-separated local origins allowed in stored attachment metadata.
Pin exact HTTPS origins or loopback HTTP origins only.
No network fetch uses those URLs.

`POSTIZ_DIRECT_ROOT` points to a dedicated read-only directory mounted in the Linux backend and worker.
Only the independent approval process can install or remove its contents.
For each new draft, it installs a directory named after the server-generated draft ID with a read-only `video.mp4` and a read-only `grant.json`.
The [grant schema](../libraries/nestjs-libraries/src/database/prisma/posts/direct.approval.ts) uses Unix milliseconds and lowercase SHA-256 digests.
The snapshot must be reviewed for container, codec, caption timing, duration and rights before staging.
The worker checks the owner, media key, MP4 header, length, SHA-256, approval and time limits using the same open file it reads.
Removing the mounted grant blocks later authorizations.
The worker does not accept grants, media paths or override credentials from a client.
Inspection uses only fixed Graph API reads with verified HTTPS, bounded responses and redirects disabled.
Do not log request URLs, Graph error messages or authorization headers.
Only the Page portion of a supported linked credential may be used for a Page upload.
Never retry an action with a different credential.

## Ownership and upgrades

The [delivery schema](delivery.prisma) has a separate Prisma client.
The application derives its `postiz_delivery` schema from the existing PostgreSQL connection.
Keep `POSTIZ_DIRECT_LEDGER` disabled until an operator has rehearsed a migration, inventoried existing jobs and frozen submissions for enrollment.
The test runner initializes both schemas in a fresh database and repeats stock schema synchronization after the ownership tests.
It verifies that the original posts and an uncertain booking are still present.
Never synchronize the delivery schema against the public schema.

Enrollment requires the complete independently reconciled set of previous bookings for each native account, including uncertain and hosted placements.
The current rehearsal provides this inventory explicitly using synthetic data.
An incomplete mapping must hold enrollment.
Once enrolled, new unclassified hosted videos for that account are held.
Existing hosted drafts retain their transport, and the database reserves the original, platform, native account and format across edits and reconnects.
Keep the ledger available during a provider pause.
Disable new direct enrollments separately and quarantine outstanding attempts before reverting to a stock worker.

### Finishing an existing hosted campaign

The December 23 compatibility change preserves two narrowly defined operations for previously reviewed hosted bookings during enrollment.
Both default to disabled.
`POSTIZ_DIRECT_HOSTED` is a private JSON object containing an exact HTTPS `origin` and a finite `slots` array.
Each slot binds a hosted Reel `draft`, the ledger `revision`, the scheduled Unix millisecond `at` and an explicit `story` boolean.
`POSTIZ_DIRECT_HOSTED_ROOT` is a separate read-only mount containing only the public staged files.
Keep the independent approval checks in the existing submission helper.
The server checks the staged file locally against the recorded cut without fetching URLs.

An existing draft can acquire its expiring hosted attachment while retaining its settings, caption and slot.
Only an independently approved hosted companion can use the same attachment after a matching confirmed parent and within its original fifteen-minute interval.
The server reserves the companion's own Post ID before creating the calendar entry.
If creation is interrupted, reconcile the outstanding reservation and never resubmit automatically.
This path cannot select a direct parent, enable direct Stories or approve new footage.
Remove the transition configuration and mount when the existing commitments finish.

## Reconcile an interrupted attempt

Use the original calendar entry and its saved revision throughout recovery.
The calendar note identifies a transfer or publication whose outcome is unresolved.
Do not duplicate the draft, clear its marker, replace a grant or attach a public URL to force a retry.

The read-only path calls `DirectAttempt.calendarStep` with `readsOnly` set to `true`.
It may read the platform and record matching evidence locally.
It cannot create a session, send video bytes or publish.
An interrupted start without a session ID stays on hold.
After a transfer, only a provider-confirmed higher offset for that session may permit a later authorized resume.
Once publication intent exists, recovery can only request evidence of that publication.
Conflicting identities, wrong media types or missing evidence leave the existing attempt unresolved.
A committed provider receipt can repair a failed calendar write without a second publication.
Keep unresolved records for operator review.
Provider qualification and the release rollout remain separate gates.

For Facebook Reels, the video's `publish_time` can reflect the upload start.
Require the Page owner's published video, the exact Reel in the Page listing and a single published Page post with the same Reel permalink and video attachment.
Use that Page post's `created_time` as the release time, subject to the original time and rights checks.
Never substitute the video creation time, its last update, the scheduled time or the current clock.
`DirectDelivery.reconcilePageReel` permits receipt reads on an existing queued or errored entry only after a publication intent.
Run it only for the exact authorized, still-staged revision.
It cannot schedule a workflow, start an upload or repeat a publication request.

After the finish request, new direct Page Reel workflows wait 30 seconds for the first confirmation read, then back off to one, two, four, eight and at most fifteen minutes between reads.
The workflow compacts its history using `continueAsNew` under the same workflow ID in confirmation-only mode.
The previous 90-check budget only applies before publication intent on this path.
Rate limits, cancelled decisions and actual rights expiries still apply.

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

The test runner requires Python 3.12, Git, Docker, FFmpeg with libx264 and AAC, and the two locally cached ARM64 image digests in [check.py](check.py).
It uses the official image for dependencies and a disposable PostgreSQL database isolated on loopback.
The runner archives the selected Git tree, so working directory edits and local environment files are excluded.
It refuses changes to the dependency manifest beyond the reviewed Prisma generation step, or a changed lockfile or base TypeScript configuration, until the pins are reviewed.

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

Run `python3 -B downstream/build.py` from a clean, reviewed branch with the digest-pinned ARM64 base image already present.
This loads a local image and prints the source commit, lockfile digest, patch digest, rollback reference and image ID.
No registry push or deployment runs.
The build uses the base image's pinned Node, pnpm, Prisma and dependency installation, regenerates the isolated delivery client and compiles the backend, orchestrator and composer without network access.
The source archive at `/source/postiz.tar.gz` contains the exact tracked files, license, dependency lockfile and build scripts under `postiz/`.
The login screen and calendar link to this archive.
For verification, unpack it in a clean directory and compare it against `git archive --prefix=postiz/` of the revision on the image label.
The commit can also be checked out directly from this fork for rebuilding.

For the Page receipt change only, a small-memory build can reuse its qualified parent.
Check out `7548accb`, run the full build above, verify its source and record its local image ID.
Return to the receipt change, run both offline checks (including `--types`), then run `python3 -B downstream/update.py <parent-image-id>`.
This checks the exact parent and changed paths, compiles the affected modules in both server applications and compares an unchanged control against its original JavaScript.
The composer, public schema, dependencies and workflow code stay unchanged.
Repeat the source download, startup, recovery and workflow replay checks on the new image.

### Reel approval and upload status

An explicit `untilCancelled: true` with `windowEnd: null` permits a single approved Reel at or after `publishAt` until confirmed, withdrawn or constrained by a real rights deadline.
Use `rightsUntil: null` only for rights with no end date.
Existing time-limited decisions remain time-limited and Stories still require an end time.
Operation timeouts and the one-finish rule apply regardless of approval duration.

For a local Page Reel, Meta can report `upload_complete` and the exact received byte count while processing and publishing are both `not_started`.
The [Reels API](https://developers.facebook.com/documentation/video-api/guides/reels-publishing) uses `finish` to close the upload.
For this state require a complete upload, an exact byte count, no reported errors and no prior publication before the finish request.
Only subsequent provider readback can confirm a public Reel.
When Meta throttles a permission check, the pending workflow waits at least three minutes and respects longer provider cooldowns.
The worker still verifies live permissions before any provider write.
There is no automatic second finish or replacement session.

The fork maintainer owns each security upgrade, test run, release record and rollback rehearsal.
Track official releases, prioritize urgent fixes and pause direct dispatch when necessary.
An upstream submission requires a separate human decision, original work meeting the project's contribution policy, the contribution form and the applicable CLA.
Retire downstream delivery code once an official version passes the same approval, transport, evidence and recovery checks and all outstanding jobs have been reconciled.
