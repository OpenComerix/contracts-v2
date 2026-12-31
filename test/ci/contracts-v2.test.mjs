import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';
import hosting from '../../registry/hosting-v1.json' with { type: 'json' };
import { projectHostingWorkflow } from '../../scripts/ci/hosting-history-v1.mjs';
import { checkIngressMetadata } from '../../tools/architecture/electronic-history.mjs';
import { createGitReader } from '../../tools/architecture/git-source.mjs';

const root = path.resolve(import.meta.dirname, '../..');
const git = (...args) => execFileSync('git', [
  '-c', 'safe.directory=' + root.replaceAll('\\', '/'), '-C', root, '--no-replace-objects', ...args,
], { encoding: 'utf8' }).trim();
const sh = process.platform === 'win32'
  ? path.resolve(git('--exec-path'), '../../..', 'bin/sh.exe') : 'sh';
const workflowPath = '.github/workflows/ci.yml';
const original = createGitReader()(root, 'd5632446074aec371e51d1a5b02b776d8859d625');
const publishedV2 = createGitReader()(root, 'a9884fd62ed099ed936ad63266bc9bb860cc2953');
const historic = parse(original(workflowPath).toString('utf8'));
const workflow = parse(readFileSync(path.join(root, workflowPath), 'utf8'));
const scope = workflow.jobs.validation_scope;
const guard = scope.steps[0];
const mode = scope.steps.find(step => step.id === 'scope');
const verify = scope.steps.find(step => step.id === 'verify_checkout');
const execute = (step, overrides) => spawnSync(sh, ['-c', step.run], {
  env: { ...process.env, ...overrides }, encoding: 'utf8', cwd: root,
});
const destination = hosting.github;
const guardEnv = {
  GITHUB_SERVER_URL: destination.server,
  GITHUB_REPOSITORY: destination.repository,
  GITHUB_REPOSITORY_ID: destination.repositoryId,
  GITHUB_REPOSITORY_OWNER: destination.owner,
  GITHUB_REPOSITORY_OWNER_ID: destination.ownerId,
  EVENT_REPOSITORY: destination.repository,
  EVENT_REPOSITORY_ID: destination.repositoryId,
  EVENT_OWNER: destination.owner,
  EVENT_OWNER_ID: destination.ownerId,
  EVENT_PRIVATE: String(destination.visibility !== 'public'),
  EVENT_FORK: String(destination.fork),
  GITHUB_REF: destination.ref,
  GITHUB_EVENT_NAME: destination.event,
};

test('hosting identifies the public destination and preserves historical registry provenance', () => {
  assert.deepEqual(hosting, {
    formatVersion: 1,
    sourceRepository: 'opencomerix/contracts',
    github: {
      server: 'https://github.com', repository: 'OpenComerix/contracts-v2',
      repositoryId: '1518401274', owner: 'OpenComerix', ownerId: '350052534',
      visibility: 'public', fork: false, ref: 'refs/heads/dev', event: 'workflow_dispatch',
    },
  });
  const registry = JSON.parse(original('registry/contracts.json'));
  assert.equal(registry.sourceRepository, hosting.sourceRepository);
  const current = JSON.parse(readFileSync(path.join(root, 'registry/contracts.json')));
  assert.equal(current.sourceRepository, hosting.sourceRepository);
  const tagged = registry.contracts.filter(row => row.tag);
  assert(tagged.length > 0);
  for (const row of tagged) {
    assert.equal(git('rev-parse', 'refs/tags/' + row.tag), row.tagObject);
    assert.equal(git('rev-parse', 'refs/tags/' + row.tag + '^{commit}'), row.commit);
  }
});

