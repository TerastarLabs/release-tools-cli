# Building and running locally

Use Node.js 22.12 or newer. Apple archive inspection and export also require Xcode on macOS.

## Run a pinned release

```sh
tag=$(gh release view --repo TerastarLabs/release-tools-cli --json tagName --jq .tagName)
npm exec --yes --package "https://github.com/TerastarLabs/release-tools-cli/releases/download/$tag/release-tools-${tag#v}.tgz" -- release-tools --version
```

The tarball is an npm package hosted on the public GitHub release. Installing it
or reading its source requires no credentials. It is not currently published to
the npm registry. The SDKs are bundled at build time from `package-lock.json` and are not
fetched separately when the package is installed.

## Development

```sh
npm ci
npm run typecheck
npm test
npm run build
npm run pack:check
```

Tests exercise the official SDKs under Node against local HTTP fixtures, including signing, streamed upload
bytes, audience restrictions, retry boundaries, archive attribution, recovery,
and credential cleanup. Package smoke tests run outside the source tree without
registry access or credentials.

See the [operator guide](OPERATIONS.md) for CI integration and publishing.
