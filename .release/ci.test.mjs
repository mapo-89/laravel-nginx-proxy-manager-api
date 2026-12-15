import assert from 'node:assert/strict'
import test from 'node:test'
import { giteaRuns, requireGreenCi } from './ci.mjs'

const sha = 'a'.repeat(40)
const branch = 'release/1.1.0'
const success = { number: 1, headSha: sha, headBranch: branch, event: 'pull_request', status: 'completed', conclusion: 'success' }
const settings = { hosting: 'github', branch_workflow: { prepare_ci: { workflows: ['ci.yml', 'release-policy.yml'], repository: 'owner/repo' } } }

test('preparation requires all configured workflows and the newest exact-commit PR run', () => {
    const commands = []
    requireGreenCi(settings, branch, sha, (command, args) => { commands.push([command, args]); return JSON.stringify([success]) })
    assert.equal(commands.length, 2)
    assert.ok(commands.every(([command, args]) => command === 'gh' && args.includes(sha) && args.includes(branch) && args.includes('pull_request') && args.includes('--repo') && args.includes('owner/repo')))
    assert.ok(commands[1][1].includes('release-policy.yml'))
    for (const latest of [{ ...success, conclusion: 'failure' }, { ...success, conclusion: 'cancelled' }, { ...success, conclusion: 'skipped' }, { ...success, status: 'in_progress', conclusion: '' }, { ...success, headSha: 'b'.repeat(40) }, { ...success, headBranch: 'feature/other' }, { ...success, event: 'push' }]) {
        const runs = latest.headSha !== sha || latest.headBranch !== branch || latest.event !== 'pull_request' ? [latest] : [latest, success]
        assert.throws(() => requireGreenCi(settings, branch, sha, () => JSON.stringify(runs)), /Wait for successful/)
    }
    assert.throws(() => requireGreenCi(settings, branch, sha, (_command, args) => JSON.stringify(args.includes('ci.yml') ? [success] : [])), /release-policy.yml/)
})

test('CI lookup failures and malformed configuration cannot prepare a release or expose response bodies', () => {
    assert.throws(() => requireGreenCi(settings, branch, sha, () => { throw new Error('private response') }), error => !error.message.includes('private response'))
    assert.throws(() => requireGreenCi({ ...settings, branch_workflow: { prepare_ci: { workflows: [] } } }, branch, sha), /Configure/)
    assert.throws(() => requireGreenCi(settings, branch, sha, () => '{invalid'), /Cannot verify/)
    assert.throws(() => requireGreenCi(settings, branch, sha, () => '{}'), /Wait for successful/)
    requireGreenCi({}, branch, sha, () => { throw new Error('Unconfigured repositories do not query CI') })
})

test('Gitea preparation uses the adapter and requires every workflow', () => {
    const gitea = { ...settings, hosting: 'gitea' }
    const calls = []
    requireGreenCi(gitea, branch, sha, (command, args) => {
        calls.push([command, JSON.parse(args[1])])
        return JSON.stringify([success])
    })
    assert.equal(calls.length, 2)
    assert.ok(calls.every(([command, input]) => command === process.execPath && input.sha === sha && input.branch === branch))
    assert.equal(calls[1][1].workflow, 'release-policy.yml')
    assert.throws(() => requireGreenCi(gitea, branch, sha, () => '[]'), /Wait for successful/)
})

test('Gitea queries filter SHA, branch and event, normalize runs and keep credentials in headers', async () => {
    const input = { server_url: 'https://git.example.test', repository: 'owner/repo', workflow: 'ci.yml', sha, branch }
    const runs = await giteaRuns(input, async (url, options) => {
        assert.equal(url.pathname, '/api/v1/repos/owner/repo/actions/workflows/ci.yml/runs')
        assert.equal(url.searchParams.get('head_sha'), sha)
        assert.equal(url.searchParams.get('branch'), branch)
        assert.equal(url.searchParams.get('event'), 'pull_request')
        assert.equal(options.headers.Authorization, 'token test-only-token')
        assert.equal(options.redirect, 'error')
        assert.ok(!url.href.includes('test-only-token'))
        return { ok: true, json: async () => ({ workflow_runs: [{ run_number: 1, head_sha: sha, head_branch: branch, event: 'pull_request', status: 'completed', conclusion: 'success' }] }) }
    }, 'test-only-token')
    assert.deepEqual(runs, [success])
    await assert.rejects(giteaRuns(input, async () => ({ ok: false, status: 403 }), 'test-only-token'), /HTTP 403/)
    await assert.rejects(giteaRuns(input, async () => ({ ok: true, json: async () => ({}) }), 'test-only-token'), /Invalid Gitea/)
    await assert.rejects(giteaRuns(input, undefined, ''), /GITEA_TOKEN/)
    await assert.rejects(giteaRuns({ ...input, server_url: 'http://git.example.test' }, undefined, 'test-only-token'), /HTTPS/)
})


