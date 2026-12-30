# npm releases

The repository publishes through GitHub Actions using npm Trusted Publishing
(OIDC). No npm access token is required. Configure the trusted publisher on
the boxes-mcp package in npmjs.com:

- Provider: GitHub Actions
- Organization or user: EF-Code
- Repository: boxes-mcp
- Workflow filename: publish.yml
- Environment: leave blank
- Permission: allow publishing (not stage-only, if automatic releases are desired).

Use the GitHub Actions **Publish to npm** workflow on main to rehearse or
release a specific version. The version input must equal package.json.
The publish checkbox defaults to off, so rehearsals never send anything to npm.
To publish, select the checkbox after reviewing the release.

For future releases, update package.json and the lockfile together, merge the
changes into main, and push a matching stable version tag (e.g. v2.1.1).
The workflow will reject a mismatched version or a tag outside main history.

The build job audits, compiles and tests the package and native helper,
then uploads the tested tarball. The separate publish job has the OIDC
permission, verifies the tarball checksum, refuses to overwrite an existing
version, publishes without running package lifecycle scripts, and validates
the npm registry's reported integrity. GitHub Actions and npm package
provenance provide a record of the source and build.

If publication reports an authentication error, check the trusted publisher
configuration on npm against the values above:

https://docs.npmjs.com/trusted-publishers/
