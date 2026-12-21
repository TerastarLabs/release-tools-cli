# Release operator guide

Copy [the installer](scripts/install-release.sh) to `tools/release/install.sh`.
Run `bash tools/release/install.sh` before credentials are loaded, then use
`tools/release/node_modules/.bin/release-tools` throughout the workflow.
The installer needs Bash, curl, shasum, Node and npm. It downloads the latest
published checksum once, fetches the named versioned tarball, checks SHA-256
and installs offline with lifecycle scripts disabled. Logs show the version.
An unavailable or invalid release stops the build.

To roll back, commit the chosen release's `release-tools.sha256` under
`tools/release/`. For a release predating that asset, use the SHA-256 digest
from GitHub's release page followed by two spaces and the versioned filename.
Delete the file to resume tracking the latest release. A pin never falls back
to latest.

## Commands

```sh
release-tools deploy alpha
release-tools deploy beta
release-tools apple version --project App.xcodeproj
release-tools apple verify --archive build/App.xcarchive
release-tools apple upload --archive build/App.xcarchive
release-tools apple verify --package build/App.pkg
release-tools apple upload --package build/App.pkg
release-tools apple recover
release-tools apple inspect
release-tools play upload --artifact build/game.aab
release-tools firebase upload --artifact build/game.apk
release-tools sim run --device "iPhone 17" -- <test command>
release-tools sim acquire|release|status|reap
```

## App configuration and routing

Applications retain their Crow workflows, native projects, and product-specific
configuration in root `app.yaml` (`app.yml` is also accepted). Existing catalogue
fields stay canonical: `appStore.name`, `appStore.bundle`, `appStore.appId`, and
`playStore.package`. Crow supplies the GitHub repository in `CI_REPO`.
Crow workflows select the Xcode project and scheme, check out and verify the deployment SHA,
run application tests, and archive the prepared application. The Apple version command returns
JSON fields `buildNumber` and `marketingVersion`. Stamp both into the archive and pass
`MARKETING_VERSION` to verify and upload. Both commands check the archive against the
pipeline build number, bundle identity and checked-out SHA before accepting it.
For a signed Mac App Store installer, pass `--package` instead of `--archive`.
Build and sign in the app repository. Stamp `CI_PIPELINE_NUMBER` into the
app's `CFBundleVersion` and supply the intended `MARKETING_VERSION` to both
commands. Verification checks the installer signature, expands the payload
without installing it, verifies the single outer app's code signature and
checks its bundle, versions and checkout SHA. Upload validates the installer
with Xcode's altool and rechecks the release candidate before submitting it.
Both formats use the same TestFlight groups, progress and recovery.

The `play` section holds closed tracks and approved Google Groups.
The Firebase uploader reads `firebase.projectId` (Firebase project ID) and
`firebase.appId` (Firebase App ID for the Android registration). It looks up
the registration in that project before upload. Set both fields when
upgrading from 0.3, which read the app ID from the environment.

Use `apple inspect --config <path>` for another config. Explicit legacy JSON configs and
repositories still using `apple/app.json` or `play/app.json` remain supported.
Beta TestFlight builds go to both the internal `Beta` group and the external
`Testers` group, including submission for beta review when required. Alpha builds
go only to the internal `Alpha` group. TestFlight notes use tester instructions
in the associated PR, a descriptive PR title, or the generic update message.
Google's default `beta` track is open
testing and is rejected.
Google Play and Firebase use their official typed Google API clients. Apple uses
App Store Connect REST endpoints with ES256 JWT authentication.

Before creating an Alpha deployment, `deploy alpha` checks GitHub for an existing Alpha deployment in the same repository at the same SHA. It skips any previous request, including a failed one. Retry the downstream job to recover. Concurrent requests can race because lookup and creation are separate operations.

`deploy alpha` selects the exact current head of an open same-repository PR
carrying the exact `alpha` label. `deploy beta` selects current main on a push
only when no open PR carries `alpha`, including drafts and forks. Removing the
last label does not release Beta until another main push. Upload workflows
consume `deployment` events for environments `alpha` and `beta`; configure the
Crow webhook accordingly.

Deployment requests pin a SHA, disable auto-merge, and do not wait for status
contexts. Every upload path rechecks the live source before distribution. Label
changes and stale heads invalidate queued candidates. The source check and store
publication cannot be made atomic across services.

## Credentials

The caller supplies environment variables for the selected command. For example, an app using Bitwarden can invoke its secret client in CI and pass the selected values to the upload process.

| Operation | Environment |
| --- | --- |
| GitHub deployment selection and creation | `GH_TOKEN` with contents and pull request read, plus deployments write for creation |
| TestFlight upload and recovery | `GH_TOKEN`, `APPLE_TEAM_ID`, `ASC_KEY_ID`, `ASC_ISSUER_ID`, `ASC_PRIVATE_KEY` |
| Google Play upload | `GH_TOKEN`, `PLAY_PUBLISHER_JSON`, `VERSION_CODE` matching the supplied signed AAB |
| Firebase upload | `GH_TOKEN`, `FIREBASE_SERVICE_ACCOUNT` with App Distribution Admin access |

Signing keystores belong to the Android build step. Firebase needs `alpha`, `beta`,
and `testers` group aliases provisioned in the target project.

## Versions, provenance, and recovery

Apple's build number is the Crow deployment pipeline number. The version,
verification and upload commands all use the same positive integer. Xcode project marketing
versions use the project major, the number of hundreds and the remainder.
For example, pipelines 999 and 1000 on major 1 produce `1.9.99 (999)` and
`1.10.0 (1000)`. Both upload and recovery match the Apple app, platform,
marketing version and build number. A build number can repeat across platforms
or overlap a release made under the old numbering scheme.

