import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import test from 'node:test'
import { requirePreparedApproval, verifyCurrentPullRequest } from './approval.mjs'
import { updateChangelog } from './changelog.mjs'
import { fixture } from './fixture.mjs'
import { releaseNotes } from './release.mjs'

test('the ready release must have a workflow approval on its source and the expected generated changelog', context => {
    const f = fixture(context)
    const repository = 'owner/repo'
    const branch = 'release/1.0.1'
    const label = { name: 'release-ready', id: 8 }
    const settings = { hosting: 'github', tag_prefix: 'v', version_commit: false, branch_workflow: {
        main: 'main', release_prefix: 'release/', prepare_label: label, prepare_ci: { repository },
    } }
    f.configure(settings)
    writeFileSync('CHANGELOG.md', '# Changelog\n\n## v1.0.0\n\n- Initial release\n')
    f.git('add', '.'); f.commit('🔧 Chore: Configure release')
    f.git('tag', 'v1.0.0')
    const base = f.git('rev-parse', 'HEAD')
    f.git('switch', '-c', branch); f.commit('🐛 Fix: Correct host response')
    const source = f.git('rev-parse', 'HEAD')
    updateChangelog('1.0.1', releaseNotes('1.0.1', source, null, null, false), null, source)
    f.git('add', 'CHANGELOG.md')
    f.git('commit', '-m', '⚙️ Chore: set version to 1.0.1', '-m', 'Release-Branch: ' + branch)
    const prepared = f.git('rev-parse', 'HEAD')
    const repo = { full_name: repository }
    const pr = { number: 5, state: 'open', draft: false, labels: [label], head: { ref: branch, sha: prepared, repo }, base: { ref: 'main', sha: base, repo } }
    const status = { context: 'release-ready/pr-5', state: 'success', creator: { id: 41898282 }, description: 'Prepared commit ' + prepared }
    const read = statuses => (_settings, endpoint) => {
        assert.match(endpoint, new RegExp('/commits/' + source + '/statuses'))
        return statuses
    }
    assert.equal(requirePreparedApproval(settings, pr, prepared, base, read([status])), source)
    assert.throws(() => requirePreparedApproval(settings, pr, prepared, base, read([])), /must approve/)
    assert.throws(() => requirePreparedApproval(settings, pr, prepared, base, read([{ ...status, creator: { id: 1 } }])), /must approve/)
    assert.throws(() => requirePreparedApproval(settings, { ...pr, labels: [] }, prepared, base, read([status])), /approved pull request/)
    const readCurrent = (current, statuses) => (settings, path) => path === '/pulls/5' ? current : read(statuses)(settings, path)
    const calls = []
    const verifyCi = (_settings, name, sha, _execute, scope) => calls.push({ name, sha, scope })
    const verify = (current, statuses, options = {}) => verifyCurrentPullRequest(settings, 5, prepared, base, {
        read: readCurrent(current, statuses), verifyCi, ...options,
    })
    assert.match(verify({ ...pr, draft: true, labels: [] }, []), /still in draft/)
    assert.deepEqual(calls, [])
    assert.match(verify(pr, [status], { action: 'ready_for_review' }), /approval were verified/)
    const scope = { number: 5, baseSha: base }
    assert.deepEqual(calls.splice(0), [{ name: branch, sha: source, scope }])
    for (const action of ['labeled', 'unlabeled']) {
        assert.match(verify(pr, [status], { action }), /approval were verified/)
        assert.deepEqual(calls.splice(0), [{ name: branch, sha: source, scope }, { name: branch, sha: prepared, scope }])
        assert.throws(() => verify(pr, [status], { action, verifyCi: (_settings, _branch, sha) => {
            if (sha === prepared) throw new Error('Regular prepared CI failed')
        } }), /Regular prepared CI failed/)
    }
    assert.throws(() => verify(pr, [status], { action: 'ready_for_review', verifyCi: () => { throw new Error('Source CI failed') } }), /Source CI failed/)
    assert.throws(() => verify({ ...pr, labels: [] }, [status], { action: 'unlabeled' }), /approved pull request/)
    assert.throws(() => verify({ ...pr, draft: true, head: { ...pr.head, sha: source } }, []), /state changed/)

    writeFileSync('CHANGELOG.md', readFileSync('CHANGELOG.md', 'utf8').replace('Correct host response', 'Unreviewed notes'))
    f.git('add', 'CHANGELOG.md'); f.git('commit', '--amend', '--no-edit')
    const updated = f.git('rev-parse', 'HEAD')
    assert.throws(() => requirePreparedApproval(settings, { ...pr, head: { ...pr.head, sha: updated } }, updated, base, read([status])), /exact generated notes/)
})
