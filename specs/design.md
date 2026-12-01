# Release Tools CLI design

The app repository supplies the workflow, source commit and platform identity. The CLI owns the shared channel rules and store checks so the same release decision applies across apps. A GitHub deployment records the chosen SHA. Rechecking eligibility before upload narrows the interval in which a label or head change can invalidate that decision.

Apple archive verification ties the bundle, version and symbols to the build. Retained manifests let operators assign an accepted build after an interruption without building it again. Google Play and Firebase each validate their own app identity and tester audience. The [runtime compatibility record](../docs/behavior-parity.md) maps the contract to tests.
