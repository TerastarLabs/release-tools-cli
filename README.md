# Release Tools CLI

Terastar’s app teams use one release tool to send a tested build to the right testers on TestFlight, Google Play, or Firebase. Each app owns its build and store identity. CI installs the latest published CLI at the start of a workflow. An app can pin an exact release for rollback.

Alpha follows the head of an explicitly labelled pull request. Beta follows main while no Alpha PR is open. The CLI checks the selected commit again before distribution so a queued upload can detect that its source has changed.

## Responsibilities

| Owner | Responsibilities |
| --- | --- |
| CI runner | Provide Node.js 22.12+ and any platform tools the command needs. Resolve credentials through the CI secret provider and pass them into the upload step. Apple archive inspection and export use Xcode command-line tools on macOS. |
| App repository | Choose the toolchain, install project dependencies, test, build, sign, and check artifact provenance. The app controls Gradle tasks, Capacitor sync, Xcode archive settings and build version codes. Pass the resulting APK, AAB, xcarchive or signed Mac pkg to the CLI. |
| Release Tools | Read release identities and audiences from the app catalogue. Select the source commit, verify store-specific identities and responses, distribute to the selected group or track, and record the release result. Apple commands also verify, retain, and recover supplied archives and installers. `sim` leases clean iOS test simulators from a shared pool on each Mac. |

[Release operator guide](OPERATIONS.md) · [Design](specs/design.md) · [Building and running locally](BUILDING.md)
