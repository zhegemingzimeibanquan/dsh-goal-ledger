// Pin market-index.json to the commit that actually contains this file's own
// version of the plugin. Run after committing; the SHA must be the commit users
// will fetch, not an earlier one.
//
// ONLY valid for a git-sourced index. This project publishes to npm, where the
// source must stay `{ "type": "npm" }` with no commit: npm resolves by version,
// and `test/manifest.mjs` asserts "npm source declares no commit". A stray
// invocation used to stamp HEAD's sha onto the npm entry anyway — silently
// re-breaking the release gate. So the source type is checked before anything
// is written, and the script takes no arguments by design (an unknown flag
// must not look like a successful no-op run that did write).
const fs = require('fs')
const { execSync } = require('child_process')

for (const arg of process.argv.slice(2)) {
  console.error(`unexpected argument: ${arg} (this script takes none)`)
  process.exit(2)
}

const sha = execSync('git rev-parse HEAD', { encoding: 'utf8' }).trim()
const path = 'market-index.json'
const doc = JSON.parse(fs.readFileSync(path, 'utf8'))
const source = doc.plugins[0].versions[0].source

if (source.type !== 'git') {
  console.error(
    `refusing to pin: market-index source type is "${source.type}", ` +
    `and only a git source resolves by commit. The npm entry must stay { "type": "npm" }.`
  )
  process.exit(2)
}

const before = source.commit
source.commit = sha
fs.writeFileSync(path, JSON.stringify(doc, null, 2) + '\n', 'utf8')

console.log('commit before:', before)
console.log('commit after :', sha)
console.log('changed      :', before !== sha)
