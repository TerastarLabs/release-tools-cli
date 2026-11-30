# Repository guidance

The CLI is TypeScript under `src/` and runs on Bun 1.4.5 or newer. Tests live in
`test/`. Keep credentials and organization-specific account records out of this
public repository. App repositories install a versioned package; they must not
fetch or patch individual runtime files.

Run `bun run typecheck`, `bun test`, and `bun run build`. Pack the npm artifact and
run `bun scripts/package-smoke.ts <tarball>` before publishing. Runtime SDKs are
bundled; consumers must not install a separate dependency tree. CI uses Crow.