test('only the public V2 manual dev entry can grant read access to the job graph', () => {
  assert.deepEqual(Object.keys(workflow.on), ['workflow_dispatch']);
  assert.deepEqual(workflow.on.workflow_dispatch.inputs.sales_only, historic.on.workflow_dispatch.inputs.sales_only);
  assert.deepEqual(workflow.permissions, {});
  assert.deepEqual(scope.if.split(/\s*&&\s*/), [
    `github.server_url == '${destination.server}'`,
    `github.repository == '${destination.repository}'`,
    `github.repository_id == '${destination.repositoryId}'`,
    `github.repository_owner_id == '${destination.ownerId}'`,
    "toJSON(github.event.repository.private) == 'false'",
    "toJSON(github.event.repository.fork) == 'false'",
    `github.ref == '${destination.ref}'`,
    `github.event_name == '${destination.event}'`,
  ]);
  assert.deepEqual(guard.env, {
    EVENT_REPOSITORY: '${{ github.event.repository.full_name }}',
    EVENT_REPOSITORY_ID: '${{ toJSON(github.event.repository.id) }}',
    EVENT_OWNER: '${{ github.event.repository.owner.login }}',
    EVENT_OWNER_ID: '${{ toJSON(github.event.repository.owner.id) }}',
    EVENT_PRIVATE: '${{ toJSON(github.event.repository.private) }}',
    EVENT_FORK: '${{ toJSON(github.event.repository.fork) }}',
  });
  assert.equal(guard.shell, 'sh');
  assert.equal(execute(guard, guardEnv).status, 0);
  for (const key of Object.keys(guardEnv)) {
    assert.equal(execute(guard, { ...guardEnv, [key]: '' }).status, 1, key + ' missing');
  }
  const invalid = {
    GITHUB_SERVER_URL: ['https://ghe.example', 'HTTPS://github.com'],
    GITHUB_REPOSITORY: ['OpenComerix/contracts', 'Fork/contracts-v2', 'opencomerix/contracts-v2'],
    GITHUB_REPOSITORY_ID: ['1518401070'],
    GITHUB_REPOSITORY_OWNER: ['Fork', 'opencomerix'],
    GITHUB_REPOSITORY_OWNER_ID: ['1'],
    EVENT_REPOSITORY: ['OpenComerix/contracts'],
    EVENT_REPOSITORY_ID: ['null', '1518401070', '"1518401274"'],
    EVENT_OWNER: ['Fork'],
    EVENT_OWNER_ID: ['null', '1', '"350052534"'],
    EVENT_PRIVATE: ['true', 'null', '"false"'],
    EVENT_FORK: ['true', 'null', '"false"'],
    GITHUB_REF: ['refs/heads/Dev', 'refs/tags/dev', 'refs/pull/1/merge', 'dev'],
    GITHUB_EVENT_NAME: ['push', 'pull_request', 'pull_request_target', 'repository_dispatch', 'schedule'],
  };
  for (const [key, values] of Object.entries(invalid)) {
    for (const value of values) {
      assert.equal(execute(guard, { ...guardEnv, [key]: value }).status, 1, key + '=' + value);
    }
  }
});

test('declared SHA must match the Git checkout and the manual input selects the correct mode', t => {
  const head = git('rev-parse', 'HEAD');
  const checkout = { GITHUB_WORKSPACE: root.replaceAll('\\', '/') };
  assert.equal(execute(verify, { ...checkout, GITHUB_SHA: head }).status, 0);
  for (const sha of ['', '0'.repeat(40), head.toUpperCase()]) {
    assert.equal(execute(verify, { ...checkout, GITHUB_SHA: sha }).status, 1);
  }
  const directory = mkdtempSync(path.join(tmpdir(), 'contracts-v2-scope-'));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(tmpdir()));
    assert(path.basename(directory).startsWith('contracts-v2-scope-'));
    rmSync(directory, { recursive: true, force: true });
  });
  const output = path.join(directory, 'mode.txt');
  const summary = path.join(directory, 'summary.txt');
  assert.equal(mode.env.CONTRACTS_SALES_ONLY, '${{ toJSON(inputs.sales_only) }}');
  assert.equal(scope.outputs.mode, '${{ steps.scope.outputs.mode }}');
  for (const [input, expected] of [['false', 'full'], ['true', 'sales-only']]) {
    writeFileSync(output, '');
    writeFileSync(summary, '');
    assert.equal(execute(mode, {
      CONTRACTS_SALES_ONLY: input, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary,
    }).status, 0);
    assert.equal(readFileSync(output, 'utf8'), 'mode=' + expected + '\n');
    assert.equal(readFileSync(summary, 'utf8').includes('required for closure'), input === 'true');
  }
  for (const input of ['', 'null', '"true"', 'TRUE', '1']) {
    writeFileSync(output, '');
    assert.equal(execute(mode, {
      CONTRACTS_SALES_ONLY: input, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary,
    }).status, 1);
    assert.equal(readFileSync(output, 'utf8'), '');
  }
});

