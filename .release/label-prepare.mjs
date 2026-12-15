import { readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { config, git, isMain, verifyPreparedRelease } from './release.mjs'
import { requireGreenCi } from './ci.mjs'

export function releaseTarget(pr, settings) {
    const gate = settings.branch_workflow.prepare_label
    const expected = settings.branch_workflow.prepare_ci.repository
    if (pr.state !== 'open' || pr.merged || pr.base?.ref !== settings.branch_workflow.main
        || pr.head?.repo?.full_name !== expected || pr.base?.repo?.full_name !== expected
        || (gate.scope !== 'repository' && expected.split('/')[0] !== gate.organization)) throw new Error('Expected an open release PR from the configured repository')
    const prefix = settings.branch_workflow.release_prefix
    const version = pr.head.ref.startsWith(prefix) ? pr.head.ref.slice(prefix.length) : ''
    if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)
        || !/^[a-f0-9]{40}$/.test(pr.head.sha)) throw new Error('Expected release/X.Y.Z and an exact commit')
    return { version, branch: pr.head.ref, sha: pr.head.sha }
}

export function hasReleaseLabel(pr, gate) {
    return pr.labels?.some(label => label.id === gate.id && label.name === gate.name) === true
}

export function canApprove(writers, actor) {
    return typeof actor === 'string' && Array.isArray(writers)
        && writers.some(user => typeof user.login === 'string' && user.login.toLowerCase() === actor.toLowerCase())
}

export function approvalStatus(statuses, number, preparedSha = null) {
    const latest = statuses.find(status => status.context === `release-ready/pr-${number}`)
    return (latest?.status ?? latest?.state) === 'success'
        && (!preparedSha || latest.description === `Prepared commit ${preparedSha}`)
}

export function hostAdapter(hosting, api) {
    if (!['gitea', 'github'].includes(hosting)) throw new Error('Unsupported release host')
    return {
        statuses: sha => api(hosting === 'github' ? `/commits/${sha}/statuses` : `/statuses/${sha}`),
        removeLabel: (number, gate) => api(`/issues/${number}/labels/${hosting === 'github' ? encodeURIComponent(gate.name) : gate.id}`, 'DELETE'),
        canApprove: async actor => {
            if (hosting === 'github') {
                const result = await api(`/collaborators/${encodeURIComponent(actor)}/permission`)
                return ['write', 'maintain', 'admin'].includes(result.permission)
            }
            return canApprove(await api('/assignees'), actor)
        },
    }
}

