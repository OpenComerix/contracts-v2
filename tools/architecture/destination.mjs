import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { lstatSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { canonical, parseJSON, readJSON, readLocal, safePath, sha256, validateShape } from './consumer-gate.mjs';
import { gitReader, makeLock } from './graph.mjs';
import { domainIndex, validateCoverage, verifyLocalSnapshot } from './registry.mjs';
import { registeredRevision } from '../../scripts/ci/hosting-history-v1.mjs';

const immutable = /^[a-f0-9]{40}$/;
const digest = /^[a-f0-9]{64}$/;
const identifier = /^[a-z][a-z0-9-]+$/;
const parse = bytes => parseJSON(bytes.toString('utf8'));
export const encoded = value => Buffer.from(JSON.stringify(value, null, 2) + '\n');
const manifestPath = 'contracts.manifest.json';
const lockPath = 'contracts.lock.json';
const tooling = [
  ['tools/architecture/consumer-gate.mjs', '.contracts/gate.mjs'],
  ['registry/manifest-v1.schema.json', '.contracts/manifest-v1.schema.json'],
  ['registry/lock-v1.schema.json', '.contracts/lock-v1.schema.json'],
];

// Public admissions are manual. A later decision can replace one export by its
// reviewed SHA-256 without disclosing any private checkout or workflow details.
const disclosures = Object.freeze({});
export function checkDisclosure(root, file, bytes) {
  assert(/^registry\/consumers\/[a-z][a-z0-9-]+\.json$/.test(file), 'Invalid export path');
  const expected = disclosures[file] ?? sha256(gitReader(root, registeredRevision)(file));
  assert(sha256(bytes) === expected, 'Public export not admitted');
}

export function deriveIndex(registry, name) {
  if (name === 'consumers') {
    const index = {
      formatVersion: 1,
      lifecycle: 'local-candidate',
      coverage: 'Ten known consumers including Tax Compliance. External consumers remain unknown.',
      consumers: registry.requiredConsumers.map(service => ({
        service, file: service + '.json',
        // Historical index metadata only. Never use this field to find a checkout.
        localDirectory: (service === 'web-pos' ? 'frontend/' : 'services/') + service,
      })),
    };
    validateCoverage(index, registry.requiredConsumers);
    return ['registry/consumers/index.json', encoded(index)];
  }
  assert(identifier.test(name) && [...registry.contracts, ...registry.planned]
    .some(row => row.domain === name), 'Unknown domain');
  return [name + '/index.json', encoded(domainIndex(registry, name))];
}

// Only synchronous readers of a single candidate share bytes. There is no
// worktree state across invocations, exceptions or calls to the returned reader.
export function withInputs(read, verify) {
  const inputs = new Map();
  let open = true;
  try {
    const result = verify(file => {
      assert(open, 'Expired input scope');
      if (!inputs.has(file)) inputs.set(file, Buffer.from(read(file)));
      return Buffer.from(inputs.get(file));
    });
    assert(typeof result?.then !== 'function', 'Asynchronous input scope');
    return result;
  } finally {
    open = false;
    inputs.clear();
  }
}

const selectionKey = row => row.id + ':' + row.role;
export function checkPins(registry, manifest, entries, { allowAddition = false } = {}) {
  const requests = new Map(manifest.contracts.map(row => [selectionKey(row), row]));
  assert.equal(requests.size, manifest.contracts.length, 'Ambiguous selection');
  const pins = new Set();
  for (const pin of entries) {
    const key = selectionKey(pin);
    assert(!pins.has(key), 'Ambiguous pin');
    pins.add(key);
    const request = requests.get(key);
    assert(request && request.version === pin.version, 'Missing or changed pin');
    assert.deepEqual(request.operations, pin.operations, 'Selection changed for admitted pin');
    assert.deepEqual(request.pointers, pin.pointers, 'Pointers changed for admitted pin');
    const admitted = registry.contracts.filter(row => row.id === pin.id);
    assert.equal(admitted.length, 1, 'Ambiguous or unknown admission');
    const [descriptor] = admitted;
    assert(descriptor.path === pin.root && ['commit', 'tag', 'tagObject', 'version']
      .every(field => descriptor[field] === pin[field]), 'Unapproved pin');
  }
  assert(allowAddition || pins.size === requests.size, 'Omitted pin');
  for (const request of requests.values()) {
    const admitted = registry.contracts.filter(row => row.id === request.id);
    assert(admitted.length === 1 && admitted[0].version === request.version,
      'Unknown, incompatible or ambiguous version');
  }
}

function safeRelative(file) {
  assert(typeof file === 'string' && file.split('/').every(part =>
    /^[a-zA-Z0-9_.@-]+$/.test(part) && !/[. ]$/.test(part) &&
    !/^(?:\.git|\.github|node_modules|con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(part)),
  'Unsafe destination');
}
export function reviewTarget(bytes, approval, hosting, publication) {
  assert(sha256(bytes) === approval, 'Destination approval drift');
  const target = parse(bytes);
  const published = publication === 'published';
  assert(published || publication === 'local-candidate');
  assert.deepEqual(Object.keys(target).sort(), [
    'module', 'application', 'repository', 'revision', 'path', 'manifestSha256',
    'publication', 'lockSha256', 'toolingRevision',
    ...(published ? ['ci', 'disclosureSha256'] : []),
  ].sort(), 'Incomplete or unexpected approval');
  assert(target.publication === publication && typeof target.module === 'string' && typeof target.application === 'string' &&
    typeof target.revision === 'string' && typeof target.toolingRevision === 'string' &&
    identifier.test(target.module) &&
    identifier.test(target.application) && immutable.test(target.revision) &&
    immutable.test(target.toolingRevision) && digest.test(target.manifestSha256) &&
    (digest.test(target.lockSha256) || (!published && target.lockSha256 === null)),
  'Incomplete destination');
  assert(hosting.github.server === 'https://github.com' && hosting.github.owner === 'OpenComerix' &&
    hosting.github.ref === 'refs/heads/dev' &&
    target.repository === hosting.github.owner + '/' + target.application + '-v2' &&
    target.repository !== hosting.github.repository, 'Unapproved repository');
  if (target.path !== '.') safeRelative(target.path);
  if (published) assert(digest.test(target.disclosureSha256), 'Disclosure review required');
  return target;
}

const git = (dir, ...args) => execFileSync('git', ['-C', dir, '--no-replace-objects', ...args],
  { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
export function checkout(directory, target) {
  const dir = realpathSync(directory);
  const command = (...args) => git(dir, ...args).toString().trim();
  assert(realpathSync(command('rev-parse', '--show-toplevel')) === dir, 'Wrong checkout root');
  const remote = command('remote', 'get-url', 'origin').replace(/\.git$/, '');
  assert(['https://github.com/', 'git@github.com:'].some(prefix =>
    remote === prefix + target.repository), 'Checkout identity mismatch');
  assert(command('rev-parse', '--verify', target.revision + '^{commit}') === target.revision,
    'Missing consumer revision');
  const local = target.publication === 'local-candidate';
  if (local) assert(command('rev-parse', 'HEAD') === target.revision, 'Candidate base drift');
  const prefix = target.path === '.' ? '' : target.path + '/';
  const atRevision = (revision, file) => {
    assert(immutable.test(revision), 'Invalid consumer revision');
    const workflow = file === '.github/workflows/ci.yml';
    if (!workflow) safeRelative(file);
    const name = workflow ? file : prefix + file;
    assert(/^100(?:644|755) blob /.test(command('ls-tree', revision, '--', name)),
      'Consumer blob missing or linked');
    return git(dir, 'show', revision + ':' + name);
  };
  if (target.lockSha256 === null) {
    assert(!command('ls-tree', target.revision, '--', prefix + lockPath), 'Existing pins required');
  }
  const base = local ? realpathSync(path.join(dir, prefix)) : undefined;
  if (local) assert(base === path.join(dir, target.path), 'Redirected module');
  const atCommit = file => atRevision(target.revision, file);
  return { base, atCommit, atRevision, read: local ? file => readLocal(base, file) : atCommit };
}


// Validate owner evidence before producing any output. The copied gate checks
// the materialized consumer again, independently of these input checks.
function validateIntent(manifest, read) {
  for (const row of manifest.contracts)
    assert(row.gates.length && row.gates.every(gate => gate.trim()), 'Missing evidence gate');
  for (const binding of manifest.bindings) {
    safeRelative(binding.path);
    const selected = manifest.contracts.filter(row =>
      row.id === binding.contractId && row.role === 'consumer');
    assert.equal(selected.length, 1, 'Ambiguous operation binding');
    const source = read(binding.path).toString('utf8');
    let ids;
    if (binding.kind === 'gateway-operation-registry') {
      ids = [...source.matchAll(/operationId:\s*'([^']+)'/g)].map(match => match[1]);
    } else {
      const start = source.indexOf('export const UI_OPERATION_CONTRACTS');
      assert(start >= 0, 'Missing UI matrix');
      const end = source.indexOf('\n});', start);
      assert(end > start, 'Unterminated UI matrix');
      ids = [...source.slice(start, end).matchAll(/^  ([A-Za-z]\w*):\s*\{/gm)].map(match => match[1]);
    }
    assert.equal(new Set(ids).size, ids.length, 'Duplicate observed operation');
    assert.deepEqual(ids.sort(), [...selected[0].operations].sort(), 'Manifest/runtime operation drift');
  }
}

export function compareLocal(snapshot, registered, atRevision) {
  assert(registered, 'Missing registered export');
  verifyLocalSnapshot(snapshot, registered, revision => {
    const intent = atRevision(revision, manifestPath);
    const pins = atRevision(revision, lockPath);
    const manifest = parse(intent);
    return {
      formatVersion: 1, publication: 'published', sourceRepository: 'opencomerix/' + manifest.service,
      sourceCommit: revision, manifestSha256: sha256(intent), lockSha256: sha256(pins),
      manifest, lock: parse(pins),
    };
  });
}

// The recorded base of a local copy can predate the first commit containing
// the tooling. It must never be promoted or rewritten by a refresh.
function toolingRecord(root, registry, target, atCommit, files) {
  const path = '.contracts/provenance.json';
  const current = {
    formatVersion: 1, sourceRepository: registry.sourceRepository,
    publication: 'local-candidate', sourceBaseCommit: target.toolingRevision, files,
  };
  if (target.lockSha256 === null) return encoded(current);
  const bytes = atCommit(path), prior = parse(bytes);
  assert(['local-candidate', 'published'].includes(prior.publication) &&
    typeof prior.sourceBaseCommit === 'string' && immutable.test(prior.sourceBaseCommit),
  'Invalid tooling provenance');
  assert.deepEqual(prior, { ...current, publication: prior.publication, sourceBaseCommit: prior.sourceBaseCommit },
    'Unreviewed tooling history');
  if (prior.publication === 'published') {
    const published = gitReader(root, prior.sourceBaseCommit);
    for (const file of files)
      assert.equal(sha256(published(file.sourcePath)), file.sha256, 'Published tooling drift');
  }
  return bytes;
}

export function generate(root, registry, target, { read, atCommit }) {
  const published = target.publication === 'published';
  if (published) read = atCommit;
  const manifestBytes = read(manifestPath);
  assert(sha256(manifestBytes) === target.manifestSha256, 'Intent not approved');
  const manifest = parse(manifestBytes);
  validateShape(manifest, readJSON(root, 'registry/manifest-v1.schema.json'));
  assert(manifest.service === target.module && encoded(manifest).equals(manifestBytes),
    'Module or canonical manifest drift');
  validateIntent(manifest, read);
  let pins = [];
  if (target.lockSha256 !== null) {
    const bytes = atCommit(lockPath);
    assert(sha256(bytes) === target.lockSha256, 'Unapproved lock');
    const base = parse(bytes);
    validateShape(base, readJSON(root, 'registry/lock-v1.schema.json'));
    assert(base.service === target.module, 'Foreign pins');
    pins = base.entries;
  }
  checkPins(registry, manifest, pins, { allowAddition: !published });
  const lock = makeLock(root, manifest, manifestBytes, registry, pins);
  const files = new Map();
  const reserved = new Set([manifestPath, lockPath, 'package.json', '.contracts/provenance.json',
    ...tooling.map(([, file]) => file), ...manifest.bindings.map(row => row.path.toLowerCase())]);
  for (const asset of lock.assets) {
    const file = asset.destination;
    safeRelative(file);
    assert(!reserved.has(file.toLowerCase()) && (!file.startsWith('.') || file.startsWith('.contracts/')) && /\.(?:json|yaml)$/.test(file),
      'Duplicate or reserved asset');
    reserved.add(file.toLowerCase());
    const entries = lock.entries.filter(row => row.id === asset.contractId);
    assert.equal(new Set(entries.map(row => row.commit)).size, 1, 'Ambiguous asset pin');
    const original = gitReader(root, entries[0].commit)(asset.sourcePath);
    let bytes = original;
    if (asset.representation === 'json-format') {
      // Keep an explicitly formatted copy only when its semantics match.
      try { bytes = read(file); }
      catch (error) {
        if (published || error.code !== 'ENOENT') throw error;
        bytes = encoded(parse(original));
      }
      assert(sha256(canonical(parse(bytes))) === asset.semanticSha256, 'Changed formatted copy');
    }
    asset.localSha256 = sha256(bytes);
    files.set(file, bytes);
  }
  validateShape(lock, readJSON(root, 'registry/lock-v1.schema.json'));
  const lockBytes = encoded(lock);
  if (published) assert(sha256(lockBytes) === target.lockSha256, 'Published lock drift');
  files.set(lockPath, lockBytes);
  const tool = gitReader(root, target.toolingRevision);
  const provenance = tooling.map(([sourcePath, destination]) => {
    const bytes = tool(sourcePath), current = readLocal(root, sourcePath);
    assert(bytes.equals(current) || bytes.equals(Buffer.from(current.toString().replaceAll('\r\n', '\n'))),
    'Unreviewed tooling');
    files.set(destination, bytes);
    return { sourcePath, destination, sha256: sha256(bytes) };
  });
  files.set('.contracts/provenance.json', toolingRecord(root, registry, target, atCommit, provenance));
  const snapshot = {
    formatVersion: 1, publication: target.publication,
    sourceRepository: 'opencomerix/' + target.module, sourceCommit: target.revision,
    manifestSha256: target.manifestSha256, lockSha256: sha256(lockBytes), manifest, lock,
  };
  return { files, snapshot };
}

export function applyFiles(base, files, write) {
  const root = realpathSync(base);
  const pending = [];
  for (const [file, bytes] of files) {
    safeRelative(file);
    const destination = safePath(root, file);
    let current = root;
    for (const part of file.split('/')) {
      current = path.join(current, part);
      const stat = lstatSync(current, { throwIfNoEntry: false });
      if (!stat) continue;
      assert(!stat.isSymbolicLink() && (current === destination
        ? stat.isFile() && stat.nlink === 1 : stat.isDirectory()), 'Unsafe output');
    }
    const exists = lstatSync(destination, { throwIfNoEntry: false });
    if (exists && readLocal(root, file).equals(bytes)) continue;
    assert(write && !process.env.CI && !process.env.GITHUB_ACTIONS, 'Derived bytes drift');
    pending.push({ destination, bytes, exists });
  }
  for (const { destination, bytes, exists } of pending) {
    mkdirSync(path.dirname(destination), { recursive: true });
    writeFileSync(destination, bytes, { flag: exists ? 'w' : 'wx' });
  }
}
