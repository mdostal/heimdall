# Preparing a standalone release

Run validation locally on an approved build host, without GitHub Actions:

```bash
npm ci --ignore-scripts
npm test
npm run typecheck
npm run pack:release
```

The repository does not currently define a lint command. Check changed shell
and JavaScript scripts with `bash -n scripts/install.sh` and `node --check`.
`pack:release` builds TypeScript and stages a production-only package in
`release/pantheon-heimdall.tgz`, plus `release/install.sh` and `SHA256SUMS`. The archive has no
development dependencies or lifecycle scripts that invoke the compiler.
No command above publishes a package or creates a release.

Validate the actual installer against the staged assets in a clean container:

```bash
docker run --rm \
  -v "$PWD/release:/release:ro" \
  -v "$PWD/scripts/smoke-release.mjs:/smoke-release.mjs:ro" \
  node:24-bookworm node /smoke-release.mjs /release
```

The smoke test hosts the staged installer and archive on loopback, executes
`curl | bash`, installs globally into an isolated prefix, runs `heimdall --help`,
starts the installed service without Pantheon variables, checks denied writes,
adds a lane with the generated token, restarts, and disables that same lane.
It stops its processes and removes its temporary home before returning.
This proves the candidate; it does not prove an unpublished public URL works.

Before publishing, review the archive contents for private account names,
email addresses, host names, credentials, and machine paths. The package
contains compiled service code, CLI binaries, skills, and the license; it does
not bundle repository history, operational docs, or development configuration.

After all checks pass, the owner must approve each public publication. Attach
`pantheon-heimdall.tgz`, `install.sh`, and `SHA256SUMS` to the approved GitHub release; preserve
these asset names because the installer uses `releases/latest/download`.
Publish the matching installer to the documentation site through the owner's
approved process. Verify the public install line again after publication.
Do not publish to npm until separately approved; the intended name is
`pantheon-heimdall`.
