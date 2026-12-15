import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import test from 'node:test'
import { fixture } from './fixture.mjs'
import { updateChangelog } from './changelog.mjs'
import { releaseNotes } from './release.mjs'
import { decideReleaseChecks } from './release-check.mjs'

const repository = 'owner/npm-api'
const branch = 'release/1.0.1'
const settings = {
    hosting: 'github', tag_prefix: 'v', version_commit: false,
    branch_workflow: {main: 'main', release_prefix: 'release/', prepare_ci: {repository, workflows: ['main.yml']}},
}
const history = '# Changelog\n\n## v1.0.0 - 2026-01-01\n\n- Original release\n'
const successful = () => {}

function project(context) {
    const f = fixture(context)
    f.configure(settings)
    writeFileSync('CHANGELOG.md', history)
    writeFileSync('source.txt', 'original source\n')
    f.git('add', '.'); f.commit('🔧 Chore: Configure release')
    f.git('tag', 'v1.0.0')
    f.git('update-ref', 'refs/remotes/origin/main', f.git('rev-parse', 'HEAD'))
    f.git('switch', '-c', branch)
    writeFileSync('source.txt', 'updated source\n')
    f.git('add', 'source.txt'); f.commit('🐛 Fix: Correct host response')
    const source = f.git('rev-parse', 'HEAD')
    return {...f, source}
}

function prepare(f, change = () => {}) {
    const source = f.git('rev-parse', 'HEAD')
    updateChangelog('1.0.1', releaseNotes('1.0.1', source, null, null, false), null, source)
    change()
    f.git('add', '.')
    f.git('commit', '-m', '⚙️ Chore: set version to 1.0.1', '-m', 'Release-Branch: ' + branch)
    return f.git('rev-parse', 'HEAD')
}

const pr = sha => ({sha, event: 'pull_request', branch, base: 'main', repository, sourceRepository: repository, actor: 'maintainer'})
const push = sha => ({sha, event: 'push', branch: 'main', repository})

test('generated changelog-only preparation requires exact successful source PR CI', context => {
    const f = project(context)
    const prepared = prepare(f)
    const calls = []
    assert.equal(decideReleaseChecks(settings, pr(prepared), (_settings, name, sha) => calls.push([name, sha])).metadata_only, true)
    assert.deepEqual(calls, [[branch, f.source]])
    assert.equal(decideReleaseChecks(settings, pr(prepared), () => { throw new Error('CI unavailable') }).metadata_only, false)
})

test('ordinary source changes, manual CI, external forks and Dependabot always run full CI', context => {
    const f = project(context)
    const prepared = prepare(f)
    for (const event of [
        pr(f.source), {...pr(prepared), event: 'workflow_dispatch'},
        {...pr(prepared), sourceRepository: 'external/npm-api'},
        {...pr(prepared), actor: 'dependabot[bot]'},
        {...pr(prepared), base: 'release/1.0.2'}, {...pr(prepared), branch: 'release/1.0.2'},
        {...pr(prepared), sha: 'bad-ref'},
    ]) assert.equal(decideReleaseChecks(settings, event, successful).metadata_only, false)
    assert.equal(decideReleaseChecks({...settings, branch_workflow: {...settings.branch_workflow, prepare_ci: undefined}}, pr(prepared), successful).metadata_only, false)
})

for (const [name, change] of [
    ['source changes', () => writeFileSync('source.txt', 'additional source change\n')],
    ['new files', () => writeFileSync('new.txt', 'new content')],
    ['historical edits', () => writeFileSync('CHANGELOG.md', readFileSync('CHANGELOG.md', 'utf8').replace('Original release', 'Changed history'))],
    ['non-generated notes', () => writeFileSync('CHANGELOG.md', readFileSync('CHANGELOG.md', 'utf8').replace('Correct host response', 'Different notes'))],
]) test(name + ' require full CI', context => {
    const f = project(context)
    const prepared = prepare(f, change)
    assert.equal(decideReleaseChecks(settings, pr(prepared), successful).metadata_only, false)
})

test('a changelog mode change requires full CI', context => {
    const f = project(context)
    const prepared = prepare(f)
    f.git('update-index', '--chmod=+x', 'CHANGELOG.md')
    f.git('commit', '--amend', '--no-edit')
    assert.notEqual(f.git('rev-parse', 'HEAD'), prepared)
    assert.equal(decideReleaseChecks(settings, pr(f.git('rev-parse', 'HEAD')), successful).metadata_only, false)
})

