<?php

use Symfony\Component\Process\Process;
use Symfony\Component\Yaml\Yaml;

it('publishes only successful trusted main pushes or manually verified commits', function () {
    $workflow = Yaml::parseFile(dirname(__DIR__, 2).'/.github/workflows/release.yml');
    $trigger = $workflow['on']['workflow_run'];
    $release = $workflow['jobs']['release'];
    $steps = collect($release['steps']);
    $checkout = $steps->first(fn ($step) => str_starts_with($step['uses'] ?? '', 'actions/checkout@'));
    $manual = $steps->firstWhere('name', 'Verify latest successful CI on main');
    $publishIndex = $steps->search(fn ($step) => str_contains($step['run'] ?? '', 'gh release create'));
    $manualIndex = $steps->search(fn ($step) => $step['name'] === 'Verify latest successful CI on main');

    expect($trigger['workflows'])->toBe(['run-tests'])
        ->and($trigger['types'])->toBe(['completed'])
        ->and($trigger['branches'])->toBe(['main'])
        ->and($workflow['on'])->not->toHaveKey('push')
        ->and($release['if'])->toContain(
            "github.event_name == 'workflow_dispatch'",
            "github.event.workflow_run.conclusion == 'success'",
            "github.event.workflow_run.event == 'push'",
            'github.event.workflow_run.head_repository.full_name == github.repository',
        )
        ->and($checkout['with']['ref'])->toBe('${{ github.event.workflow_run.head_sha || github.sha }}')
        ->and($checkout['with']['persist-credentials'])->toBeFalse()
        ->and($manual['env']['RELEASE_SHA'])->toBe('${{ steps.plan.outputs.sha }}')
        ->and($manual['if'])->toBe("steps.plan.outputs.should_release == 'true'")
        ->and($manual['run'])->toContain('--workflow main.yml', '--commit "$RELEASE_SHA"', '--event push', 'sort_by(.number)', 'exit 1')
        ->and($publishIndex)->not->toBeFalse()
        ->and($manualIndex)->not->toBeFalse()
        ->and($manualIndex)->toBeLessThan($publishIndex);

    expect($release['continue-on-error'] ?? false)->toBeFalse();

    foreach ($steps as $step) {
        expect($step['continue-on-error'] ?? false)->toBeFalse();
    }
});

it('includes every required check in the CI workflow that authorizes publication', function () {
    $workflow = Yaml::parseFile(dirname(__DIR__, 2).'/.github/workflows/main.yml');
    $matrix = $workflow['jobs']['test']['strategy']['matrix'];

    expect($workflow['name'])->toBe('run-tests')
        ->and($workflow['on']['push']['branches'])->toBe(['main'])
        ->and($workflow['on'])->toHaveKey('workflow_dispatch')
        ->and($workflow['on']['pull_request']['branches'])->toBe(['main', 'release/**'])
        ->and($workflow['on']['pull_request']['types'])->toContain('labeled', 'unlabeled')
        ->and($workflow['run-name'])->toContain("format('Release approval change for PR #{0}'", "format('Release PR #{0} at base {1}'")
        ->and($workflow['concurrency']['group'])->toContain("github.event.action == 'unlabeled'", "'approval' || 'source'")
        ->and($workflow['concurrency']['cancel-in-progress'])->toBeTrue()
        ->and($workflow['on']['push'])->not->toHaveKey('paths')
        ->and($workflow['jobs'])->toHaveKeys(['quality', 'release-tooling', 'test'])
        ->and($matrix['php'])->toBe(['8.4', '8.5'])
        ->and($matrix['laravel'])->toBe(['12.*', '13.*'])
        ->and($matrix['stability'])->toContain('prefer-stable', 'prefer-lowest');

    $qualityCommands = implode("\n", array_column($workflow['jobs']['quality']['steps'], 'run'));
    $releaseCommands = implode("\n", array_column($workflow['jobs']['release-tooling']['steps'], 'run'));

    expect($qualityCommands)->toContain('composer check-autoload', 'composer check-style', 'composer analyse', 'composer audit')
        ->and($releaseCommands)->toContain('check-pr', 'check-commits', 'node --test', 'git fetch --no-tags origin "$BASE_SHA"');

    foreach ($workflow['jobs'] as $job) {
        expect($job['continue-on-error'] ?? false)->toBeFalse();

        foreach ($job['steps'] as $step) {
            expect($step['continue-on-error'] ?? false)->toBeFalse();
        }
    }
});

it('records the exact release PR snapshot and enforces workflow approval on the ready PR', function () {
    $workflow = Yaml::parseFile(dirname(__DIR__, 2).'/.github/workflows/main.yml');
    $steps = collect($workflow['jobs']['release-tooling']['steps']);
    $snapshot = $steps->first(fn ($step) => str_starts_with($step['name'], 'Release PR #'));
    $approval = collect($workflow['jobs']['ci']['steps'])->first(fn ($step) => str_contains($step['run'] ?? '', '.release/approval.mjs --pr'));

    expect($snapshot)->not->toBeNull()
        ->and($snapshot['name'])->toContain('github.event.pull_request.number', 'github.event.pull_request.base.sha')
        ->and($snapshot['run'])->toContain('PR_BASE_SHA', 'PR_HEAD_SHA', '^{tree}')
        ->and($approval)->not->toBeNull()
        ->and($workflow['jobs']['ci']['permissions']['actions'])->toBe('read')
        ->and($approval['env']['PR_ACTION'])->toBe('${{ github.event.action }}')
        ->and($approval['run'])->toContain('--action "$PR_ACTION"')
        ->and($approval['if'])->toContain("github.event.pull_request.base.ref == 'main'")->not->toContain('github.event.pull_request.draft');
});

