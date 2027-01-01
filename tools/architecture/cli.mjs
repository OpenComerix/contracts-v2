import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  sha256,
  readJSON,
  readLocal,
  validateShape,
  validateConsumer,
  parseJSON,
  safePath,
} from './consumer-gate.mjs';
import {
  gitReader,
  worktreeReader,
  makeLock,
  impactForConsumer,
  parseSource,
  operationPointers,
} from './graph.mjs';
import { validateCoverage } from './registry.mjs';
import { applyFiles, checkPins, checkDisclosure, checkout, compareLocal, deriveIndex, encoded, generate, reviewTarget, withInputs } from './destination.mjs';
import { verifyDisclosure, verifyPublication } from './published.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const destination = { '--target': true, '--approval': true, '--directory': true };
const args = process.argv.slice(2),
  command = args.shift();
const options = {
  registry: {},
  consumers: { '--local': false, ...destination },
  verify: { '--output': true },
  index: { '--name': true, '--write': false },
  sync: { ...destination, '--write': false },
  impact: { '--revision': true, '--output': true },
  'import-published': { ...destination, '--write': false },
};
assert(Object.hasOwn(options, command), 'Unknown architecture command');
const seenOptions = new Set();
for (let i = 0; i < args.length; i++) {
  const key = args[i];
  assert(Object.hasOwn(options[command], key), 'Unknown option ' + key);
  assert(!seenOptions.has(key), 'Repeated option ' + key);
  seenOptions.add(key);
  if (options[command][key]) {
    assert(args[++i] && !args[i].startsWith('--'), 'Missing option value ' + key);
  }
}
const option = (name) => {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  assert(args[index + 1] && !args[index + 1].startsWith('--'), 'Missing option value ' + name);
  return args[index + 1];
};
const registry = readJSON(root, 'registry/contracts.json');
const index = command === 'index' ? null : readJSON(root, 'registry/consumers/index.json');
const manifestSchema = readJSON(root, 'registry/manifest-v1.schema.json');
const lockSchema = readJSON(root, 'registry/lock-v1.schema.json');
const json = (file, value) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
};
const git = (dir, ...rest) =>
  execFileSync('git', ['-C', dir, ...rest])
    .toString()
    .trim();
