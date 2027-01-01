import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { encoded, generate } from '../../tools/architecture/destination.mjs';
import { gitReader, operationPointers, parseSource, worktreeReader } from '../../tools/architecture/graph.mjs';
import { sha256 } from '../../tools/architecture/consumer-gate.mjs';

// In-memory probes only. A generated reader is not evidence of runtime activation.
const root = path.resolve(import.meta.dirname, '../..');
const base = '5831d4f839e83444a9cf23734a1f2a72a28f45e4';
const original = gitReader(root, base);
const live = worktreeReader(root);
const registry = JSON.parse(live('registry/contracts.json'));
const admitted = JSON.parse(original('registry/contracts.json')).contracts;
function descriptor(id) {
  const rows = registry.contracts.filter(row => row.id === id);
  assert.equal(rows.length, 1, id);
  assert.deepEqual(rows[0], admitted.find(row => row.id === id), id);
  assert.equal(rows[0].status, id === 'identity.onboarding.v1' ? 'historical' : 'active');
  return rows[0];
}
function document(id) {
  const file = descriptor(id).path;
  return parseSource(live(file), file);
}
function select(id, role, operations = [], pointers = operations.length ? [] : ['']) {
  return { id, role, version: descriptor(id).version, operations, pointers,
    purpose: 'Check compatibility of retained messages.',
    gates: ['node --test test/architecture/message-readers.test.mjs'] };
}
function probe(service, contracts, assets = []) {
  const manifest = encoded({ formatVersion: 1, service, contracts, assets, bindings: [] });
  const run = () => generate(root, registry, {
    application: 'sample', module: service, revision: '1'.repeat(40), publication: 'local-candidate',
    toolingRevision: base, manifestSha256: sha256(manifest), lockSha256: null,
  }, { read(file) {
    if (file === 'contracts.manifest.json') return manifest;
    throw Object.assign(new Error('No prior assets'), { code: 'ENOENT' });
  } });
  const first = run();
  assert.deepEqual(run().files, first.files);
  for (const row of first.snapshot.lock.entries) {
    assert.equal(row.commit, descriptor(row.id).commit);
    for (const file of row.files) assert.equal(sha256(live(file.path)), file.sha256, file.path);
  }
  return first.snapshot.lock;
}

const mail = 'notifications.send-email-verification';
const device = 'notifications.send-device-approval';
const auth = ['issueInternalServiceToken', 'getInternalIdentityJwks'];
const material = ['getEmailVerificationDeliveryMaterial', 'getOwnerDeviceApprovalDeliveryMaterial'];

test('directed delivery retains both commands, local results and scoped material operations', () => {
  const published = JSON.parse(original('registry/consumers/notifications.json'));
  const receiver = probe('receiver', published.manifest.contracts, published.manifest.assets);
  assert.deepEqual(receiver.entries, published.lock.entries);
  const semantic = ({ localSha256, ...asset }) => asset;
  assert.deepEqual(receiver.assets.map(semantic), published.lock.assets.map(semantic));
  const sender = probe('sender', [
    select(mail + '.v1', 'producer'), select(device + '.v1', 'producer'),
    select('identity.internal-auth.v1', 'producer', auth),
    select('identity.onboarding.v2', 'semantic-owner', material),
  ]);
  for (const row of sender.entries.slice(0, 3)) {
    const reader = receiver.entries.find(entry => entry.id === row.id && entry.role === 'consumer');
    assert.equal(row.commit, reader.commit);
    assert.equal(row.selectionSha256, reader.selectionSha256);
  }
  assert.deepEqual(receiver.entries.filter(row => row.role === 'local-result').map(row => row.id),
    [mail + '.result.v1', device + '.result.v1']);
  const before = document('identity.onboarding.v1');
  const after = document('identity.onboarding.v2');
  assert.deepEqual(receiver.entries.find(row => row.id === 'identity.onboarding.v1').operations, material);
  for (const id of material) {
    const at = operationPointers(before).get(id);
    assert(at && at.endsWith('/get'));
    assert.equal(operationPointers(after).get(id), at);
    const route = at.split('/')[2].replaceAll('~1', '/');
    assert.deepEqual(before.paths[route], after.paths[route]);
  }
  for (const name of ['Uuid', 'DeviceApprovalDeliveryMaterial', 'DeliveryMaterial'])
    assert.deepEqual(before.components.schemas[name], after.components.schemas[name]);
  assert.deepEqual(before.components.securitySchemes.serviceToService, after.components.securitySchemes.serviceToService);
  // Matching success shapes do not make the entire error closure interchangeable.
  assert.notDeepEqual(before.components.schemas.Problem, after.components.schemas.Problem);
  const partial = probe('receiver', [select('identity.onboarding.v1', 'consumer', material.slice(0, 1))]);
  assert.notEqual(partial.entries[0].selectionSha256,
    receiver.entries.find(row => row.id === 'identity.onboarding.v1').selectionSha256);
});

