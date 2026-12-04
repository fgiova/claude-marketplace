import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const MARKET = '.claude-plugin/marketplace.json'

export function bumpLevel(messages) {
  let level = 'patch'
  for (const msg of messages) {
    const subject = msg.split('\n')[0]
    if (/^\w+(\([^)]*\))?!:/.test(subject) || /BREAKING[ -]CHANGE/.test(msg)) return 'major'
    if (/^feat(\([^)]*\))?:/.test(subject)) level = 'minor'
  }
  return level
}

export function inc(version, level) {
  const [major, minor, patch] = version.split('.').map(Number)
  if (level === 'major') return `${major + 1}.0.0`
  if (level === 'minor') return `${major}.${minor + 1}.0`
  return `${major}.${minor}.${patch + 1}`
}

const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim()

function resolveFrom(from, to) {
  try {
    git('cat-file', '-e', `${from}^{commit}`)
    return from
  } catch {
    return `${to}~1`
  }
}

function main([fromArg, to = 'HEAD']) {
  const from = resolveFrom(fromArg, to)
  const market = JSON.parse(readFileSync(MARKET, 'utf8'))
  const prevMarketVersion = JSON.parse(git('show', `${from}:${MARKET}`)).version
  let marketLevel = null

  for (const entry of market.plugins) {
    const dir = entry.source.replace(/^\.\//, '')
    const manifest = `${dir}/.claude-plugin/plugin.json`
    if (!git('diff', '--name-only', from, to, '--', dir)) continue

    const text = readFileSync(manifest, 'utf8')
    const current = JSON.parse(text).version
    let level = 'patch'
    // A version already changed in the pushed range means a manual bump (or a new plugin): keep it, only sync the marketplace.
    if (!git('diff', from, to, '--', manifest).includes('"version"')) {
      const messages = git('log', '--format=%B%x00', `${from}..${to}`, '--', dir)
        .split('\0').map((m) => m.trim()).filter(Boolean)
      level = bumpLevel(messages)
      const next = inc(current, level)
      writeFileSync(manifest, text.replace(/"version":\s*"[^"]+"/, `"version": "${next}"`))
      console.log(`${entry.name}: ${current} -> ${next} (${level})`)
      entry.version = next
    } else {
      console.log(`${entry.name}: manual version ${current}, synced`)
      entry.version = current
    }
    marketLevel = marketLevel === 'minor' || level !== 'patch' ? 'minor' : 'patch'
  }

  if (marketLevel && market.version === prevMarketVersion) {
    const next = inc(market.version, marketLevel)
    console.log(`marketplace: ${market.version} -> ${next} (${marketLevel})`)
    market.version = next
  }
  writeFileSync(MARKET, `${JSON.stringify(market, null, 2)}\n`)
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2))
