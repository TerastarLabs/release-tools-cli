# Release Tools CLI

A TypeScript CLI running on Bun for Alpha/Beta deployments, TestFlight, Google
Play closed tracks, and Firebase App Distribution. The versioned npm tarball
contains the CLI and its bundled runtime SDKs. No Python, wheel, virtualenv, or
runtime script downloads are required by this CLI.

Requires Bun 1.4.5+. Native operations also require their platform toolchains:
Xcode on macOS, or an Android SDK runner with Java 21. Product-specific validation
commands can have additional dependencies declared by the application.

## Run a pinned release

```sh
tag=$(gh release view --repo TerastarLabs/release-tools-cli --json tagName --jq .tagName)
bunx --bun --package "https://github.com/TerastarLabs/release-tools-cli/releases/download/$tag/release-tools-${tag#v}.tgz" release-tools --version
```

The tarball is an npm package hosted on the public GitHub release. Installing it
or reading its source requires no credentials. It is not currently published to
the npm registry. The SDKs are bundled at build time from `bun.lock` and are not
fetched separately when the package is installed.

For CI, each app keeps a standard `tools/release/package.json` and `bun.lock` with
the package URL and resolved integrity hash. Install with
`bun install --frozen-lockfile --cwd tools/release`, then invoke
`tools/release/node_modules/.bin/release-tools`. Updating those manifests and locks
adopts a new release. There are no per-app release downloader scripts.

## Commands

```sh
release-tools deploy alpha
release-tools deploy beta
release-tools apple version --project App.xcodeproj
release-tools apple verify --archive build/App.xcarchive
release-tools apple upload --archive build/App.xcarchive
release-tools apple recover
release-tools apple inspect
release-tools play upload
release-tools firebase upload
release-tools android setup
release-tools android check
```

`android setup` prepares an existing Linux x64 SDK runner with Node and the
Bitwarden CLI. It requires root access. `android check` builds a debug APK and
checks release-bundle signing with an ephemeral test key.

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
The `play` section holds closed tracks and approved Google Groups.
The Firebase uploader reads `firebase.projectId` (Firebase project ID) and
`firebase.appId` (Firebase App ID for the Android registration). It looks up
the registration in that project before building the APK. Set both fields when
upgrading from 0.3, which read the app ID from the environment.

Use `apple inspect --config <path>` for another config. Explicit legacy JSON configs and
repositories still using `apple/app.json` or `play/app.json` remain supported.
External TestFlight distribution requires an external group named `Testers`.
Internal distribution uses the channel name. TestFlight notes use tester instructions
in the associated PR, a descriptive PR title, or the generic update message.
Google's default `beta` track is open
testing and is rejected.
Google Play and Firebase use their official typed Google API clients. Apple uses
App Store Connect REST endpoints with ES256 JWT authentication.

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

Package installation and source reading are anonymous. Runtime source/store
operations still require application credentials:

- GitHub: `GH_TOKEN`, or Bitwarden through `BWS_ACCESS_TOKEN`. The CLI selects
  `GH_TOKEN_<OWNER>` (uppercase, punctuation replaced with underscores), then
  `GH_TOKEN`. Deployment producers require source/PR read and deployments write.
- Apple: Bitwarden supplies `APPLE_TEAM_ID`, `ASC_KEY_ID`, `ASC_ISSUER_ID`, and
  `ASC_PRIVATE_KEY`. Archive verification and version calculation do not load secrets.
- Google Play: Bitwarden supplies `PLAY_PUBLISHER_JSON` (service-account JSON),
  `PLAY_<APP_REPOSITORY_NAME>_KEYSTORE` (base64), and
  `PLAY_<APP_REPOSITORY_NAME>_PASSWORD`. Upload key alias is `upload`.
- Firebase: `FIREBASE_SERVICE_ACCOUNT` (service-account JSON),
  and `ANDROID_DEBUG_KEYSTORE_BASE64`. Use a persistent debug keystore with alias
  `androiddebugkey` and password `android` for tester updates. Provision group
  aliases `alpha` and `beta` and Firebase App Distribution Admin permission.

Service-account authentication stays in memory. Temporary signing keys are
private and removed on normal completion, errors, and handled termination.
Never commit credentials or include them in release/build artifacts.

## Versions, provenance, and recovery

Apple's build number is the Crow pipeline number plus 100. Marketing versions
use the Xcode project major and `<major>.<build // 1000>.<build % 1000>`: build
`1001` on major `1` is `1.1.1 (1001)`. The full build number still identifies
uploads and tester assignments. Archive verification checks SHA, bundle/build/
marketing identity, and UUID-matched symbols before export.

Apple manifests and archives are retained under
`~/crow-artifacts/apple/<repository>/<build>/` (or `APPLE_DIAGNOSTICS_ROOT`).
Numeric directories older than 120 days are pruned; insufficient free space
stops upload. `apple recover` uses `DISTRIBUTE_BUILD` and its retained manifest;
it never builds or reuploads. Existing uploads keep their original versions.

Play/Firebase version codes use the Crow pipeline number plus 1000. Play checks
package, bundled web bytes, hash, source, closed track, and approved audiences.
An ambiguous commit is never automatically retried. Firebase uploads a tester
APK, polls processing, checks returned app identity, and distributes only to the
selected group. Store uploads remain independent.

## Publishing

Each main commit that passes both Crow push checks (Linux and macOS) gets a
GitHub release. The publisher takes the next patch after the highest stable
version tag, stamps the package in its build checkout, and smoke-tests the exact
archive it uploads. The repository keeps a development version. App repositories
pin the published tarball and its integrity in their lockfiles.

To retry an interrupted publication, rerun the GitHub Actions release job or
dispatch it with the main commit SHA. A retry reuses that commit’s tag.

## Development

```sh
bun install --frozen-lockfile
bun run typecheck
bun test
bun run build
bun run pack:check
```

Tests preserve the Python release's behavioral contract and exercise the official
SDKs under Bun against local HTTP fixtures, including signing, streamed upload
bytes, audience restrictions, retry boundaries, archive attribution, recovery,
and credential cleanup. Package smoke tests run outside the source tree without
registry access or credentials. Real store uploads require provisioned accounts
and native toolchains. Internal rollout/account history remains private in the
legacy repository. Earlier release artifacts remain available at their tags.