test('out-of-order workflow runs use the newest run number and fail closed on ambiguous evidence', () => {
    const older = { ...success, number: 10 }
    const newer = { ...success, number: 11 }
    for (const runs of [[older, { ...newer, conclusion: 'failure' }], [{ ...newer, status: 'in_progress' }, older], [older, { ...newer, number: undefined }], [newer, { ...newer, conclusion: 'failure' }]]) {
        assert.throws(() => requireGreenCi(settings, branch, sha, () => JSON.stringify(runs)), /Wait for successful/)
    }
    for (const runs of [[{ ...older, conclusion: 'cancelled' }, newer], [newer, { ...older, conclusion: 'cancelled' }]]) {
        requireGreenCi(settings, branch, sha, () => JSON.stringify(runs))
    }
})

test('GitHub proves the PR and base from the run and its successful snapshot even after branch cleanup', () => {
    const exact = { ...settings, branch_workflow: { main: 'main', prepare_ci: {
        ...settings.branch_workflow.prepare_ci, exact_pull_request: true,
    } } }
    const baseSha = 'c'.repeat(40)
    const scope = { number: 5, baseSha }
    const repo = { full_name: 'owner/repo', id: 1 }
    const displayTitle = 'Release PR #5 at base ' + baseSha
    const run = { id: 8, run_attempt: 2, run_number: 1, head_repository: repo, pull_requests: [],
        display_title: displayTitle, head_sha: sha, head_branch: branch,
        event: 'pull_request', status: 'completed', conclusion: 'success' }
    const execute = (runs, snapshotBase = baseSha) => (command, args) => {
        assert.equal(command, 'gh')
        if (args.some(arg => arg.endsWith('/actions/runs/8/attempts/2/jobs'))) {
            return JSON.stringify({ jobs: [{ name: 'Commit conventions and release tooling', conclusion: 'success',
                steps: [{ name: 'Release PR #5 at base ' + snapshotBase, conclusion: 'success' }] }] })
        }
        assert.ok(args.includes('head_sha=' + sha))
        return JSON.stringify({ workflow_runs: runs })
    }
    requireGreenCi(exact, branch, sha, execute([run]), scope)
    requireGreenCi(exact, branch, sha, execute([
        { ...run, id: 9, run_number: 2, display_title: 'Release approval change for PR #5', status: 'queued', conclusion: null },
        run,
    ]), scope)
    assert.throws(() => requireGreenCi(exact, branch, sha, execute([run], 'd'.repeat(40)), scope), /CI did not verify/)
    assert.throws(() => requireGreenCi(exact, branch, sha, execute([run])), /exact release pull request/)
    assert.throws(() => requireGreenCi(exact, branch, sha, execute([
        run, { ...run, id: 9, run_number: 2, conclusion: 'failure' },
    ]), scope), /Wait for successful/)
    assert.throws(() => requireGreenCi(exact, branch, sha, execute([
        { ...run, conclusion: 'failure' },
        { ...run, id: 9, run_number: 2, display_title: 'Release approval change for PR #5' },
    ]), scope), /Wait for successful/)
    for (const candidate of [
        { ...run, display_title: 'Release PR #7 at base ' + baseSha },
        { ...run, display_title: 'Release PR #5 at base ' + 'd'.repeat(40) },
        { ...run, head_branch: 'release/1.1.1' },
        { ...run, head_sha: 'b'.repeat(40) },
        { ...run, head_repository: { ...repo, full_name: 'fork/repo' } },
    ]) {
        assert.throws(() => requireGreenCi(exact, branch, sha, execute([candidate]), scope), /Wait for successful/)
    }
})

test('a partial re-run reuses the latest tooling job within its own successful workflow run', () => {
    const exact = { ...settings, branch_workflow: { prepare_ci: {
        ...settings.branch_workflow.prepare_ci, workflows: ['ci.yml'], exact_pull_request: true,
    } } }
    const scope = { number: 5, baseSha: 'c'.repeat(40) }
    const name = 'Release PR #5 at base ' + scope.baseSha
    const run = { id: 8, run_attempt: 2, run_number: 1, head_repository: { full_name: 'owner/repo' },
        display_title: name, head_sha: sha, head_branch: branch, event: 'pull_request', status: 'completed', conclusion: 'success' }
    const tooling = { name: 'Commit conventions and release tooling', conclusion: 'success', steps: [{ name, conclusion: 'success' }] }
    const attempts = []
    const execute = (newest, previous) => (_command, args) => {
        const path = args.find(arg => arg.startsWith('repos/'))
        if (path.endsWith('/workflows/ci.yml/runs')) return JSON.stringify({ workflow_runs: [run] })
        const [, id, attempt] = path.match(/\/actions\/runs\/(\d+)\/attempts\/(\d+)\/jobs$/)
        assert.equal(id, '8')
        attempts.push(attempt)
        return JSON.stringify({ jobs: attempt === '2' ? newest : previous })
    }
    requireGreenCi(exact, branch, sha, execute([{ name: 'CI gate', conclusion: 'success' }], [tooling]), scope)
    assert.deepEqual(attempts.splice(0), ['2', '1'])
    assert.throws(() => requireGreenCi(exact, branch, sha, execute([], []), scope), /CI did not verify/)
    assert.deepEqual(attempts.splice(0), ['2', '1'])
    for (const current of [{ ...tooling, conclusion: 'failure' }, { ...tooling, steps: [] }]) {
        assert.throws(() => requireGreenCi(exact, branch, sha, execute([current], [tooling]), scope), /CI did not verify/)
        assert.deepEqual(attempts.splice(0), ['2'])
    }
})
