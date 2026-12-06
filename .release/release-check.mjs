import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { requireGreenCi } from './ci.mjs'
import { unreleasedSection } from './changelog.mjs'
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
// qualify. Legacy Unreleased formats intentionally fall back to full CI.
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
    let original = originalBytes.toString('utf8')
    assert.deepEqual(Buffer.from(original), originalBytes, 'Changelog is not valid UTF-8')
    if (unreleasedSection(original)) throw new Error('Legacy Unreleased entries require full CI')

    // Refreshing an untagged preparation is allowed; published entries never are.
    const number = versionTuple(version).join('.')
    if (stableTags(source).some(([parts]) => parts.join('.') === number)) throw new Error('Published changelog entries are immutable')
    const header = new RegExp(`^##[ \\t]+\\[?v?${number.replaceAll('.', '\\.')}\\]?(?=[ \\t]|$)[^\\n]*(?:\\n|$)`, 'm').exec(original)
    if (header) {
        const after = header.index + header[0].length
        const next = /^##[ \t]+/m.exec(original.slice(after))
        original = original.slice(0, header.index) + original.slice(next ? after + next.index : original.length)
    }

    const notes = releaseNotes(number, source, null, null, false).trim()
    const body = notes.slice(notes.indexOf('\n') + 1).trim()
    if (!body) throw new Error('Empty generated notes')
    const date = git('log', '-1', '--format=%cs', source)
    const entry = `## ${settings.tag_prefix ?? ''}${number} - ${date}\n\n${body}\n\n`
    const position = /^##[ \t]+/m.exec(original)?.index ?? original.length
    let prefix = original.slice(0, position)
    if (prefix && !prefix.endsWith('\n\n')) prefix = prefix.replace(/\n*$/, '') + '\n\n'
    assert.deepEqual(blob(prepared, 'CHANGELOG.md'), Buffer.from(prefix + entry + original.slice(position)),
        'Changelog differs from the exact generated notes')
}

function preparationSource(settings, prepared, branch, base) {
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
            verifyCi(settings, context.branch, source)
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
            verifyCi(settings, branch, source)
            verifyCi(settings, branch, prepared)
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
        sourceRepository: process.env.CI_SOURCE_REPOSITORY,
        actor: process.env.CI_SOURCE_ACTOR === 'dependabot[bot]' || process.env.GITHUB_ACTOR === 'dependabot[bot]'
            ? 'dependabot[bot]' : process.env.CI_SOURCE_ACTOR,
        repository: process.env.GITHUB_REPOSITORY,
    })
    console.log(result.reason)
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, 'metadata_only=' + result.metadata_only + '\n')
}
