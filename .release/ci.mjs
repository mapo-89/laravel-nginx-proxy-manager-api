import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { isMain } from './release.mjs'

// GitHub may return runs created in the same second in either order.
// Workflow run numbers identify their actual order independently of timestamps.
export function latestExactRun(runs, branch, sha, event) {
    if (!Array.isArray(runs)) return undefined
    const matching = runs.filter(run => run.headSha === sha && run.headBranch === branch && run.event === event)
    if (!matching.length || matching.some(run => !Number.isSafeInteger(run.number) || run.number < 1)) return undefined
    const newest = Math.max(...matching.map(run => run.number))
    const candidates = matching.filter(run => run.number === newest)
    return candidates.length === 1 ? candidates[0] : undefined
}

export function githubRead(settings, path, execute = execFileSync, fields = []) {
    const repository = settings.branch_workflow.prepare_ci.repository
    if (!/^[\w.-]+\/[\w.-]+$/.test(repository)) throw new Error('Configure the GitHub owner/repository.')
    return JSON.parse(execute('gh', ['api', '--method', 'GET', 'repos/' + repository + path, ...fields],
        { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], timeout: 30000 }))
}

export function mergedReleasePr(settings, sha, prepared, branch, baseSha, execute = execFileSync) {
    const repository = settings.branch_workflow.prepare_ci.repository
    const entries = githubRead(settings, '/commits/' + sha + '/pulls', execute)
    const matches = entries.filter(pr => pr.merge_commit_sha === sha && pr.merged_at
        && pr.head?.sha === prepared && pr.head.ref === branch && pr.head.repo?.full_name === repository
        && pr.base?.ref === settings.branch_workflow.main && pr.base.sha === baseSha
        && pr.base.repo?.full_name === repository && Number.isSafeInteger(pr.number) && pr.number > 0)
    if (matches.length !== 1) throw new Error('The tested merge must identify one merged release pull request.')
    return matches[0]
}

function snapshotName(pullRequest) {
    return `Release PR #${pullRequest.number} at base ${pullRequest.baseSha}`
}

function scopedGitHubRuns(settings, workflow, branch, sha, pullRequest, execute) {
    const repository = settings.branch_workflow.prepare_ci.repository
    const results = githubRead(settings, '/actions/workflows/' + workflow + '/runs', execute, [
        '-f', 'branch=' + branch, '-f', 'head_sha=' + sha, '-f', 'event=pull_request', '-F', 'per_page=100',
    ])
    if (!Array.isArray(results.workflow_runs)) throw new Error('Invalid GitHub workflow response.')
    // GitHub can drop or update pull_requests after the run. The workflow titles
    // normal runs with their event PR and base and gives label-only runs a distinct title.
    const expected = snapshotName(pullRequest)
    return results.workflow_runs.filter(run => run.head_repository?.full_name === repository
        && run.display_title === expected)
        .map(run => ({ id: run.id, attempt: run.run_attempt, number: run.run_number, headSha: run.head_sha, headBranch: run.head_branch,
            event: run.event, status: run.status, conclusion: run.conclusion }))
}

function requireRunSnapshot(settings, run, pullRequest, execute) {
    if (!Number.isSafeInteger(run.id) || run.id < 1 || !Number.isSafeInteger(run.attempt) || run.attempt < 1) {
        throw new Error('The CI run has no identifiable execution attempt.')
    }
    const name = snapshotName(pullRequest)
    // A partial re-run reuses jobs from earlier attempts of this same run.
    for (let attempt = run.attempt; attempt >= 1; attempt--) {
        const { jobs } = githubRead(settings, '/actions/runs/' + run.id + '/attempts/' + attempt + '/jobs', execute,
            ['-F', 'per_page=100'])
        if (!Array.isArray(jobs)) break
        const tooling = jobs.filter(job => job.name === 'Commit conventions and release tooling')
        if (tooling.length === 0) continue
        if (tooling.length === 1 && tooling[0].conclusion === 'success'
            && tooling[0].steps?.some(step => step.name === name && step.conclusion === 'success')) return
        break
    }
    throw new Error('CI did not verify the release PR snapshot for this exact base.')
}

