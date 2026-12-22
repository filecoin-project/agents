/**
 * Print a GitHub dependency snapshot for every npm version in bun.lock,
 * including transitive dependencies and packages for other platforms.
 *
 * @see https://docs.github.com/en/rest/dependency-graph/dependency-submission
 */
const [, , sha, ref, runId] = Bun.argv
if (!sha || !ref || !runId) {
  throw new Error(
    'Usage: bun scripts/dependency-snapshot.ts <sha> <ref> <run-id>'
  )
}

const { packages }: { packages: Record<string, [string, ...unknown[]]> } =
  Bun.JSONC.parse(await Bun.file('bun.lock').text())
const resolved: Record<string, { package_url: string }> = {}
for (const [specifier] of Object.values(packages)) {
  if (specifier.includes('@workspace:')) continue
  const match = /^(@[^/]+\/)?([^@]+)@(\d[^/]*)$/.exec(specifier)
  if (!match) throw new Error(`Unsupported bun.lock package: ${specifier}`)
  const [, scope = '', name, version] = match
  resolved[specifier] = {
    package_url: `pkg:npm/${scope.replace('@', '%40')}${name}@${encodeURIComponent(version)}`,
  }
}

console.log(
  JSON.stringify({
    version: 0,
    sha,
    ref,
    job: { id: runId, correlator: 'ci-dependencies' },
    detector: {
      name: 'bun-lock',
      version: '1.0.0',
      url: 'https://github.com/filecoin-project/agents/blob/main/scripts/dependency-snapshot.ts',
    },
    scanned: new Date().toISOString(),
    manifests: {
      'bun.lock': {
        name: 'bun.lock',
        file: { source_location: 'bun.lock' },
        resolved,
      },
    },
  })
)
