import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';

const workflowsDir = new URL('../.github/workflows/', import.meta.url);
const autoReleaseWorkflow = new URL('../.github/workflows/auto-release.yml', import.meta.url);
const ciWorkflow = new URL('../.github/workflows/ci.yml', import.meta.url);
const changelog = new URL('../CHANGELOG.md', import.meta.url);
const roadmap = new URL('../ROADMAP.md', import.meta.url);
const packageJson = new URL('../package.json', import.meta.url);
const readme = new URL('../README.md', import.meta.url);
const usageDoc = new URL('../docs/usage.md', import.meta.url);

const pinnedWorkflows = ['auto-release.yml', 'ci.yml', 'publish.yml'];

function usesLines(content) {
  return content
    .split(/\r?\n/)
    .filter((line) => /^\s*(?:-\s*)?uses:\s*\S/.test(line));
}

function triggerBlock(content) {
  const lines = content.split(/\r?\n/);
  const start = lines.indexOf('on:');
  assert.notEqual(start, -1, 'missing top-level on: block');

  const block = ['on:'];
  for (let i = start + 1; i < lines.length; i++) {
    if (lines[i].trim() === '' || !/^[ \t]/.test(lines[i])) break;
    block.push(lines[i]);
  }
  return block.join('\n');
}

function compareSemver(a, b) {
  const va = a.split('.').map(Number);
  const vb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if (va[i] !== vb[i]) return va[i] - vb[i];
  }
  return 0;
}

