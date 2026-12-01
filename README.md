# Release Tools CLI

Terastar’s app teams use one release tool to send a tested build to the right testers on TestFlight, Google Play, or Firebase. Each app owns its build and store identity. Its CI pins a CLI release so an update to the shared tooling takes effect when the app adopts it.

Alpha follows the head of an explicitly labelled pull request. Beta follows main while no Alpha PR is open. The CLI checks the selected commit again before distribution so a queued upload can detect that its source has changed.

[Release operator guide](OPERATIONS.md) · [Design](specs/design.md) · [Building and running locally](BUILDING.md)
