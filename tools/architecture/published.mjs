import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { parse } from 'yaml';
import { sha256 } from './consumer-gate.mjs';
import { encoded } from './destination.mjs';

function github(endpoint) {
  return JSON.parse(execFileSync('gh', ['api', '--hostname', 'github.com', '--method', 'GET', endpoint],
    { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, maxBuffer: 16 * 1024 * 1024 }));
}

function allPages(query, endpoint, field) {
  const rows = new Map();
  let count;
  for (let page = 1; ; page++) {
    const reply = query(endpoint + (endpoint.includes('?') ? '&' : '?') + 'per_page=100&page=' + page);
    count ??= reply.total_count;
    assert(Number.isSafeInteger(count) && count > 0 && reply.total_count === count &&
      Array.isArray(reply[field]) && reply[field].length === Math.min(100, count - rows.size),
    'Incomplete CI pagination');
    for (const row of reply[field]) {
      assert(Number.isSafeInteger(row.id) && row.id > 0 && !rows.has(row.id), 'Ambiguous CI record');
      rows.set(row.id, row);
    }
    if (rows.size === count) return [...rows.values()];
  }
}

const workflowPath = '.github/workflows/ci.yml';
// Only the running process sees GitHub responses. Never persist raw CI data.
export function verifyPublication(target, workflowBytes, query = github) {
  const { ci, repository, revision } = target;
  assert(target.publication === 'published' && ['push', 'workflow_dispatch'].includes(ci.event) &&
    [ci.run, ci.attempt, ci.repositoryId, ci.workflowId].every(value => Number.isSafeInteger(value) && value > 0) &&
    Array.isArray(ci.jobs) && ci.jobs.length > 0 &&
    ci.jobs.every(value => typeof value === 'string' && value.trim().length) &&
    new Set(ci.jobs).size === ci.jobs.length, 'Incomplete CI decision');
  assert(sha256(workflowBytes) === ci.workflowSha256, 'Consumer workflow drift');
  const workflow = parse(workflowBytes.toString('utf8'));
  assert(workflow.jobs && Object.keys(workflow.jobs).length > 0 &&
    !JSON.stringify(workflow.jobs).includes('"continue-on-error":'), 'Unapproved workflow');
  const api = '/repos/' + repository + '/actions/';
  const current = () => {
    const runs = allPages(query, api + 'workflows/ci.yml/runs?branch=dev&head_sha=' + revision, 'workflow_runs');
    for (const run of runs) {
      assert(run.repository.full_name === repository && run.repository.id === ci.repositoryId &&
        run.head_repository.id === ci.repositoryId && run.head_repository.full_name === repository &&
        run.head_branch === 'dev' && run.head_sha === revision && run.path === workflowPath &&
        run.workflow_id === ci.workflowId && run.html_url === 'https://github.com/' + repository +
          '/actions/runs/' + run.id, 'Wrong consumer run');
    }
    const run = runs.reduce((latest, row) => row.id > latest.id ? row : latest);
    assert(run.id === ci.run && run.run_attempt === ci.attempt && run.event === ci.event &&
      run.status === 'completed' && run.conclusion === 'success', 'Wrong or incomplete consumer run');
  };
  current();
  const jobs = allPages(query, api + 'runs/' + ci.run + '/attempts/' + ci.attempt + '/jobs', 'jobs');
  assert.deepEqual(jobs.map(job => job.name).sort(), [...ci.jobs].sort(), 'Incomplete CI coverage');
  for (const job of jobs) {
    assert(job.run_id === ci.run && job.run_attempt === ci.attempt && job.head_sha === revision &&
      job.status === 'completed' && job.conclusion === 'success', 'Wrong or unsuccessful consumer job');
  }
  current();
}

export function verifyDisclosure(target, snapshot) {
  assert(target.publication === 'published' && snapshot.publication === 'published' &&
    snapshot.sourceCommit === target.revision && snapshot.manifest.service === target.module &&
    snapshot.manifestSha256 === target.manifestSha256 && snapshot.lockSha256 === target.lockSha256 &&
    sha256(encoded(snapshot)) === target.disclosureSha256, 'Export not approved for disclosure');
}
