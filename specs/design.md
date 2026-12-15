# Release Tools CLI design

The app repository supplies the workflow, source commit and platform identity. The CLI owns the shared channel rules and store checks so the same release decision applies across apps. A GitHub deployment records the chosen SHA. Rechecking eligibility before upload narrows the interval in which a label or head change can invalidate that decision.

Before creating an Alpha deployment, `deploy alpha` checks GitHub for an existing Alpha deployment in the same repository at the same SHA. It skips any previous request, including a failed one. Retry the downstream job to recover. Concurrent requests can race because lookup and creation are separate operations.

Apple archive verification ties the bundle, version and symbols to the build. Retained manifests let operators assign an accepted build after an interruption without building it again. Google Play and Firebase each validate their own app identity and tester audience. The [runtime compatibility record](../docs/behavior-parity.md) maps the contract to tests.

Test simulators are leased from a per-Mac pool rather than created per run. Throwaway devices accumulated without bound when callers failed to delete them. A pool reuses devices, so disk use follows the peak number of devices in use at once, not the number of runs. Erasing on release, and again when a lease from a dead or expired holder is reclaimed, gives each holder the isolation that a fresh device would. The pool has no fixed size: it creates a device whenever none is free and relies on `reap` to remove devices left idle, so a burst of parallel jobs costs disk only until the next reap. A lock file serialises pool changes across processes on the Mac.

## Delivery progress

One marked PR comment shows the current GitHub deployment and one row per platform.
The hidden snapshot contains the deployment ID and safe row fields. Newer deployment
IDs replace the table. Pipeline and workflow numbers order retries within a row.
Concurrent writers reread, merge and verify their updates with bounded retries.
GitHub comment edits have no transaction across workflows, so convergence is best effort.
Only a writer that created a duplicate can remove its own duplicate after merging.
Reporting errors never change the distribution result. There is no polling service.

Deployment comment diagnostics distinguish an ineligible update from a failed
request. They use fixed operation names, status codes and narrowly validated
GitHub request IDs and permission names. Raw errors, request URLs, response
bodies and credentials stay out of the log.

## Release selection

The public GitHub release is the trust boundary. Each workflow reads one
`release-tools.sha256` from the latest published release or from a committed
rollback pin. Its filename selects an exact stable tag even if another release
appears during installation. The digest detects mismatched bytes. It does
not protect against compromise of the publisher itself.