it('runs guarded cleanup only after publication and tagged changelog verification', function () {
    $workflow = Yaml::parseFile(dirname(__DIR__, 2).'/.github/workflows/release.yml');
    $steps = collect($workflow['jobs']['release']['steps']);
    $approvalIndex = $steps->search(fn ($step) => str_contains($step['run'] ?? '', '.release/approval.mjs --merge'));
    $publishIndex = $steps->search(fn ($step) => str_contains($step['run'] ?? '', 'gh release create'));
    $verifyIndex = $steps->search(fn ($step) => str_contains($step['run'] ?? '', '.release/publish-changelog.mjs'));
    $cleanupIndex = $steps->search(fn ($step) => str_contains($step['run'] ?? '', '.release/cleanup.mjs'));

    expect($approvalIndex)->not->toBeFalse()
        ->and($publishIndex)->not->toBeFalse()
        ->and($publishIndex)->toBeGreaterThan($approvalIndex)
        ->and($verifyIndex)->not->toBeFalse()
        ->and($cleanupIndex)->not->toBeFalse()
        ->and($cleanupIndex)->toBeGreaterThan($verifyIndex)
        ->and($verifyIndex)->toBeGreaterThan($publishIndex)
        ->and($steps[$cleanupIndex]['if'])->not->toContain('always(', 'failure(', 'cancelled(')
        ->and($steps[$cleanupIndex]['run'])->toContain('--release-file', '--open-prs-file', '-f base=', '-f head=');
});

it('requires real NPM integration as part of the aggregate CI gate', function () {
    $workflow = Yaml::parseFile(dirname(__DIR__, 2).'/.github/workflows/main.yml');
    $integration = $workflow['jobs']['integration'];
    $gate = $workflow['jobs']['ci'];
    $gateStep = $gate['steps'][0];
    $composer = json_decode(file_get_contents(dirname(__DIR__, 2).'/composer.json'), true);
    $liveStep = collect($integration['steps'])->firstWhere('name', 'Test real NPM API');

    expect($integration['strategy']['matrix']['npm'])->toBe(['2.16.0', '2.17.1'])
        ->and($integration['strategy']['matrix']['php'])->toBe(['8.4', '8.5'])
        ->and($integration['strategy']['matrix']['laravel'])->toBe(['12.*', '13.*'])
        ->and($integration['services']['npm']['image'])->toBe('jc21/nginx-proxy-manager:${{ matrix.npm }}')
        ->and($integration['services']['npm']['volumes'])->toContain('/data', '/etc/letsencrypt')
        ->and($integration['env'])->not->toHaveKey('NPM_TEST_URL')
        ->and($liveStep['env']['NPM_TEST_URL'])->toBe('http://127.0.0.1:${{ job.services.npm.ports[\'81\'] }}')
        ->and(implode("\n", array_column($integration['steps'], 'run')))->toContain('composer test:integration')
        ->and($composer['scripts']['test'])->toContain('--exclude-group=integration')
        ->and($composer['scripts']['test:integration'])->toContain('--group=integration')
        ->and($gate['name'])->toBe('CI gate')
        ->and($gate['if'])->toBe('always()')
        ->and($gate['needs'])->toContain('quality', 'release-tooling', 'test', 'integration');

    foreach ($gate['needs'] as $job) {
        $expression = '${{ needs.'.$job.'.result }}';
        $variable = array_search($expression, $gateStep['env'], true);
        expect($variable)->not->toBeFalse();
        expect($gateStep['run'])->toContain('test "$'.$variable.'" = success');
    }
});

it('requires all runtime checks unless release tooling verifies metadata-only preparation', function () {
    $workflow = Yaml::parseFile(dirname(__DIR__, 2).'/.github/workflows/main.yml');
    $gate = $workflow['jobs']['ci']['steps'][0];
    $full = [
        'RELEASE_TOOLING_RESULT' => 'success',
        'QUALITY_RESULT' => 'success',
        'TEST_RESULT' => 'success',
        'INTEGRATION_RESULT' => 'success',
        'METADATA_ONLY' => 'false',
    ];
    foreach (['quality', 'test', 'integration'] as $name) {
        expect($workflow['jobs'][$name]['if'])->toContain("!cancelled() && needs.release-tooling.outputs.metadata_only != 'true'");
    }

    $short = array_replace($full, [
        'QUALITY_RESULT' => 'skipped',
        'TEST_RESULT' => 'skipped',
        'INTEGRATION_RESULT' => 'skipped',
        'METADATA_ONLY' => 'true',
    ]);

    foreach ([
        [$full, true],
        [$short, true],
        [array_replace($full, ['INTEGRATION_RESULT' => 'failure']), false],
        [array_replace($short, ['RELEASE_TOOLING_RESULT' => 'failure']), false],
        [array_replace($full, ['RELEASE_TOOLING_RESULT' => 'failure']), false],
        [array_replace($short, ['METADATA_ONLY' => 'false']), false],
        [array_replace($short, ['TEST_RESULT' => 'cancelled']), false],
        [array_replace($full, ['QUALITY_RESULT' => 'skipped']), false],
    ] as [$environment, $expected]) {
        $process = new Process(['bash', '-c', $gate['run']], env: $environment);
        $process->run();
        expect($process->isSuccessful())->toBe($expected);
    }
});