Archive verification checks SHA, bundle, version, build and UUID-matched symbols.
The runner retains archives or signed installers and their manifests under
`~/crow-artifacts/apple/<repository>/<build>/<commit>/` (or
`APPLE_DIAGNOSTICS_ROOT`). Numeric build directories older than 120 days are
pruned. Insufficient free space stops upload. For `apple recover`, supply the
original Apple build number in `DISTRIBUTE_BUILD`. Recovery also reads previous
manifests stored directly under `<build>/` and uses their recorded version.
It never builds or reuploads.

The app stamps its Android version code before signing. Play checks the returned
version code and bundle digest, source, closed track, and approved audiences.
An ambiguous commit is never automatically retried. Firebase uploads a tester
APK, polls processing, checks returned app identity, and distributes Alpha to
`alpha` and Beta to both `beta` and `testers`. Provision those Firebase group
aliases before adopting this version. Store uploads remain independent.

## Publishing

Each main commit that passes both Crow push checks (Linux and macOS) gets a
GitHub release. The publisher takes the next patch after the highest stable
version tag, stamps the package in its build checkout, and smoke-tests the exact
archive it uploads. The repository keeps a development version. The publisher uploads
the versioned tarball and its `release-tools.sha256` together before publishing.

To retry an interrupted publication, rerun the GitHub Actions release job or
dispatch it with the main commit SHA. A retry reuses that commit’s tag.

## Test simulators

`release-tools sim` leases iOS simulators from a shared pool on the Mac it runs on, so
parallel CI jobs and agents each get a clean device without creating one per run.

```sh
# Lease, run, then erase and return the device, whatever the command's outcome.
release-tools sim run --device "iPhone 17" -- \
  sh -c 'xcodebuild test -scheme App -destination "id=$RELEASE_TOOLS_SIM_UDID"'

# Long sessions: hold a device until released or the hold expires (default 2h).
release-tools sim acquire --device "iPhone 17" --hold 4h   # prints {"udid":…}
release-tools sim release <udid>

release-tools sim status                # devices, leases and holders
release-tools sim reap --idle 7d        # run daily: shrink the pool
```

- **The pool grows on demand.** If no free device matches the device type and iOS runtime,
  a new one is created (`rt-pool iPhone 17 #N`). There is no fixed size.
- **Clean on every lease.** Release shuts the device down and runs `simctl erase`. A lease
  whose holder exited or whose hold expired is reclaimed, and the device is erased before
  it is handed out again.
- **`reap` shrinks the pool.** It deletes free devices unused for longer than `--idle`
  (default 7d), devices whose runtime Xcode no longer has, and records of devices
  deleted by hand. Schedule it daily on each Mac that runs simulators.
- **`--device`** takes a device type name or identifier; it falls back to
  `RELEASE_TOOLS_SIM_DEVICE`. `--runtime` accepts `27.2`, `iOS 27.2` or a runtime
  identifier and defaults to the newest iOS runtime that supports the device.
- **`acquire --pid <pid>`** ties a lease to a long-lived process so it is reclaimed as soon
  as that process exits. Without it, only the hold time bounds the lease. `sim run` ties
  its lease to itself.
- Pool devices live in Xcode's default device set, because `xcodebuild` cannot target devices
  in a custom set. Pool state and its lock live in
  `~/Library/Application Support/release-tools/simulators` (override with
  `RELEASE_TOOLS_SIM_HOME`). Do not create test simulators with `simctl create`; lease them.

## Deployment comments

Run the producer and all consumers with the same GitHub user token. In addition
to release permissions, grant Issues write or Pull requests write for PR comments.
The CLI identifies its comments by authenticated user ID and a hidden marker.
Reporting is best effort. A warning about comments does not change release success.
Look for `Deployment comment` on stderr in the producer or upload step. A skipped
update explains which input or eligibility check stopped it. A failed request
names the phase and GitHub operation, for example `(building) — POST new PR comment
failed — HTTP 403`. Check the specific operation before changing permissions.
When available, the log includes GitHub's request ID and accepted repository
permissions. Those describe what the endpoint accepts, not the token's grants.
A rate limit, timeout or unsuccessful verification can leave the comment stale.
Do not rerun a successful upload just to refresh a comment.

- `deploy alpha` and `deploy beta` start the comment after deployment creation.
  Rows follow the app's `.crow/testflight.yaml`, `.crow/firebase.yaml` and
  `.crow/google-play.yaml` files.
- In each deployment workflow run `release-tools deploy building` after installing
  the CLI, before building. Run `release-tools deploy failed` in a deployment-only
  failure step, including for builds that fail before upload. Both need only the
  GitHub credential. Keep the failure step independent of app dependencies.
- The normal upload commands report upload, processing and service confirmation.
  Firebase links open the tester release for users with access. TestFlight links
  open App Store Connect. A committed Play release can still await store review.
- Crow supplies `CI_PIPELINE_FORGE_URL` (the GitHub deployment API URL), the
  deployment target, commit SHA, pipeline URL and workflow number. Alpha uses the
  deployment payload's `pr_number` and checks the current labelled PR head.
  Beta requires an exact merge commit on main. An unassociated push gets no comment.
- Each time is UTC with elapsed time from the GitHub deployment request.
  Rerun failures in Crow. Cancellation, runner loss, permission errors or a
  missing CLI can leave the last reported state visible. Follow the workflow link
  to verify it. Manual recovery does not rewrite the original pipeline's result.
