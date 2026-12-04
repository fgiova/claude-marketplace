import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { addedLines, check, frontmatterPaths, lineRanges, matchesAny } from './review-rules.mjs'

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