for (const name of [mail, device]) test(name + ' binds expiry, intent and result to the original', () => {
  const example = suffix => JSON.parse(live('commands/examples/' + name + suffix + '.example.json'));
  const command = example('.v1');
  const schema = document(name + '.v1');
  const fields = (schema.allOf?.[1] ?? schema).properties;
  const success = example('.result.succeeded.v1');
  const failure = example('.result.failed-retryable.v1');
  const expires = Date.parse(command.payload.expires_at);
  // Cross-document invariants on the public examples, in addition to schema validation.
  function matches(input, result, now) {
    return ['producer', 'target', 'command_type', 'schema_version'].every(key => input[key] === fields[key].const)
      && now < Date.parse(input.payload.expires_at)
      && input.organization_id === (input.payload.organization_id ?? null)
      && input.command_id === result.command_id && result.causation_id === input.command_id
      && input.correlation_id === result.correlation_id
      && result.result_type === name + '.result.v1' && result.producer === input.target
      && ['notification_intent_id', 'organization_id', 'device_id'].every(key => input.payload[key] === result.payload[key]);
  }
  assert.equal(fields.payload.additionalProperties, false);
  assert.deepEqual(Object.keys(command.payload).sort(), fields.payload.required.toSorted());
  assert.equal(success.status, 'succeeded');
  assert.equal(success.payload.delivery_status, 'queued');
  assert.equal(success.retryable, false);
  assert.equal(failure.status, 'failed');
  assert.equal(failure.retryable, true);
  assert.equal(failure.error_code, failure.payload.failure_code);
  for (const result of [success, failure]) {
    assert(matches(structuredClone(command), result, expires - 1));
    assert(!matches(command, result, expires));
    assert(!matches({ ...command, schema_version: 2 }, result, expires - 1));
    assert(!matches({ ...command, organization_id: command.command_id }, result, expires - 1));
    assert(!matches(command, { ...result, causation_id: command.correlation_id }, expires - 1));
    const changed = { ...command.payload, notification_intent_id: command.command_id };
    assert(!matches({ ...command, payload: changed }, result, expires - 1));
  }
});

const flow = 'fiscal.cae-flow.v5';
const environments = ['homologation', 'production'];
const commands = environments.flatMap(env => ['/operations/issue_' + env, '/channels/commands_' + env]);
const notices = environments.flatMap(env =>
  ['/operations/authorized_' + env, '/operations/rejected_' + env, '/channels/events_' + env]);
const workload = 'identity.internal-auth.v20';
const commandIngress = 'fiscal.cae-command-ingress.v1';
const noticeIngress = 'sales.cae-notice-ingress.v1';
const intent = 'sales.cae-intention.v3';
const result = 'fiscal.cae-result.v3';

const legacy = 'fiscal.cae-flow.v4';
const recovery = 'identity.internal-auth.v18';
const policy = 'fiscal.cae-policy.v5';
const receipt = 'fiscal.cae-ingress.schema.v1';
const credential = 'identity.electronic-workload.schema.v20';
const token = '/paths/~1internal~1identity~1oauth~1token/post/';
const deliveryProfiles = token + 'x-cae-ingress-workloads-v20';
const originalProfiles = token + 'x-electronic-invoicing-workloads';
const purposes = ['getCaeIntention', 'authorizeCaeStep_reserve', 'authorizeCaeStep_mark', 'getCaeResult'];

// Scope the synthetic peers to the shared recovery operations, not to every
// profile used by either application for unrelated work.
function profiles(id, extension, required) {
  const rows = document(id).paths['/internal/identity/oauth/token'].post[extension.slice(token.length)];
  return required.flatMap(purpose => environments.map(environment => {
    const matches = rows.flatMap((row, i) => row.purpose === purpose && row.environment === environment ? [i] : []);
    assert.equal(matches.length, 1, purpose + '/' + environment);
    const profile = rows[matches[0]];
    assert.equal(profile.operationId, purpose.split('_')[0]);
    assert.equal(profile.profile, 'CAE_' + environment.toUpperCase());
    const salesCalls = ['getCaeResult', 'deliverCaeCommand'].includes(purpose);
    assert.equal(profile.caller, salesCalls ? 'sales-pos' : 'fiscal-arca');
    assert(profile.audience.startsWith(salesCalls ? 'fiscal-arca.' : 'sales-pos.'));
    return extension + '/' + matches[0];
  }));
}

function delivery(service, original) {
  const issuer = service === 'issuer';
  const authority = service === 'authority';
  const sends = issuer ? 'consumer' : 'producer';
  const receives = issuer ? 'producer' : 'consumer';
  const role = authority ? 'producer' : 'consumer';
  const shared = [select(recovery, role, auth, authority ? [originalProfiles] : original)];
  const previous = [];
  const next = [
    select(workload, role, auth, [deliveryProfiles]),
    select(credential, 'validation', [], ['/$defs']),
    select(policy, 'consumer', [], authority ? ['/authentication', '/limits', '/profiles'] : ['']),
  ];
  if (!authority) {
    shared.push(select(intent, sends, ['getCaeIntention', 'authorizeCaeStep']),
      select(result, receives, ['getCaeResult']));
    previous.push(select(legacy, sends, [], commands), select(legacy, receives, [], notices));
    next.push(select(flow, sends, [], commands), select(flow, receives, [], notices),
      select(commandIngress, receives, ['deliverCaeCommand']),
      select(noticeIngress, sends, ['deliverCaeNotice']),
      select(receipt, 'validation', [], ['/$defs']));
  }
  return { shared, previous, next };
}