test('auto-release notes render changelog separator as real newlines', async () => {
  const workflow = await readFile(autoReleaseWorkflow, 'utf8');

  assert.match(workflow, /printf -v NOTES '%s\\n\\n\*\*Full Changelog\*\*/);
  assert.doesNotMatch(workflow, /NOTES="\$\{NOTES\}\\n\\n/);
});

test('README install examples match package.json version', async () => {
  const { version } = JSON.parse(await readFile(packageJson, 'utf8'));
  const content = await readFile(readme, 'utf8');

  assert.match(content, new RegExp(`\`${version}\` is the current working release`));
  assert.match(content, new RegExp(`pi install npm:pi-skill-shiori@${version}`));
  assert.match(content, new RegExp(`pi install -l npm:pi-skill-shiori@${version}`));
  assert.match(content, new RegExp(`pi install git:github.com/eiei114/pi-skill-shiori@v${version}`));
});

test('README tool examples document shiori_recommend and shiori_load_skill', async () => {
  const content = await readFile(readme, 'utf8');

  assert.match(content, /Shiori registers two tools:/);
  assert.match(content, /shiori_recommend\(\{ task: "browser scraping screenshot" \}\)/);
  assert.match(content, /shiori_load_skill\(\{ skill: "reddit-research" \}\)/);
});

test('docs bootstrap example documents skill-shiori.generated.yml path', async () => {
  const content = await readFile(usageDoc, 'utf8');

  assert.match(content, /\.pi\/skill-shiori\.generated\.yml/);
  assert.match(content, /copy the sections you want into `\.pi\/skill-shiori\.yml`/);
});

test('docs usage tool examples document shiori_recommend and shiori_load_skill', async () => {
  const content = await readFile(usageDoc, 'utf8');

  assert.match(content, /## Agent tools/);
  assert.match(content, /shiori_recommend\(\{ task: "browser scraping screenshot" \}\)/);
  assert.match(content, /shiori_load_skill\(\{ skill: "reddit-research" \}\)/);
});

test('CHANGELOG documents the current package version', async () => {
  const { version } = JSON.parse(await readFile(packageJson, 'utf8'));
  const content = await readFile(changelog, 'utf8');

  assert.match(content, new RegExp(`^## \\[${version.replace(/\./g, '\\.')}\\]`, 'm'));
});

test('CI does not install unused Bun runtime', async () => {
  const workflow = await readFile(ciWorkflow, 'utf8');

  assert.doesNotMatch(workflow, /setup-bun/);
});

test('workflows never use a floating major action tag', async () => {
  const entries = await readdir(workflowsDir);
  const workflowFiles = entries.filter((name) => name.endsWith('.yml')).sort();
  assert.ok(workflowFiles.length > 0, 'expected workflow files under .github/workflows');

  for (const name of workflowFiles) {
    const content = await readFile(new URL(name, workflowsDir), 'utf8');
    assert.doesNotMatch(
      content,
      /uses:\s*\S+@v\d/,
      `${name} still references an action by a floating major tag`,
    );
  }
});

test('pinned actions keep a commit SHA and a readable version comment', async () => {
  for (const name of pinnedWorkflows) {
    const content = await readFile(new URL(name, workflowsDir), 'utf8');
    const uses = usesLines(content);
    assert.ok(uses.length > 0, `${name} is expected to call at least one action`);

    for (const line of uses) {
      assert.match(
        line,
        /^\s*(?:-\s*)?uses:\s*[^\s@]+@[0-9a-f]{40}\s+#\s+v\d+\.\d+\.\d+\s*$/,
        `${name}: expected <action>@<40-char SHA> # vX.Y.Z, got: ${line.trim()}`,
      );
    }
  }
});

test('workflow triggers stay unchanged so a pin cannot add a publish path', async () => {
  const expected = new Map([
    ['ci.yml', 'on:\n  pull_request:\n  push:\n    branches: [main]'],
    ['auto-release.yml', 'on:\n  workflow_dispatch:'],
    [
      'publish.yml',
      [
        'on:',
        '  push:',
        '    tags:',
        "      - 'v*.*.*'",
        '  workflow_dispatch:',
        '    inputs:',
        '      ref:',
        "        description: 'Git ref to publish (defaults to selected ref)'",
        '        required: false',
        '        type: string',
      ].join('\n'),
    ],
  ]);

  for (const [name, block] of expected) {
    const content = await readFile(new URL(name, workflowsDir), 'utf8');
    assert.equal(triggerBlock(content), block, `${name}: on: triggers changed`);
  }
});

test('CI runs version:check on pull requests', async () => {
  const workflow = await readFile(ciWorkflow, 'utf8');

  const versionCheckStep = workflow
    .split(/\n(?=\s*- name: )/)
    .find((step) => step.includes('- name: Verify version bump policy'));
  assert.ok(versionCheckStep);
  assert.match(versionCheckStep, /if: github\.event_name == 'pull_request'/);
  assert.match(versionCheckStep, /BASE_REF: origin\/\$\{\{ github\.base_ref \}\}/);
  assert.match(versionCheckStep, /run: npm run version:check/);
});

test('ROADMAP reflects shipped version:check CI gate', async () => {
  const content = await readFile(roadmap, 'utf8');

  assert.match(
    content,
    /\| 2 \| Add `version:check` CI gate \(validate semver and CHANGELOG policy on pull requests\) \| none \| done \|/,
  );
  assert.match(content, /- \[x\] \*\*`version:check` CI gate\*\*/);
});

test('CHANGELOG Unreleased has no stale version references', async () => {
  const { version: current } = JSON.parse(await readFile(packageJson, 'utf8'));
  const content = await readFile(changelog, 'utf8');
  const unreleasedMatch = content.match(/^## Unreleased\r?\n([\s\S]*?)(?=\r?\n## \[)/m);
  assert.ok(
    unreleasedMatch,
    'CHANGELOG must contain an ## Unreleased section before the first release heading',
  );
  const unreleased = unreleasedMatch[1];

  for (const match of unreleased.matchAll(/\d+\.\d+\.\d+/g)) {
    const mentioned = match[0];
    assert.ok(
      compareSemver(mentioned, current) > 0,
      `Unreleased still references stale version ${mentioned}; current is ${current}`,
    );
  }
});
