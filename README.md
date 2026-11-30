# Release Tools CLI

A versioned CLI for Alpha/Beta deployments, TestFlight, Google Play closed tracks,
and Firebase App Distribution. Each installation contains the complete runtime;
commands never fetch or patch another copy of the release scripts.

Requires Python 3.10+. Native operations also require their platform toolchains:
Xcode on macOS, or an Android SDK runner with Java 21 for Android builds.

## Install

Install a release wheel with pip or another Python package manager. The public
source and release artifacts require no GitHub token.

```sh
python3 -m venv .release-tools
.release-tools/bin/pip install -r requirements-release.txt
.release-tools/bin/release-tools --version
```

Each application's `requirements-release.txt` pins the public wheel URL and its
SHA-256 hash. Dependencies are installed by the package manager. Keep the virtual
environment out of git. Upgrade the requirements pin to adopt a new CLI release.

## Commands

```sh
release-tools deploy alpha
release-tools deploy beta
release-tools apple upload
release-tools apple recover
release-tools apple inspect
release-tools apple native-validate
release-tools apple simulator-smoke
release-tools play upload
release-tools firebase upload
release-tools android setup
release-tools android check
```

`android setup` prepares an existing Linux SDK runner with Node and the Bitwarden
CLI. It requires root access and downloads those external tools; other commands
use the runtime already installed in this package. `android check` builds a debug
APK and verifies release-bundle signing with an ephemeral test key.

## App configuration

Applications retain their Crow workflows, native projects, and product-specific
configuration. `apple/app.json` records the project, scheme, platform, bundle and
store identities, groups, and preparation commands. Use `apple --config` to select
a different path. `play/app.json` records the repository, Android package, two
closed track names, and approved Google Groups. Google Play's default `beta`
track is open testing and is deliberately rejected as a closed Beta track.

A preparation command can call `release-tools apple simulator-smoke`; there is
no generated tools directory or source patching step.

## Deployment contract

`deploy alpha` creates a GitHub `alpha` deployment for the exact current head of
an open same-repository PR carrying the exact `alpha` label. Label changes and
updates to that PR can trigger it. `deploy beta` creates a `beta` deployment on a
push to current main only when no open PR carries `alpha`, including drafts and
fork PRs. Removing the last label does not release Beta until another main push.

The workflows consume `deployment` events for environments `alpha` and `beta`.
GitHub deployments pin an immutable SHA, disable auto-merge, and do not wait for
status contexts. The repository's Crow webhook must subscribe to deployments.
All upload paths query the same live selector again before distribution; label
changes and stale source heads invalidate a queued candidate. GitHub and the
stores cannot make the label check and publication atomic.

## Credentials

Installing and reading the public package need no credentials. Release operations
still require credentials for the application's private source and target stores.

- GitHub: `GH_TOKEN`, or `bws_access_token` exposed as `BWS_ACCESS_TOKEN` to load
  `GH_TOKEN_<OWNER>` (uppercased, punctuation replaced with underscores) or
  `GH_TOKEN` from Bitwarden. Deployment producers need deployments write and
  source/PR read permissions.
- Apple: Bitwarden supplies `APPLE_TEAM_ID`, `ASC_KEY_ID`, `ASC_ISSUER_ID`, and
  `ASC_PRIVATE_KEY`. The configured identities and tester groups are checked
  before upload. Native validation and simulator-smoke commands load no secrets.
- Google Play: Bitwarden supplies `PLAY_PUBLISHER_JSON`,
  `PLAY_<APP_REPOSITORY_NAME>_KEYSTORE` (base64), and
  `PLAY_<APP_REPOSITORY_NAME>_PASSWORD`; the upload alias is `upload`.
- Firebase: `FIREBASE_APP_ID`, `FIREBASE_SERVICE_ACCOUNT` (JSON), and
  `ANDROID_DEBUG_KEYSTORE_BASE64`. Use a persistent debug keystore with alias
  `androiddebugkey` and password `android` for installable tester updates. Create
  Firebase group aliases `alpha` and `beta` and grant the service account Firebase
  App Distribution Admin access.

Temporary credential files are removed on exit. Never put credentials in app
configuration, requirements files, release assets, or build artifacts.

## Versions, archives, and recovery

Apple's build number is the Crow pipeline number plus 100. The marketing version
keeps the numeric major from the Xcode project and uses
`<major>.<build // 1000>.<build % 1000>`: build `1001` on major `1` is
`1.1.1 (1001)`. Both iOS and macOS archives receive the calculated version.
Verification checks source SHA, bundle/build/marketing identity, and UUID-matched
symbols before export. Existing uploads retain their original versions.

Apple archives and manifests are retained under
`~/crow-artifacts/apple/<repository>/<build>/`; numeric build directories older
than 120 days are pruned, and insufficient space stops upload. `apple recover`
uses `DISTRIBUTE_BUILD` and the retained manifest to assign an accepted upload;
it never builds or uploads another archive. For recovery on another Mac, move
the retained artifacts from the original runner first.

Play and Firebase version codes use the Crow pipeline number plus 1000. Play
verifies bundle identity, packaged web bytes, configured audiences, source, and
hash before committing an edit. Firebase distributes a signed debug APK to the
selected tester group. Store uploads remain independent of each other.

## Development

```sh
python3 -m unittest discover -s tests -t . -v
for script in release_tools/_runtime/*.sh; do bash -n "$script"; done
python3 -m pip wheel --no-deps . --wheel-dir dist
```

Tests cover live routing, API boundaries, credential isolation, version boundaries,
archive checks, recovery, and mocked native uploads. Full native builds and store
uploads require the external toolchains and provisioned app credentials. CI runs
on Crow. Internal account audits and rollout history are kept separately from
this public source repository.
