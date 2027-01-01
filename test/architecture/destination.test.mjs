import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { applyFiles, checkDisclosure, checkPins, checkout, compareLocal, deriveIndex, encoded, generate, reviewTarget, withInputs } from '../../tools/architecture/destination.mjs';
import { readJSON, sha256, validateConsumer } from '../../tools/architecture/consumer-gate.mjs';
import { classifyImpact, impactForConsumer, resolveSelection, worktreeReader } from '../../tools/architecture/graph.mjs';
import { verifyPublication, verifyDisclosure } from '../../tools/architecture/published.mjs';
import { registeredRevision } from '../../scripts/ci/hosting-history-v1.mjs';

const root = path.resolve(import.meta.dirname, '../..');
const read = worktreeReader(root);
const registry = readJSON(root, 'registry/contracts.json');
const hosting = readJSON(root, 'registry/hosting-v1.json');
const stock = 'inventory.http.private.v1';
const selected = row => row.id === stock;
function sample(service = 'sales-pos') {
  const { manifest } = readJSON(root, 'registry/consumers/' + service + '.json');
  manifest.contracts = manifest.contracts.filter(selected);
  manifest.bindings = [];
  manifest.assets = manifest.assets.filter(a => a.contractId === stock);
  const target = {
    application: 'sample', repository: 'OpenComerix/sample-v2', module: service,
    path: 'modules/' + service, revision: '1'.repeat(40), publication: 'local-candidate',
    toolingRevision: registeredRevision, manifestSha256: sha256(encoded(manifest)), lockSha256: null,
  };
  const reader = file => {
    assert.equal(file, 'contracts.manifest.json');
    return encoded(manifest);
  };
  return { target, manifest, reader };
}

test('all indexes are reproducible without historical checkouts or rewrites', () => {
  const names = new Set([...registry.contracts, ...registry.planned].map(row => row.domain));
  for (const name of [...names, 'consumers']) {
    const [file, bytes] = deriveIndex(registry, name);
    assert.deepEqual(deriveIndex(registry, name), [file, bytes]);
    assert(read(file).equals(bytes));
  }
  assert.throws(() => deriveIndex(registry, '../inventory'));
  assert.throws(() => deriveIndex({ ...registry, requiredConsumers: ['sample', 'sample'] }, 'consumers'));
  for (const name of registry.requiredConsumers) {
    const file = 'registry/consumers/' + name + '.json';
    checkDisclosure(root, file, read(file));
    const changed = readJSON(root, file);
    changed.manifest.contracts[0].operations.push('unapproved');
    changed.manifestSha256 = changed.lock.manifestSha256 = sha256(encoded(changed.manifest));
    changed.lockSha256 = sha256(encoded(changed.lock));
    assert.throws(() => checkDisclosure(root, file, encoded(changed)), /not admitted/);
  }
  const reader = readJSON(root, 'registry/consumers/sales-pos.json');
  checkPins(registry, reader.manifest, reader.lock.entries);
  for (const field of ['commit', 'tag', 'tagObject', 'root', 'version']) {
    const pins = structuredClone(reader.lock.entries);
    pins[0][field] = 'unexpected';
    assert.throws(() => checkPins(registry, reader.manifest, pins));
  }
  assert.throws(() => checkPins(registry, reader.manifest, reader.lock.entries.slice(1)));
});