test('unchanged release merge requires both successful source and prepared PR CI', context => {
    const f = project(context)
    const prepared = prepare(f)
    f.git('switch', 'main')
    f.git('merge', '--no-ff', branch, '-m', '🚀 Release: 1.0.1')
    const merged = f.git('rev-parse', 'HEAD')
    const calls = []
    assert.equal(decideReleaseChecks(settings, push(merged), (_settings, name, sha) => calls.push([name, sha])).metadata_only, true)
    assert.deepEqual(calls, [[branch, f.source], [branch, prepared]])
    assert.equal(decideReleaseChecks(settings, push(merged), (_settings, _name, sha) => {
        if (sha === prepared) throw new Error('Prepared CI missing')
    }).metadata_only, false)
})

test('main advancing beyond the tested source requires full CI', context => {
    const f = project(context)
    const prepared = prepare(f)
    f.git('switch', 'main'); f.commit('📝 Docs: Advance main')
    f.git('update-ref', 'refs/remotes/origin/main', f.git('rev-parse', 'HEAD'))
    f.git('switch', branch)
    assert.equal(decideReleaseChecks(settings, pr(prepared), successful).metadata_only, false)
})

test('a merge with changed content requires full CI', context => {
    const f = project(context)
    prepare(f)
    f.git('switch', 'main')
    f.git('merge', '--no-ff', '--no-commit', branch)
    writeFileSync('source.txt', 'different merge content\n')
    f.git('add', 'source.txt'); f.commit('🚀 Release: 1.0.1')
    assert.equal(decideReleaseChecks(settings, push(f.git('rev-parse', 'HEAD')), successful).metadata_only, false)
})

test('a refreshed untagged release can use the short path after new source CI', context => {
    const f = project(context)
    prepare(f)
    writeFileSync('source.txt', 'new source\n'); f.git('add', 'source.txt'); f.commit('🐛 Fix: Handle another case')
    const source = f.git('rev-parse', 'HEAD')
    writeFileSync('CHANGELOG.md', history)
    const prepared = prepare(f)
    const calls = []
    assert.equal(decideReleaseChecks(settings, pr(prepared), (_settings, name, sha) => calls.push([name, sha])).metadata_only, true)
    assert.deepEqual(calls, [[branch, source]])
})

test('the existing required release-tooling job gates every NPM application job', () => {
    const workflow = readFileSync(new URL('../.github/workflows/main.yml', import.meta.url), 'utf8')
    assert.match(workflow, /release-tooling:\n\s+name: Commit conventions and release tooling\n\s+outputs:\n\s+metadata_only: \$\{\{ steps\.snapshot\.outputs\.metadata_only \}\}/)
    for (const name of ['quality', 'test', 'integration']) {
        const section = workflow.split('  ' + name + ':\n')[1].split(/\n  [a-z-]+:\n/)[0]
        assert.match(section, /needs: release-tooling\n\s+if: \$\{\{ !cancelled\(\) && needs\.release-tooling\.outputs\.metadata_only != 'true' \}\}/)
    }
    assert.match(workflow, /run: node \.release\/release-check\.mjs/)
    assert.doesNotMatch(workflow, /CI_STANDARDS_TOKEN|git\.postler\.de|\.ci\/bootstrap/)
})

test('legacy manually supplied notes cannot authorize metadata-only CI', context => {
    const f = project(context)
    const reviewed = { ...settings, branch_workflow: { ...settings.branch_workflow, prepare_notes: '.release/legacy.md' } }
    f.configure(reviewed)
    const notes = '# Release-Notes 1.0.1\n\n### 🐛 Fixes\n- Reviewed host response fix.\n'
    writeFileSync('.release/legacy.md', notes)
    f.git('add', '.'); f.commit('📝 Docs: Review release notes')
    const source = f.git('rev-parse', 'HEAD')
    updateChangelog('1.0.1', notes, null, source)
    f.git('add', 'CHANGELOG.md')
    f.git('commit', '-m', '⚙️ Chore: set version to 1.0.1', '-m', 'Release-Branch: ' + branch)
    const prepared = f.git('rev-parse', 'HEAD')
    assert.equal(decideReleaseChecks(reviewed, pr(prepared), successful).metadata_only, false)
})