test('the registration comment leaves the published V2 workflow structure intact', () => {
  const published = publishedV2(workflowPath);
  const current = readFileSync(path.join(root, workflowPath));
  assert(!current.equals(published));
  assert.deepEqual(workflow, parse(published.toString('utf8')));
});

test('only the exact reviewed hosting workflows can provide earlier workflow bytes to historical gates', () => {
  const previous = original(workflowPath);
  const variants = [publishedV2(workflowPath), readFileSync(path.join(root, workflowPath))];
  for (const variant of variants) {
    const projected = checkIngressMetadata(workflowPath, variant);
    assert.deepEqual(projected, previous);
    projected.fill(0);
    assert.deepEqual(checkIngressMetadata(workflowPath, variant), previous);
    const unknown = Buffer.concat([variant, Buffer.from('\n# unknown change\n')]);
    assert.equal(projectHostingWorkflow(workflowPath, unknown), unknown);
    assert.throws(() => checkIngressMetadata(workflowPath, unknown), /CAE_INGRESS_METADATA/);
    assert.equal(projectHostingWorkflow('registry/contracts.json', variant), variant);
  }
  const empty = Buffer.alloc(0);
  assert.equal(projectHostingWorkflow(workflowPath, empty), empty);
  assert.throws(() => checkIngressMetadata(workflowPath, empty), /CAE_INGRESS_METADATA/);
});

test('the V2 scope protects all 22 former validation jobs and keeps their commands and artifact edges', () => {
  assert.deepEqual(Object.keys(workflow.jobs), Object.keys(historic.jobs));
  assert.equal(Object.keys(workflow.jobs).length, 23);
  assert(scope.steps.indexOf(guard) < scope.steps.findIndex(step => step.uses));
  assert(scope.steps.indexOf(verify) < scope.steps.indexOf(mode));
  for (const [id, job] of Object.entries(workflow.jobs)) {
    assert.deepEqual(job.permissions, { contents: 'read' }, id);
    const index = job.steps.findIndex(step => step.uses?.startsWith('actions/checkout@'));
    assert(index >= 0, id);
    const checkout = job.steps[index];
    assert.equal(checkout.uses, 'actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1', id);
    assert.deepEqual(checkout.with, {
      repository: destination.repository, ref: '${{ github.sha }}', 'fetch-depth': 0,
      'persist-credentials': false, submodules: false,
    }, id);
    assert.deepEqual(job.steps[index + 1], verify, id);
    if (id === 'validation_scope') continue;
    assert(job.needs.includes('validation_scope'), id);
    assert(!job.if.includes('always()'), id);
    const restored = structuredClone(job);
    delete restored.permissions;
    delete restored.steps[index].with.repository;
    delete restored.steps[index].with.ref;
    restored.steps.splice(index + 1, 1);
    for (const [index, step] of restored.steps.entries()) {
      if (historic.jobs[id].steps[index]?.if !== 'always()') continue;
      assert.equal(step.if, "always() && steps.verify_checkout.outcome == 'success'", id);
      step.if = 'always()';
    }
    assert.deepEqual(restored, historic.jobs[id], id);
  }
});
