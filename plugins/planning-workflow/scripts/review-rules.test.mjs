import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  addedLines, check, frontmatterPaths, isLockfile, lineRanges, matchesAny, resolveSkill, splitDiff, untrackedPatch,
} from './review-rules.mjs'

const tmp = () => mkdtempSync(join(tmpdir(), 'review-rules-'))

test('matchesAny', () => {
  assert.ok(matchesAny('a.ts', ['**/*.ts']))
  assert.ok(matchesAny('src/x/y.ts', ['**/*.ts']))
  assert.ok(!matchesAny('src/x/y.tsx', ['**/*.ts']))
  assert.ok(matchesAny('src/handlers/a/b.ts', ['src/handlers/**']))
  assert.ok(!matchesAny('src/other/b.ts', ['src/handlers/**']))
  assert.ok(matchesAny('src/a.ts', ['src/*.ts']))
  assert.ok(!matchesAny('src/x/a.ts', ['src/*.ts']))
  assert.ok(matchesAny('cdk/app.ts', ['{src,cdk}/**/*.ts']))
  assert.ok(matchesAny('test/a.spec.ts', ['./test/**']))
  assert.ok(matchesAny('lib/x/a.js', ['{src/**/*.ts,lib/**/*.js}']))
  assert.ok(matchesAny('a,b', ['a,b']))
})

test('frontmatterPaths', () => {
  assert.deepEqual(frontmatterPaths('---\npaths:\n  - "src/**"\n  - cdk/**\n---\n# X'), ['src/**', 'cdk/**'])
  assert.deepEqual(frontmatterPaths('---\npaths: ["**/*.ts", \'a/*\']\n---\n'), ['**/*.ts', 'a/*'])
  assert.deepEqual(frontmatterPaths('---\npaths: src/**\n---\n'), ['src/**'])
  assert.deepEqual(frontmatterPaths('---\npaths: ["src/{a,b}/**", "x"]\n---\n'), ['src/{a,b}/**', 'x'])
  assert.equal(frontmatterPaths('---\ntitle: x\n---\n'), null)
  assert.equal(frontmatterPaths('# no frontmatter'), null)
})

test('addedLines', () => {
  const diff = [
    '--- a/src/a.ts', '+++ b/src/a.ts', '@@ -1,2 +1,3 @@', '+x', '@@ -10 +11 @@', '+y', '@@ -20,3 +21,0 @@',
    '--- a/gone.ts', '+++ /dev/null', '@@ -1,2 +0,0 @@',
  ].join('\n')
  assert.deepEqual(Object.fromEntries(addedLines(diff)), { 'src/a.ts': [[1, 3], [11, 11]] })
})

test('lineRanges', () => {
  assert.deepEqual(lineRanges('12'), [[12, 12]])
  assert.deepEqual(lineRanges('8-11'), [[8, 11]])
  assert.deepEqual(lineRanges('24, 29, 42'), [[24, 24], [29, 29], [42, 42]])
  assert.deepEqual(lineRanges(7), [[7, 7]])
})

test('check', () => {
  const dir = mkdtempSync(join(tmpdir(), 'review-rules-'))
  const rule = join(dir, 'queue.md')
  writeFileSync(rule, '---\npaths: ["src/**"]\n---\n# Queue\n\n- **Never ack before the write** to S3.\n')
  const ctx = {
    files: [{ path: 'src/a.ts', added: [[10, 20]] }, { path: 'README.md', added: [[1, 2]] }],
    agents: null,
    rules: [{ path: rule, paths: ['src/**'], applies_to: ['src/a.ts'] }],
  }
  const base = { kind: 'diff', file: 'src/a.ts', line: '12', dimension: 'rules' }
  const { kept, discarded } = check(ctx, [
    { id: 'RULE-1', ...base, source: `${rule} › Never ack before the write` },
    { id: 'RULE-2', ...base, source: `${rule} › Always retry forever` },
    { id: 'RULE-3', ...base, file: 'README.md', line: '1', source: `${rule} › Never ack before the write` },
    { id: 'RULE-4', ...base, source: '.claude/rules/missing.md › anything' },
    { id: 'RULE-5', ...base, source: 'skill some-skill › L-001' },
    { id: 'BUG-1', kind: 'diff', file: 'src/a.ts', line: '5', dimension: 'correctness' },
    { id: 'BUG-2', kind: 'diff', file: 'src/a.ts', line: '8-11', dimension: 'correctness' },
    { id: 'BUG-3', kind: 'preexisting', file: 'src/b.ts', line: '3', dimension: 'correctness' },
    { id: 'BUG-4', kind: 'diff', file: 'src/b.ts', line: '3', dimension: 'correctness' },
    { id: 'BUG-5', kind: 'diff', file: 'src/a.ts', line: '2, 15', dimension: 'correctness' },
  ])
  assert.deepEqual(kept.map((f) => f.id), ['RULE-1', 'RULE-5', 'BUG-2', 'BUG-3', 'BUG-5'])
  assert.deepEqual(discarded.map((f) => f.id), ['RULE-2', 'RULE-3', 'RULE-4', 'BUG-1', 'BUG-4'])
})