const checkRegistry = () => {
  assert.equal(registry.formatVersion, 1);
  assert.equal(registry.sourceRepository, 'opencomerix/contracts');
  assert.equal(
    new Set(registry.contracts.map((row) => row.id)).size,
    registry.contracts.length,
    'Duplicate contract id',
  );
  for (const descriptor of registry.contracts) {
    assert(
      descriptor.owner &&
        descriptor.capability &&
        descriptor.reasonForChange &&
        descriptor.purpose &&
        descriptor.retirement,
      'Missing ownership/evolution metadata',
    );
    assert(['active', 'historical', 'draft'].includes(descriptor.status), 'Unknown lifecycle');
    const bytes = gitReader(root, descriptor.commit)(descriptor.path);
    assert.equal(sha256(bytes), descriptor.sha256, 'Source provenance drift ' + descriptor.id);
    const source = parseSource(bytes, descriptor.path);
    assert.deepEqual(
      descriptor.operations,
      [...operationPointers(source).keys()],
      'Registered operation inventory drift',
    );
    if (source.openapi)
      assert.equal(source.info.version, descriptor.version, 'Registered OpenAPI version drift');
    assert.equal(
      new Set(descriptor.uriMappings.map((row) => row.uri)).size,
      descriptor.uriMappings.length,
      'Ambiguous external URI mapping',
    );
    for (const row of descriptor.uriMappings) {
      safePath(root, row.path);
      assert(
        registry.contracts.some((entry) => entry.path === row.path),
        'Unregistered URI mapping target',
      );
    }
    if (descriptor.tag) {
      assert.equal(
        git(root, 'rev-parse', descriptor.tag + '^{commit}'),
        descriptor.commit,
        'Tag commit drift',
      );
      assert.equal(
        git(root, 'rev-parse', descriptor.tag),
        descriptor.tagObject,
        'Annotated tag drift',
      );
    }
  }
  const baseline = gitReader(root, registry.baselineCommit);
  for (const file of registry.preservedFiles) {
    const source = baseline(file.path),
      checkout = readLocal(root, file.path);
    assert.equal(sha256(source), file.sha256, 'Published Git bytes drift ' + file.path);
    // Git bytes are authoritative. Windows clean checkouts can expand LF to CRLF.
    // Asset copies and lock hashes remain strict; this exception is only checkout EOL.
    assert(
      checkout.equals(source) ||
        Buffer.from(checkout.toString('utf8').replaceAll('\r\n', '\n')).equals(source),
      'Published artifact changed ' + file.path,
    );
  }
  const domains = new Set(
    [...registry.contracts, ...registry.planned].map((row) => row.domain),
  );
  for (const name of [...domains, 'consumers']) {
    const [file, expected] = deriveIndex(registry, name);
    assert(worktreeReader(root)(file).equals(expected), 'Index drift ' + file);
  }
  validateCoverage(index, registry.requiredConsumers);
  return {
    contracts: registry.contracts.length,
    preservedArtifacts: registry.preservedFiles.length,
    domains: domains.size,
    planned: registry.planned.length,
  };
};
const registeredSnapshot = (row) => {
  const file = 'registry/consumers/' + row.file;
  const bytes = worktreeReader(root)(file);
  checkDisclosure(root, file, bytes);
  const snapshot = verifySnapshot(parseJSON(bytes.toString('utf8')));
  assert.equal(snapshot.manifest.service, row.service, 'Consumer snapshot identity drift');
  return snapshot;
};
const verifySnapshot = (snapshot) => {
  assert.equal(snapshot.formatVersion, 1);
  assert(
    ['local-candidate', 'published'].includes(snapshot.publication),
    'Unknown snapshot lifecycle',
  );
  assert(/^[a-f0-9]{40}$/.test(snapshot.sourceCommit), 'Unresolved consumer revision');
  assert.equal(snapshot.sourceRepository, 'opencomerix/' + snapshot.manifest.service);
  validateShape(snapshot.manifest, manifestSchema);
  validateShape(snapshot.lock, lockSchema);
  assert.equal(
    snapshot.manifestSha256,
    sha256(JSON.stringify(snapshot.manifest, null, 2) + '\n'),
    'Snapshot manifest bytes drift',
  );
  assert.equal(
    snapshot.lockSha256,
    sha256(JSON.stringify(snapshot.lock, null, 2) + '\n'),
    'Snapshot lock bytes drift',
  );
  assert.equal(
    snapshot.lock.manifestSha256,
    snapshot.manifestSha256,
    'Snapshot admission drift',
  );
  assert.equal(snapshot.lock.service, snapshot.manifest.service);
  checkPins(registry, snapshot.manifest, snapshot.lock.entries);
  const regenerated = makeLock(
    root,
    snapshot.manifest,
    Buffer.from(JSON.stringify(snapshot.manifest, null, 2) + '\n'),
    registry,
    snapshot.lock.entries,
  );
  assert.equal(
    snapshot.lock.entries.length,
    regenerated.entries.length,
    'Snapshot dependency omitted',
  );
  for (let i = 0; i < regenerated.entries.length; i++)
    assert.deepEqual(
      snapshot.lock.entries[i],
      regenerated.entries[i],
      'Transitively resolved lock drift',
    );
  assert.equal(
    snapshot.lock.assets.length,
    regenerated.assets.length,
    'Snapshot asset omitted',
  );
  for (let i = 0; i < regenerated.assets.length; i++) {
    const expected = regenerated.assets[i],
      actual = snapshot.lock.assets[i];
    for (const [key, value] of Object.entries(expected))
      assert.equal(actual[key], value, 'Snapshot asset source drift');
    assert(/^[a-f0-9]{64}$/.test(actual.localSha256), 'Local hash missing');
    if (actual.representation === 'exact')
      assert.equal(actual.localSha256, actual.sourceSha256, 'Exact snapshot copy drift');
  }
  return snapshot;
};
function directed() {
  const published = command === 'import-published';
  const approvalPath = realpathSync(option('--target'));
  assert(!approvalPath.startsWith(root + path.sep), 'Keep approval outside Contracts');
  const target = reviewTarget(readFileSync(approvalPath), option('--approval'),
    readJSON(root, 'registry/hosting-v1.json'), published ? 'published' : 'local-candidate');
  const consumer = checkout(option('--directory'), target);
  if (published) verifyPublication(target, consumer.atCommit('.github/workflows/ci.yml'));
  const { files, snapshot } = generate(root, registry, target, consumer);
  verifySnapshot(snapshot);
  const write = args.includes('--write');
  if (published) {
    const row = index.consumers.find(item => item.service === target.module);
    assert(row, 'Missing public admission');
    for (const [file, bytes] of files) {
      assert(consumer.atCommit(file).equals(bytes), 'Published consumer files drift');
    }
    verifyDisclosure(target, snapshot);
    const file = 'registry/consumers/' + row.file;
    checkDisclosure(root, file, encoded(snapshot));
    applyFiles(root, new Map([[file, encoded(snapshot)]]), write);
  } else {
    if (command === 'consumers') {
      const row = index.consumers.find(item => item.service === target.module);
      compareLocal(snapshot, row && registeredSnapshot(row), consumer.atRevision);
    }
    applyFiles(consumer.base, files, write);
    validateConsumer(consumer.base);
  }
  console.log(JSON.stringify({ publication: target.publication, verified: true }));
}
if (command === 'index') {
  const entry = deriveIndex(registry, option('--name'));
  applyFiles(root, new Map([entry]), args.includes('--write'));
} else if (command === 'registry') console.log(JSON.stringify(checkRegistry()));
else if (command === 'sync' || command === 'import-published' || args.includes('--local')) {
  checkRegistry();
  try { directed(); }
  catch { throw new Error('Consumer verification failed. Check private approval, pins, files and CI.'); }
} else {
  assert(!Object.keys(destination).some(key => args.includes(key)), 'Private target requires --local');
  if (command !== 'impact') console.log(JSON.stringify(checkRegistry()));
  else validateCoverage(index, registry.requiredConsumers);
  const snapshots = index.consumers.map(registeredSnapshot);
  if (command !== 'impact') {
    const consumers = snapshots.map(snapshot => ({
      service: snapshot.manifest.service,
      publication: snapshot.publication,
      sourceCommit: snapshot.sourceCommit,
      dependencies: snapshot.lock.entries.length,
    }));
    console.log(JSON.stringify({ coverage: index.coverage, consumers }));
  }
  if (command !== 'consumers') {
    const revision = option('--revision') ?? 'WORKTREE';
    const read = revision === 'WORKTREE' ? worktreeReader(root) : gitReader(root, revision);
    const graph = snapshots.flatMap((snapshot) =>
      snapshot.lock.entries.map((entry) => ({
        service: snapshot.manifest.service,
        contract: entry.id,
        role: entry.role,
        version: entry.version,
        lockedCommit: entry.commit,
        operations: entry.operations,
        units: entry.units.map((unit) => unit.path + '#' + unit.pointer),
      })),
    );
    const report = {
      formatVersion: 1,
      candidate: revision,
      coverage: index.coverage,
      publication: index.lifecycle,
      automaticDispatch: false,
      graph,
      consumers: withInputs(read, shared => snapshots.map(snapshot => impactForConsumer(snapshot, registry, shared))),
    };
    const output = option('--output');
    if (output) json(safePath(root, output), report);
    console.log(JSON.stringify(report, null, 2));
    if (
      report.consumers.some((row) =>
        row.dependencies.some((dependency) =>
          ['unresolved', 'review-required'].includes(dependency.classification),
        ),
      )
    )
      process.exitCode = 2;
  }
}