export async function prepareFromLabel({ settings, event, eventName, actor, number, api, execute = execFileSync }) {
    const pr = await api(`/pulls/${number}`)
    const target = releaseTarget(pr, settings)
    const gate = settings.branch_workflow.prepare_label
    if (!hasReleaseLabel(pr, gate)) return 'No release-ready label; nothing to prepare.'
    if (event.action === 'labeled' && (event.label?.id !== gate.id || event.label?.name !== gate.name)) {
        return 'Unrelated label event; nothing to prepare.'
    }
    if (event.pull_request?.head?.sha && event.pull_request.head.sha !== target.sha) return 'Stale event; no changes.'
    if (git('rev-parse', 'HEAD') !== target.sha) throw new Error('Checkout does not match the current PR head')
    const host = hostAdapter(settings.hosting, api)
    const statusPath = sha => `/statuses/${sha}`
    let prepared = false
    try {
        verifyPreparedRelease('HEAD', target.version)
        const parents = git('rev-list', '--parents', '-n', '1', 'HEAD').split(/\s+/).slice(1)
        if (parents.length !== 1) throw new Error('Expected a single preparation parent')
        const parent = parents[0]
        const names = git('diff', '--name-only', parent, 'HEAD').split('\n').filter(Boolean)
        const statuses = await host.statuses(parent)
        const allowed = new Set(['CHANGELOG.md', ...(settings.version_files ?? []).map(rule => rule.path),
            ...(settings.version_text_files ?? []).map(rule => rule.path), ...(settings.prepare_paths ?? [])])
        const unchangedModes = names.every(path => {
            const oldMode = git('ls-tree', parent, '--', path).split(/\s/)[0]
            const newMode = git('ls-tree', 'HEAD', '--', path).split(/\s/)[0]
            return ['100644', '100755'].includes(newMode)
                && (oldMode === newMode || (!oldMode && path === 'CHANGELOG.md' && newMode === '100644'))
        })
        prepared = unchangedModes && names.every(path => allowed.has(path))
            && approvalStatus(statuses, number, target.sha)
    } catch { /* A normal implementation commit is not prepared metadata. */ }
    if (prepared) return 'Already prepared from the approved source; no additional version commit.'
    if (['synchronize', 'synchronized'].includes(event.action)) {
        await host.removeLabel(number, gate)
        return 'New implementation commit: release-ready approval removed.'
    }
    if (!['labeled', 'label_updated'].includes(event.action) && eventName !== 'workflow_dispatch') return 'No new approval event.'
    if (!await host.canApprove(actor)) throw new Error('Release approval requires repository write permission')
    if (!pr.draft) throw new Error('Keep the release PR in draft until version preparation completes')
    const pullRequest = { number, baseSha: pr.base.sha }
    requireGreenCi(settings, target.branch, target.sha, execute, pullRequest)
    const fresh = await api(`/pulls/${number}`)
    if (fresh.head.sha !== target.sha || fresh.base.sha !== pr.base.sha || !hasReleaseLabel(fresh, gate)) throw new Error('Release approval changed during validation')
    execute('git', ['config', 'user.name', 'release-automation'])
    execute('git', ['config', 'user.email', settings.hosting === 'github'
        ? '41898282+github-actions[bot]@users.noreply.github.com' : 'release-automation@users.noreply.git.postler.de'])
    const args = ['.release/branches.mjs', 'prepare']
    if (settings.branch_workflow.prepare_ci.exact_pull_request) {
        args.push('--pr-number', String(number), '--base-sha', pullRequest.baseSha)
    }
    execute(process.execPath, args, { stdio: 'inherit', env: process.env })
    verifyPreparedRelease('HEAD', target.version)
    const current = await api(`/pulls/${number}`)
    if (current.head.sha !== target.sha || current.base.sha !== pr.base.sha || !hasReleaseLabel(current, gate)) throw new Error('Release approval changed before push')
    // Bind approval to the exact generated result, including project-specific
    // preparation metadata; a later edit has a different SHA and loses approval.
    await api(statusPath(target.sha), 'POST', {
        state: 'success', context: `release-ready/pr-${number}`,
        description: `Prepared commit ${git('rev-parse', 'HEAD')}`, target_url: pr.html_url,
    })
    execute('git', ['push', 'origin', `HEAD:refs/heads/${target.branch}`], { stdio: 'inherit' })
    return 'Version and changelog prepared; fresh CI is required before merge.'
}

if (isMain(import.meta.url)) {
    try {
        const settings = config()
        const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'))
        const number = Number(event.pull_request?.number || event.number || event.inputs?.pr_number)
        if (!Number.isSafeInteger(number) || number < 1) throw new Error('Expected a pull request number')
        const check = settings.branch_workflow.prepare_ci
        if (!/^[\w.-]+\/[\w.-]+$/.test(check.repository ?? '')) throw new Error('Configure the release repository')
        const origin = new URL(settings.hosting === 'github' ? 'https://api.github.com' : check.server_url)
        if (origin.protocol !== 'https:' || origin.username || origin.password) throw new Error('Expected a credential-free HTTPS API origin')
        const base = `${origin.origin}${settings.hosting === 'github' ? '' : '/api/v1'}/repos/${check.repository}`
        const token = settings.hosting === 'github' ? process.env.GH_TOKEN || process.env.GITHUB_TOKEN : process.env.GITEA_TOKEN
        if (!token) throw new Error('The repository workflow token is required')
        const api = async (path, method = 'GET', body) => {
            const response = await fetch(base + path, { method, redirect: 'error', signal: AbortSignal.timeout(20000),
                headers: { Authorization: `token ${token}`, 'Content-Type': 'application/json' },
                ...(body ? { body: JSON.stringify(body) } : {}),
            })
            if (!response.ok) throw new Error(`Release API ${method} ${path} failed (HTTP ${response.status})`)
            return response.status === 204 ? null : response.json()
        }
        console.log(await prepareFromLabel({ settings, event, number, api,
            eventName: process.env.GITHUB_EVENT_NAME, actor: event.sender?.login || process.env.GITHUB_ACTOR }))
    } catch (error) { console.error(error.message); process.exitCode = 1 }
}