test('separate modules in one application retain their exact selections, assets and tools', t => {
  const cache = new Map();
  for (const [service, count, role] of [['gateway-bff', 9, 'consumer'], ['sales-pos', 1, 'consumer'], ['inventory', 12, 'producer']]) {
    const { target, reader, manifest } = sample(service);
    const decision = encoded(target);
    assert.deepEqual(reviewTarget(decision, sha256(decision), hosting, 'local-candidate'), target);
    const first = generate(root, registry, target, { read: reader });
    const second = generate(root, registry, target, { read: reader });
    assert.deepEqual(first, second);
    const [entry] = first.snapshot.lock.entries;
    assert.equal(entry.commit, '7cd2b548fb909c5eff47d0319c162c498ee68e92');
    assert.equal(entry.operations.length, count);
    assert.equal(entry.role, role);
    assert.equal(first.files.size, manifest.assets.length + 5);
    cache.set(service, first);
    assert.throws(() => generate(root, registry, { ...target, module: 'another' }, { read: reader }));
    assert.throws(() => generate(root, registry, { ...target, lockSha256: '0'.repeat(64) },
      { read: reader, atCommit: () => encoded(first.snapshot.lock) }), /Unapproved lock/);
    if (service !== 'sales-pos') continue;
    const folder = mkdtempSync(path.join(tmpdir(), 'destination-'));
    t.after(() => {
      assert.equal(path.dirname(folder), path.resolve(tmpdir()));
      assert(path.basename(folder).startsWith('destination-'));
      rmSync(folder, { recursive: true, force: true });
    });
    writeFileSync(path.join(folder, 'contracts.manifest.json'), encoded(manifest));
    for (const [file, bytes] of first.files) {
      const filename = path.join(folder, file);
      mkdirSync(path.dirname(filename), { recursive: true });
      writeFileSync(filename, bytes);
    }
    assert.equal(validateConsumer(folder).dependencies, 1);
    applyFiles(folder, first.files, false);
    for (const [file, bytes] of first.files) {
      const filename = path.join(folder, file);
      writeFileSync(filename, 'changed');
      assert.throws(() => applyFiles(folder, first.files, false), /drift/);
      assert.equal(readFileSync(filename, 'utf8'), 'changed');
      writeFileSync(filename, bytes);
    }
  }
  const sales = cache.get('sales-pos').snapshot;
  const gateway = cache.get('gateway-bff').snapshot;
  assert.deepEqual(sales.lock.entries[0].operations, ['getInventorySaleStockResult']);
  assert(!gateway.lock.entries[0].operations.includes('getInventorySaleStockResult'));
  const { target, manifest, reader } = sample();
  manifest.contracts[0].operations.push(...gateway.lock.entries[0].operations);
  assert.throws(() => generate(root, registry, target, { read: reader }), /Intent/);
  assert.throws(() => checkPins(registry, manifest, sales.lock.entries), /Selection changed/);
  manifest.contracts.push(manifest.contracts[0]);
  assert.throws(() => checkPins(registry, manifest, []), /Ambiguous/);
});

test('a new synchronous scope detects missing and changed files after reuse', () => {
  const { target, reader } = sample('inventory');
  const { snapshot } = generate(root, registry, target, { read: reader });
  let leaked;
  const files = new Map();
  withInputs(file => {
    assert(!files.has(file));
    files.set(file, read(file));
    return files.get(file);
  }, shared => {
    leaked = shared;
    for (let n = 0; n < 10; n++) assert.deepEqual(impactForConsumer(snapshot, registry, shared).dependencies, []);
    const [name, bytes] = [...files][0];
    shared(name).fill(0);
    assert.deepEqual(shared(name), bytes);
  });
  assert.throws(() => leaked('inventory/index.json'), /Expired/);
  assert(files.size > 1);
  const missing = [...files.keys()].at(-1);
  for (const mutation of [undefined, Buffer.from('{')]) {
    const result = withInputs(file => file === missing ? mutation : read(file),
      shared => impactForConsumer(snapshot, registry, shared));
    assert.equal(result.dependencies[0].classification, 'unresolved');
  }
});

test('adding a separate operation preserves the old reader but an incompatible response does not', () => {
  const descriptor = { path: 'inventory/http/private/v1/sample.json', version: '1.0.0', uriMappings: [] };
  const schemaPath = 'inventory/http/private/v1/sample-schema.json';
  const response = { $ref: './sample-schema.json' };
  const operation = (operationId, schema) => ({ get: { operationId, responses: {
    200: { description: 'OK', content: { 'application/json': { schema } } },
  } } });
  const doc = { openapi: '3.1.0', info: { version: descriptor.version },
    paths: { '/k1/fixtures/status': operation('getK1SampleStatus', response) } };
  const schema = { type: 'object', required: ['status'], additionalProperties: false,
    properties: { status: { const: 'ready' } } };
  const readSample = file => {
    if (file === descriptor.path) return encoded(doc);
    assert.equal(file, schemaPath);
    return encoded(schema);
  };
  const request = { version: descriptor.version, operations: ['getK1SampleStatus'], pointers: [] };
  const resolve = (dependency = request) => resolveSelection(readSample, descriptor, dependency, registry);
  const old = resolve();
  assert.throws(() => resolveSelection(file => {
    assert.equal(file, descriptor.path);
    return encoded(doc);
  }, descriptor, request, registry));
  assert.throws(() => resolve({ ...request, version: '2.0.0' }));
  assert.throws(() => resolve({ ...request, pointers: ['/absent'] }));
  assert.throws(() => resolve({ ...request, operations: ['getK1SampleDetails'] }));
  doc.paths['/k1/fixtures/details'] = operation('getK1SampleDetails',
    { type: 'object', required: ['kind'], additionalProperties: false, properties: { kind: { const: 'sample' } } });
  assert.equal(classifyImpact(old, resolve()), 'none');
  assert.notEqual(resolve({ ...request, operations: ['getK1SampleDetails'] }).runtimeSha256, old.runtimeSha256);
  schema.properties.status = { type: 'integer' };
  assert.equal(classifyImpact(old, resolve()), 'review-required');
});

