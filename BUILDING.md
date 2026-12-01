# Building and running locally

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

## Develop and verify

```sh
bun install --frozen-lockfile
bun run typecheck
bun test
bun run build
bun run pack:check
```

The tests use local fixtures. The package smoke check installs and exercises the packed CLI. See the [operator guide](OPERATIONS.md) for CI integration and publishing.
