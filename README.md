# Release Tools CLI

Terastar’s app teams use one release tool to send a tested build to the right testers on TestFlight, Google Play, or Firebase. Each app owns its build and store identity. Its CI pins a CLI release so an update to the shared tooling takes effect when the app adopts it.

Alpha follows the head of an explicitly labelled pull request. Beta follows main while no Alpha PR is open. The CLI checks the selected commit again before distribution so a queued upload can detect that its source has changed.

## Responsibilities

| Owner | Responsibilities |
| --- | --- |
| CI runner | Provide Node.js 22.12+ and any platform tools the command needs. Resolve credentials through the CI secret provider and pass them into the upload step. Apple archive inspection and export use Xcode command-line tools on macOS. |
| App repository | Choose the toolchain, install project dependencies, test, build, sign, and check artifact provenance. The app controls Gradle tasks, Capacitor sync, Xcode archive settings and build version codes. Pass the resulting APK, AAB, or xcarchive to the CLI. |
| Release Tools | Read release identities and audiences from the app catalogue. Select the source commit, verify store-specific identities and responses, distribute to the selected group or track, and record the release result. Apple commands also verify, retain, and recover supplied archives. `sim` leases clean iOS test simulators from a shared pool on each Mac. |

[Release operator guide](OPERATIONS.md) · [Design](specs/design.md) · [Building and running locally](BUILDING.md)