test('only an approved public disclosure from the latest complete consumer run may be imported', () => {
  const { target, reader } = sample();
  const { snapshot, files } = generate(root, registry, target, { read: reader });
  const workflow = encoded({ jobs: { sample: { steps: [{ run: 'true' }] } } });
  const row = { id: 101, run_attempt: 2, head_branch: 'dev', head_sha: target.revision,
    path: '.github/workflows/ci.yml', workflow_id: 44, event: 'push', status: 'completed', conclusion: 'success',
    repository: { id: 99, full_name: target.repository }, head_repository: { id: 99, full_name: target.repository } };
  const run = id => ({ ...row, id, html_url: 'https://github.com/' + target.repository + '/actions/runs/' + id });
  const jobs = Array.from({ length: 101 }, (_, index) => ({ id: index + 1, name: 'suite-' + index,
    run_id: 101, run_attempt: 2, head_sha: target.revision, status: 'completed', conclusion: 'success' }));
  snapshot.publication = 'published';
  const admission = { ...target, lockSha256: snapshot.lockSha256, publication: 'published',
    disclosureSha256: sha256(encoded(snapshot)), ci: { event: 'push', run: 101, attempt: 2, repositoryId: 99,
      workflowId: 44, workflowSha256: sha256(workflow), jobs: jobs.map(job => job.name) } };
  const approved = encoded(admission);
  assert.deepEqual(reviewTarget(approved, sha256(approved), hosting, 'published'), admission);
  for (const key of ['module', 'application', 'repository', 'path', 'revision', 'manifestSha256', 'publication']) {
    assert.throws(() => reviewTarget(encoded({ ...admission, [key]: 'other' }), sha256(approved), hosting, 'published'));
  }
  assert.throws(() => reviewTarget(approved, sha256(approved), hosting, 'local-candidate'));
  const regenerated = generate(root, registry, admission, { read: reader, atCommit: file => file === 'contracts.manifest.json' ? reader(file) : files.get(file) });
  assert.deepEqual(snapshot, regenerated.snapshot);
  verifyDisclosure(admission, snapshot);
  assert.throws(() => verifyDisclosure(admission, { ...snapshot, private: true }));
  const verify = mutate => {
    let pageCount = 0;
    verifyPublication(admission, workflow, url => {
      const page = Number(new URL(url, 'https://api.github.com').searchParams.get('page'));
      const reply = url.includes('/runs?')
        ? { total_count: 101, workflow_runs: page === 1 ? Array.from({ length: 100 }, (_, i) => run(i + 1)) : [run(101)] }
        : { total_count: 101, jobs: structuredClone(page === 1 ? jobs.slice(0, 100) : jobs.slice(100)) };
      pageCount++;
      mutate?.(reply, pageCount);
      return reply;
    });
    assert.equal(pageCount, 6);
  };
  verify();
  for (const step of [2, 6]) assert.throws(() => verify((r, n) => { if (step === n) r.workflow_runs = [run(102)]; }));
  for (const key of ['head_sha', 'path', 'workflow_id', 'html_url', 'head_branch', 'event', 'run_attempt', 'status', 'conclusion'])
    assert.throws(() => verify((r, n) => { if (n === 2) r.workflow_runs[0][key] = 'other'; }));
  for (const key of ['run_id', 'run_attempt', 'head_sha', 'name', 'conclusion', 'status'])
    assert.throws(() => verify((r, n) => { if (n === 4) r.jobs[0][key] = 'skipped'; }));
  for (const step of [1, 2, 3, 4, 5, 6])
    assert.throws(() => verify((r, n) => { if (step === n) r.total_count = 102; }));
});

function workspace(t) {
  const parent = realpathSync(tmpdir());
  const folder = mkdtempSync(path.join(parent, 'contracts-target-'));
  t.after(() => {
    assert.equal(path.dirname(folder), parent);
    assert(path.basename(folder).startsWith('contracts-target-'));
    rmSync(folder, { recursive: true, force: true });
  });
  return folder;
}