// An obligation keeps the exact selected reader, including its environment,
// authority and recovery path, even after new admissions have stopped.
function covered(replicas, retained, next = []) {
  return replicas.length > 0 && replicas.every(rows => [...retained, ...next].every(required =>
    rows.some(row => row.id === required.id && row.role === required.role && row.version === required.version
      && isDeepStrictEqual(row.operations, required.operations) && isDeepStrictEqual(row.pointers, required.pointers)
      && row.commit === required.commit && row.selectionSha256 === required.selectionSha256
      && row.runtimeSha256 === required.runtimeSha256)));
}

function transition(service, original) {
  const { shared, previous, next } = delivery(service, original);
  const read = selections => probe(service, selections).entries;
  const prior = read([...shared, ...previous]);
  const current = read([...shared, ...next]);
  const both = read([...shared, ...previous, ...next]);
  assert(covered([prior, both], prior));
  assert(!covered([prior, both], prior, current));
  assert(covered([both, both], prior, current));
  // Stopping new work does not release outstanding obligations.
  const retained = [...prior, ...current];
  assert(!covered([both, prior], retained));
  if (previous.length) assert(!covered([both, current], retained));
  assert(covered([both, current], current));
  for (const missing of both) {
    const reduced = both.filter(row => row !== missing);
    assert(!covered([both, reduced], retained), service + '/' + missing.id);
    if (shared.some(row => row.id === missing.id)) {
      assert(!covered([both, reduced], prior));
      assert(!covered([both, reduced], current));
    }
  }

  const role = service === 'authority' ? 'producer' : 'consumer';
  const invalid = [
    select(workload, role, auth), // Same OAuth operations, missing delivery profiles.
    select(credential, 'validation'), // A root selection broadens the declared schema scope.
    select(recovery, role, auth, original.slice(0, -1)),
  ];
  if (service === 'authority') invalid.push(select(policy, 'consumer'));
  else invalid.push(
    select(receipt, 'validation'),
    select(flow, 'consumer', [], service === 'seller' ? notices.slice(0, 3) : commands.slice(0, 2)),
    select(intent, service === 'seller' ? 'producer' : 'consumer', ['getCaeIntention']),
  );
  for (const replacement of read(invalid)) {
    const expected = both.find(row => row.id === replacement.id && row.role === replacement.role);
    assert.equal(expected.commit, replacement.commit);
    assert.notEqual(expected.selectionSha256, replacement.selectionSha256);
    const changed = both.map(row => row === expected ? replacement : row);
    assert(!covered([both, changed], retained), service + '/' + replacement.id);
    assert(!covered([both, changed], current));
    if (replacement.id === recovery || replacement.id === intent) assert(!covered([both, changed], prior));
  }
  assert(!covered([both, both.map(row => ({ ...row, role: 'validation' }))], retained));
  return both;
}

test('delivery and recovery keep independent profiles through transition and rollback at every peer', () => {
  const original = profiles(recovery, originalProfiles, purposes);
  assert.deepEqual(original, [46, 47, 48, 49, 50, 51, 78, 79].map(i => originalProfiles + '/' + i));
  const ingress = profiles(workload, deliveryProfiles, ['deliverCaeCommand', 'deliverCaeNotice']);
  assert.deepEqual(ingress, [0, 1, 2, 3].map(i => deliveryProfiles + '/' + i));
  const sales = transition('seller', original);
  const fiscal = transition('issuer', original);
  const identity = transition('authority', original);
  for (const sender of [...sales, ...fiscal, ...identity].filter(row => row.role === 'producer')) {
    const peers = [workload, recovery].includes(sender.id) ? [sales, fiscal] : [sales.includes(sender) ? fiscal : sales];
    for (const peer of peers) {
      const reader = peer.find(row => row.id === sender.id && row.role === 'consumer');
      assert.equal(reader.commit, sender.commit);
      if (sender.id === recovery) {
        assert.deepEqual(sender.pointers, [originalProfiles]);
        assert.deepEqual(reader.pointers, original);
        assert.deepEqual(reader.operations, sender.operations);
      } else assert.equal(reader.selectionSha256, sender.selectionSha256);
    }
  }
  const channels = document(flow).channels;
  const oldChannels = document(legacy).channels;
  assert.equal(Object.keys(channels).length, 4);
  for (const [channel, current] of Object.entries(channels)) {
    const previous = oldChannels[channel];
    assert.deepEqual(previous.messages, current.messages);
    assert.notEqual(previous.address, current.address);
    assert.equal(current['x-transport'], 'private-https-mtls');
    assert.equal(current['x-queue-owner'], current['x-consumer']);
  }
});