export function requireGreenCi(settings, branch, sha, execute = execFileSync, pullRequest = null) {
    const check = settings.branch_workflow?.prepare_ci
    if (!check) return
    const workflows = check.workflows ?? (check.workflow ? [check.workflow] : [])
    if (!Array.isArray(workflows) || !workflows.length || workflows.some(value => typeof value !== 'string' || !/^[\w.-]+\.ya?ml$/.test(value))) {
        throw new Error('Configure the required preparation CI workflow filenames.')
    }
    if (check.exact_pull_request && (!Number.isSafeInteger(pullRequest?.number) || pullRequest.number < 1
        || !/^[a-f0-9]{40}$/.test(pullRequest.baseSha))) throw new Error('The exact release pull request and base SHA are required for CI verification.')
    for (const workflow of workflows) {
        let runs
        const options = { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], timeout: 30000 }
        try {
            if (settings.hosting === 'gitea') {
                runs = JSON.parse(execute(process.execPath, [fileURLToPath(import.meta.url), JSON.stringify({ ...check, workflow, branch, sha })], options))
            } else if (settings.hosting === 'github' && check.exact_pull_request) {
                runs = scopedGitHubRuns(settings, workflow, branch, sha, pullRequest, execute)
            } else if (settings.hosting === 'github') {
                runs = JSON.parse(execute('gh', [
                    'run', 'list', '--workflow', workflow, '--branch', branch,
                    ...(check.repository ? ['--repo', check.repository] : []),
                    '--commit', sha, '--event', 'pull_request', '--limit', '100',
                    '--json', 'number,headSha,headBranch,event,status,conclusion',
                ], options))
            } else throw new Error('Unsupported CI host')
        } catch {
            throw new Error(`Cannot verify ${workflow} CI. Check host configuration and read access (${settings.hosting === 'gitea' ? 'GITEA_TOKEN' : 'gh auth status'}); no version has been prepared.`)
        }
        const latest = latestExactRun(runs, branch, sha, 'pull_request')
        if (!['completed', 'success'].includes(latest?.status) || latest?.conclusion !== 'success') {
            throw new Error(`Wait for successful release PR CI (${workflow}) on the exact current commit before preparing the version. Keep the PR in draft until preparation is complete.`)
        }
        if (check.exact_pull_request) requireRunSnapshot(settings, latest, pullRequest, execute)
    }
}

export async function giteaRuns(check, request = fetch, token = process.env.GITEA_TOKEN) {
    const server = new URL(check.server_url)
    if (server.protocol !== 'https:' || server.username || server.password || server.search || server.hash) throw new Error('Configure an HTTPS Gitea server URL without credentials.')
    if (!/^[\w.-]+\/[\w.-]+$/.test(check.repository ?? '')) throw new Error('Configure the Gitea owner/repository.')
    if (!token) throw new Error('Configure GITEA_TOKEN with repository Actions read access.')
    const url = new URL(`${server.href.replace(/\/$/, '')}/api/v1/repos/${check.repository}/actions/workflows/${encodeURIComponent(check.workflow)}/runs`)
    url.search = new URLSearchParams({ branch: check.branch, head_sha: check.sha, event: 'pull_request', limit: '100' })
    const response = await request(url, { headers: { Authorization: `token ${token}`, Accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(20000) })
    if (!response.ok) throw new Error(`Gitea CI query failed (HTTP ${response.status}).`)
    const data = await response.json()
    if (!Array.isArray(data.workflow_runs)) throw new Error('Invalid Gitea workflow response.')
    return data.workflow_runs.map(run => ({ number: run.run_number, headSha: run.head_sha, headBranch: run.head_branch, event: run.event, status: run.status, conclusion: run.conclusion }))
}

if (isMain(import.meta.url)) {
    try { console.log(JSON.stringify(await giteaRuns(JSON.parse(process.argv[2])))) }
    catch { console.error('Cannot read Gitea CI. Check server configuration and GITEA_TOKEN read access.'); process.exitCode = 1 }
}