test('directed verification follows the registered Git revision when local HEAD advances', t => {
  const repo = workspace(t);
  const git = (...args) => execFileSync('git', [
    '-C', repo, '-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false',
    '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'core.hooksPath=' + path.join(repo, 'no-hooks'), ...args,
  ], { windowsHide: true }).toString().trim();
  git('init', '-q', '-b', 'dev');
  git('remote', 'add', 'origin', 'https://github.com/OpenComerix/sample-v2.git');
  const { target, reader } = sample();
  const { files, snapshot } = generate(root, registry, target, { read: reader });
  const module = path.join(repo, target.path);
  const put = (file, bytes) => {
    mkdirSync(path.dirname(path.join(module, file)), { recursive: true });
    writeFileSync(path.join(module, file), bytes);
  };
  put('contracts.manifest.json', reader('contracts.manifest.json'));
  for (const [file, bytes] of files) put(file, bytes);
  git('add', '--all');
  git('commit', '-qm', 'Consumer publication');
  const admitted = { ...snapshot, sourceCommit: git('rev-parse', 'HEAD'), publication: 'published' };
  git('commit', '--allow-empty', '-qm', 'Advance without changing the selection');
  const local = { ...target, revision: git('rev-parse', 'HEAD'), lockSha256: admitted.lockSha256 };
  const consumer = checkout(repo, local);
  const refreshed = generate(root, registry, local, consumer);
  assert.notEqual(local.revision, admitted.sourceCommit);
  compareLocal(refreshed.snapshot, admitted, consumer.atRevision);
  compareLocal(refreshed.snapshot, refreshed.snapshot, consumer.atRevision);
  assert.throws(() => compareLocal(refreshed.snapshot, undefined, consumer.atRevision), /Missing/);
  assert.throws(() => compareLocal(refreshed.snapshot, snapshot, consumer.atRevision), /export drift/);
  assert.throws(() => compareLocal({ ...refreshed.snapshot, lockSha256: 'a'.repeat(64) },
    admitted, consumer.atRevision), /export drift/);
  assert.throws(() => compareLocal(refreshed.snapshot, { ...admitted, sourceCommit: 'b'.repeat(40) },
    consumer.atRevision));
  put('contracts.manifest.json', encoded({ ...admitted.manifest, service: 'different' }));
  git('add', '--all');
  git('commit', '-qm', 'Different intent');
  assert.throws(() => compareLocal(refreshed.snapshot, {
    ...admitted, sourceCommit: git('rev-parse', 'HEAD'),
  }, consumer.atRevision), /provenance drift/);
});

test('existing local and published tooling retain their exact historical records', () => {
  const { target, reader } = sample();
  const { files, snapshot } = generate(root, registry, target, { read: reader });
  const provenance = '.contracts/provenance.json';
  for (const [publication, sourceBaseCommit] of [
    ['local-candidate', registry.baselineCommit], ['published', registeredRevision],
  ]) {
    const history = { ...JSON.parse(files.get(provenance)), publication, sourceBaseCommit };
    const bytes = Buffer.from(JSON.stringify(history) + '\n');
    const existing = { ...target, lockSha256: snapshot.lockSha256 };
    const run = input => generate(root, registry, existing, {
      read: reader, atCommit: file => file === provenance ? input : files.get(file),
    });
    assert.deepEqual(run(bytes).files.get(provenance), bytes);
    const altered = structuredClone(history);
    altered.files[0].sha256 = '0'.repeat(64);
    assert.throws(() => run(encoded(altered)), /Unreviewed tooling/);
    assert.throws(() => run(undefined));
  }
});

test('invalid evidence gates or consumer bindings reject both modes before writing', t => {
  const folder = workspace(t);
  const binding = { path: 'src/operations.ts', kind: 'gateway-operation-registry', contractId: stock };
  const good = Buffer.from("operationId: 'getInventorySaleStockResult'");
  for (const publication of ['local-candidate', 'published']) {
    for (const fault of ['empty-gates', 'missing', 'wrong-operation', 'duplicate']) {
      const { target, manifest } = sample();
      manifest.bindings = [binding];
      if (fault === 'empty-gates') manifest.contracts[0].gates = [];
      const bytes = encoded(manifest);
      const intent = { ...target, manifestSha256: sha256(bytes) };
      const readInput = file => {
        if (file === 'contracts.manifest.json') return bytes;
        if (file === binding.path) {
          if (fault === 'missing') throw Error('Missing binding');
          if (fault === 'wrong-operation') return Buffer.from("operationId: 'wrong'");
          if (fault === 'duplicate') return Buffer.concat([good, good]);
          return good;
        }
        throw Error('Unexpected read');
      };
      const readLocal = file => file === binding.path ? good : bytes;
      const verify = () => {
        const owner = publication === 'published'
          ? { read: readLocal, atCommit: readInput } : { read: readInput };
        const { files } = generate(root, registry, { ...intent, publication }, owner);
        applyFiles(folder, files, true);
      };
      assert.throws(verify, /Missing evidence gate|Missing binding|operation drift|Duplicate observed/);
      assert.deepEqual(readdirSync(folder), []);
    }
  }
});
