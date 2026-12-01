# Repository guidance

The CLI is TypeScript under `src/` and runs on Node.js 22.12 or newer. Tests live in
`test/`. Keep credentials and organization-specific account records out of this
public repository. App repositories install a versioned package; they must not
fetch or patch individual runtime files.

Run `npm run typecheck`, `npm test`, and `npm run build`. Run `npm run pack:check` before publishing. Runtime SDKs are
bundled; consumers must not install a separate dependency tree. CI uses Crow.