test('isLockfile + splitDiff', () => {
  assert.ok(isLockfile('package-lock.json'))
  assert.ok(isLockfile('apps/web/pnpm-lock.yaml'))
  assert.ok(!isLockfile('src/lock.ts'))
  const diff = 'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n+x\ndiff --git a/gone.ts b/gone.ts\n--- a/gone.ts\n+++ /dev/null\n'
  assert.deepEqual(splitDiff(diff).map((c) => c.path), ['a.ts', 'gone.ts'])
})

test('untrackedPatch', () => {
  const u = untrackedPatch('docs/adr/0017.md', Buffer.from('# T\n\nbody\n'))
  assert.deepEqual(u.added, [[1, 3]])
  assert.match(u.text, /^\+\+\+ b\/docs\/adr\/0017\.md$/m)
  assert.match(u.text, /^@@ -0,0 \+1,3 @@$/m)
  assert.match(untrackedPatch('x', Buffer.from('a')).text, /No newline at end of file/)
  assert.deepEqual(untrackedPatch('img.png', Buffer.from([137, 80, 0, 1])).added, [])
  assert.deepEqual(untrackedPatch('empty', Buffer.from('')).added, [])
})

test('resolveSkill', () => {
  const configDir = tmp()
  const root = tmp()
  const install = join(configDir, 'cache/m/tools/1.0.0')
  mkdirSync(join(install, 'skills/stack'), { recursive: true })
  writeFileSync(join(install, 'skills/stack/SKILL.md'), '# s')
  mkdirSync(join(configDir, 'plugins'), { recursive: true })
  writeFileSync(join(configDir, 'plugins/installed_plugins.json'), JSON.stringify({ plugins: { 'tools@m': [{ installPath: install }] } }))
  mkdirSync(join(root, '.claude/skills/local'), { recursive: true })
  writeFileSync(join(root, '.claude/skills/local/SKILL.md'), '# l')
  assert.equal(resolveSkill('tools:stack', { root, configDir }), join(install, 'skills/stack/SKILL.md'))
  assert.equal(resolveSkill('tools:missing', { root, configDir }), null)
  assert.equal(resolveSkill('other:stack', { root, configDir }), null)
  assert.equal(resolveSkill('local', { root, configDir }), join(root, '.claude/skills/local/SKILL.md'))
})

test('context on a working tree with untracked files and a lockfile', () => {
  const repo = tmp()
  const work = tmp()
  const git = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8' })
  git('init', '-q')
  git('config', 'user.email', 't@t')
  git('config', 'user.name', 't')
  mkdirSync(join(repo, '.claude/rules'), { recursive: true })
  writeFileSync(join(repo, 'AGENTS.md'), '# AGENTS.md\n\nStack skill: `nope:skill`\n')
  writeFileSync(join(repo, '.claude/rules/docs.md'), '---\npaths: ["docs/**"]\n---\n# Docs\n')
  writeFileSync(join(repo, 'a.ts'), 'one\n')
  writeFileSync(join(repo, 'package-lock.json'), '{}\n')
  git('add', '-f', 'AGENTS.md', '.claude/rules/docs.md', 'a.ts', 'package-lock.json')
  git('commit', '-qm', 'init')
  writeFileSync(join(repo, 'a.ts'), 'one\ntwo\n')
  writeFileSync(join(repo, 'package-lock.json'), '{"x":1}\n')
  mkdirSync(join(repo, 'docs'))
  writeFileSync(join(repo, 'docs/new.md'), 'a\nb\n')
  const script = fileURLToPath(new URL('./review-rules.mjs', import.meta.url))
  execFileSync('node', [script, 'context', work, 'HEAD'], { cwd: repo, env: { ...process.env, CLAUDE_CONFIG_DIR: work } })
  const ctx = JSON.parse(readFileSync(join(work, 'context.json'), 'utf8'))
  const byPath = Object.fromEntries(ctx.files.map((f) => [f.path, f]))
  assert.deepEqual(byPath['a.ts'].added, [[2, 2]])
  assert.deepEqual(byPath['docs/new.md'], { path: 'docs/new.md', added: [[1, 2]], untracked: true })
  assert.equal(byPath['package-lock.json'].lockfile, true)
  assert.deepEqual(ctx.rules.map((r) => [r.path, r.applies_to]), [['.claude/rules/docs.md', ['docs/new.md']]])
  assert.deepEqual(ctx.stack_skills, [{ name: 'nope:skill', path: null }])
  assert.ok(ctx.warnings.some((w) => w.includes('nope:skill')))
  const diff = readFileSync(ctx.diff, 'utf8')
  assert.match(diff, /b\/docs\/new\.md/)
  assert.doesNotMatch(diff, /package-lock/)
  assert.match(readFileSync(ctx.lockfiles, 'utf8'), /package-lock\.json/)
  assert.equal(git('status', '--porcelain', 'docs'), '?? docs/\n')
})
