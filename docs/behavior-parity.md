# Runtime migration contract

The v0.1.0 Python runtime remains available in its release tag and wheel. The
v0.2.0 runtime is TypeScript/Bun. App configuration and CLI command names stay
compatible. Development tests use fixtures, not live store uploads.

| Previous coverage | Bun coverage |
| --- | --- |
| `test_apple_tools`: API boundaries, bundle/build identity, dSYM attribution | `apple.test.ts`, `native.test.ts` |
| `test_crow`: selected checkout, no-candidate skip, recovery without upload, retired command rejection | `deployment.test.ts`, `native.test.ts`, `core.test.ts` |
| `test_deployment`: labels, main, current SHA, pagination, targets, producer payloads, changed-source guard | `deployment.test.ts` |
| `test_marketing_version`: boundaries, invalid inputs, archive marketing check, iOS/macOS build settings and temporary key cleanup | `native.test.ts`, `core.test.ts`, package smoke test |
| `test_play_release`: closed audiences/tracks, provenance, identity, first-app draft handling, no uncertain retry, inspection | `play.test.ts` |
| `test_play_secrets`: selected credential scope, duplicates/missing values, file permissions and cleanup | `core.test.ts` |
| `test_release`: team/app/groups, readiness, compliance, assignment, retry-safe recovery | `apple.test.ts` |
| `test_cli`: dispatch, custom config, errors, credential-free validation | `core.test.ts`, package smoke test |
| `test_firebase`: channel groups, build/distribution ordering, credential cleanup | `firebase.test.ts`, `core.test.ts` |

Additional SDK tests execute Google's official TypeScript clients on Bun against
local HTTP fixtures. They verify service-account RSA signing, authenticated raw
uploads, exact byte streams, tester-group payloads, and single-attempt commits.
The same SDK checks also pass after bundling dependencies.

The package smoke test installs the npm tarball into an isolated cache with
registry access disabled. It checks CLI startup, native validation, nested CLI
preparation, and temporary signing-key cleanup on SIGTERM. Native build tools
are fixtures in this check; real native builds require the application runners.
