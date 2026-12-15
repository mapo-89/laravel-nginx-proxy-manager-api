import { parseArgs } from 'node:util'
import { githubRead, mergedReleasePr, requireGreenCi } from './ci.mjs'
import { approvalStatus, hasReleaseLabel } from './label-prepare.mjs'
import { preparationSource } from './release-check.mjs'
import { config, git, isMain, verifyReleaseMerge } from './release.mjs'

const shaPattern = /^[a-f0-9]{40}$/
const githubActionsBotId = 41898282

export function requirePreparedApproval(settings, pr, prepared, base, read = githubRead) {
    const workflow = settings.branch_workflow
    const repository = workflow.prepare_ci.repository
    if (!shaPattern.test(prepared) || !shaPattern.test(base)
        || !Number.isSafeInteger(pr.number) || pr.number < 1
        || pr.head?.sha !== prepared || pr.head.repo?.full_name !== repository
        || pr.base?.ref !== workflow.main || pr.base.sha !== base || pr.base.repo?.full_name !== repository
        || !hasReleaseLabel(pr, workflow.prepare_label)) {
        throw new Error('The prepared release must match its approved pull request and base.')
    }

    const source = preparationSource(settings, prepared, pr.head.ref, base)
    const statuses = read(settings, '/commits/' + source + '/statuses?per_page=100')
    const status = statuses.find(item => item.context === 'release-ready/pr-' + pr.number)
    if (status?.creator?.id !== githubActionsBotId || !approvalStatus([status], pr.number, prepared)) {
        throw new Error('The release preparation workflow must approve this exact version commit.')
    }
    return source
}

export function verifyCurrentPullRequest(settings, number, prepared, base, {
    action, read = githubRead, verifyCi = requireGreenCi,
} = {}) {
    if (!Number.isSafeInteger(number) || number < 1 || !shaPattern.test(prepared) || !shaPattern.test(base)) {
        throw new Error('The exact release PR, head and base are required.')
    }
    const pr = read(settings, '/pulls/' + number)
    if (pr.state !== 'open' || pr.number !== number || pr.head?.sha !== prepared
        || pr.base?.ref !== settings.branch_workflow.main || pr.base.sha !== base
        || typeof pr.draft !== 'boolean') throw new Error('The release PR state changed during CI.')
    if (pr.draft) return 'The checked release PR is still in draft.'
    const source = requirePreparedApproval(settings, pr, prepared, base, read)
    const scope = { number, baseSha: base }
    verifyCi(settings, pr.head.ref, source, undefined, scope)
    // A label run can refresh approval only after normal CI has checked the prepared commit.
    if (action === 'labeled' || action === 'unlabeled') {
        verifyCi(settings, pr.head.ref, prepared, undefined, scope)
    }
    return 'The exact prepared release and workflow approval were verified.'
}

if (isMain(import.meta.url)) {
    try {
        const { values } = parseArgs({ options: {
            pr: { type: 'string' }, prepared: { type: 'string' }, base: { type: 'string' }, action: { type: 'string' },
            merge: { type: 'string' }, version: { type: 'string' },
        } })
        const settings = config()
        if (values.merge) {
            if (!shaPattern.test(values.merge) || !values.version) throw new Error('The release merge SHA and version are required.')
            verifyReleaseMerge(values.merge, values.version)
            const [, base, prepared] = git('rev-list', '--parents', '-n', '1', values.merge).split(/\s+/)
            const branch = settings.branch_workflow.release_prefix + values.version
            const pr = mergedReleasePr(settings, values.merge, prepared, branch, base)
            const source = requirePreparedApproval(settings, pr, prepared, base)
            const scope = { number: pr.number, baseSha: base }
            requireGreenCi(settings, branch, source, undefined, scope)
            requireGreenCi(settings, branch, prepared, undefined, scope)
            console.log('The exact prepared release and workflow approval were verified.')
        } else {
            console.log(verifyCurrentPullRequest(settings, Number(values.pr), values.prepared, values.base, { action: values.action }))
        }
    } catch (error) {
        console.error(error.message)
        process.exitCode = 1
    }
}
