import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { mergedReleasePr, requireGreenCi } from './ci.mjs'
import { removeReleaseEntry, renderChangelog } from './changelog.mjs'
import { config, git, isMain, releaseNotes, stableTags, verifyPreparedRelease, verifyReleaseMerge, versionTuple } from './release.mjs'

const shaPattern = /^[a-f0-9]{40}$/

function blob(ref, path) {
    return execFileSync('git', ['show', ref + ':' + path], {
        maxBuffer: 16 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'],
    })
}

function parents(ref) {
    return git('rev-list', '--parents', '-n', '1', ref).split(/\s+/).slice(1)
}

function tree(ref) {
    return git('rev-parse', ref + '^{tree}')
}

// The package has no version files: only its exact generated changelog can
// qualify, with the same renderer as the preparation command.
export function verifyChangelogOnly(settings, source, prepared, version) {
    if (settings.version_commit !== false || settings.version_files?.length
        || settings.version_text_files?.length || settings.prepare_paths?.length
        || settings.prepare_command) throw new Error('Full CI is required for other version metadata')
    const changes = git('diff-tree', '--no-commit-id', '-r', '--no-renames', '--ignore-submodules=none', '--name-status', '-z', source, prepared)
    assert.equal(changes, 'M\0CHANGELOG.md\0')
    const beforeMode = git('ls-tree', source, '--', 'CHANGELOG.md').split(/\s/)[0]
    const afterMode = git('ls-tree', prepared, '--', 'CHANGELOG.md').split(/\s/)[0]
    assert.ok(['100644', '100755'].includes(beforeMode) && beforeMode === afterMode, 'Changelog file mode changed')

    const originalBytes = blob(source, 'CHANGELOG.md')
    const original = originalBytes.toString('utf8')
    assert.deepEqual(Buffer.from(original), originalBytes, 'Changelog is not valid UTF-8')

    const number = versionTuple(version).join('.')
    if (stableTags(source).some(([parts]) => parts.join('.') === number)) throw new Error('Published changelog entries are immutable')
    const expected = renderChangelog(removeReleaseEntry(original, number), number,
        releaseNotes(number, source, null, null, false), git('log', '-1', '--format=%cs', source),
        settings.tag_prefix, original)
    assert.deepEqual(blob(prepared, 'CHANGELOG.md'), Buffer.from(expected),
        'Changelog differs from the exact generated notes')
}

export function preparationSource(settings, prepared, branch, base) {
    const workflow = settings.branch_workflow
    const version = git('log', '-1', '--format=%s', prepared).match(/^⚙️ Chore: set version to (\d+\.\d+\.\d+)$/)?.[1]
    if (!version || branch !== workflow.release_prefix + version) throw new Error('Not a matching prepared release')
    verifyPreparedRelease(prepared, version)
    const ancestry = parents(prepared)
    if (ancestry.length !== 1) throw new Error('Preparation must have exactly one parent')
    const [source] = ancestry
    git('merge-base', '--is-ancestor', base, source)
    verifyChangelogOnly(settings, source, prepared, version)
    return source
}

export function decideReleaseChecks(settings, context, verifyCi = requireGreenCi) {
    const full = { metadata_only: false, reason: 'Full CI: release metadata or exact source evidence could not be verified.' }
    try {
        const workflow = settings.branch_workflow
        const checks = workflow?.prepare_ci
        if (settings.hosting !== 'github' || !Array.isArray(checks?.workflows) || !checks.workflows.length
            || !context.repository || checks.repository !== context.repository
            || !shaPattern.test(context.sha)) return full

        if (context.event === 'pull_request') {
            if (context.sourceRepository !== context.repository || !context.actor || context.actor === 'dependabot[bot]'
                || context.base !== workflow.main || !context.branch?.startsWith(workflow.release_prefix)) return full
            // PR CI checks out GitHub's merge tree; it must be content-identical to the proposed head.
            assert.equal(tree('HEAD'), tree(context.sha))
            const source = preparationSource(settings, context.sha, context.branch, 'refs/remotes/origin/' + workflow.main)
            const scope = checks.exact_pull_request
                ? { number: context.number, baseSha: git('rev-parse', 'refs/remotes/origin/' + workflow.main) }
                : null
            verifyCi(settings, context.branch, source, undefined, scope)
            return { metadata_only: true, reason: 'Exact generated changelog and successful source PR CI verified.' }
        }

        if (context.event === 'push' && context.branch === workflow.main && context.sha === git('rev-parse', 'HEAD')) {
            const version = git('log', '-1', '--format=%s', context.sha).match(/^🚀 Release: (\d+\.\d+\.\d+)$/)?.[1]
            if (!version) return full
            verifyReleaseMerge(context.sha, version)
            const [base, prepared] = parents(context.sha)
            assert.equal(tree(context.sha), tree(prepared))
            const branch = workflow.release_prefix + version
            const source = preparationSource(settings, prepared, branch, base)
            const scope = checks.exact_pull_request
                ? { number: mergedReleasePr(settings, context.sha, prepared, branch, base).number, baseSha: base }
                : null
            verifyCi(settings, branch, source, undefined, scope)
            verifyCi(settings, branch, prepared, undefined, scope)
            return { metadata_only: true, reason: 'Identical release merge and successful source and prepared PR CI verified.' }
        }
    } catch {
        // Missing, ambiguous, failed or inaccessible evidence never authorizes the shortcut.
    }
    return full
}

if (isMain(import.meta.url)) {
    const result = decideReleaseChecks(config(), {
        sha: process.env.CI_SOURCE_SHA,
        branch: process.env.CI_SOURCE_BRANCH,
        event: process.env.CI_SOURCE_EVENT,
        base: process.env.CI_SOURCE_BASE,
        number: Number(process.env.CI_PR_NUMBER),
        sourceRepository: process.env.CI_SOURCE_REPOSITORY,
        actor: process.env.CI_SOURCE_ACTOR === 'dependabot[bot]' || process.env.GITHUB_ACTOR === 'dependabot[bot]'
            ? 'dependabot[bot]' : process.env.CI_SOURCE_ACTOR,
        repository: process.env.GITHUB_REPOSITORY,
    })
    console.log(result.reason)
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, 'metadata_only=' + result.metadata_only + '\n')
}
