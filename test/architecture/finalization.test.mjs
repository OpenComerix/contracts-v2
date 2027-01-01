import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { encoded, generate } from '../../tools/architecture/destination.mjs';
import { gitReader, operationPointers, parseSource, worktreeReader } from '../../tools/architecture/graph.mjs';
import { pointer, sha256 } from '../../tools/architecture/consumer-gate.mjs';

// Compatibility probes, never published consumer selections or activation flags.
const root = path.resolve(import.meta.dirname, '../..');
const base = '0f2f6ce5c75b58c1f1b4f09ddabb169aa05c43ca';
const original = gitReader(root, base);
const live = worktreeReader(root);
const registryFile = 'registry/contracts.json';
const admitted = JSON.parse(original(registryFile)).contracts;
const registry = JSON.parse(live(registryFile));
const json = 'application/json';
const sequence = 'application/json-seq';
const iana = 'sales.f1-14e.iana.http-';
const delegated = [
  ['sales.f1-10d.pos-sales-v2', 'sales.f1-10d.pos-sales-internal-v2',
    'identity.f1-10d.identity-sales-authority-v1', 'identity.f1-14e.private.identity-sales-temporal-authority-v1'],
  [iana + 'public.pos-sales-v3', iana + 'private.pos-sales-internal-v3',
    'identity.f1-14e.iana.http-private.identity-sales-authority-v2',
    'identity.f1-14e.iana.http-private.identity-sales-temporal-authority-v2'],
  ['sales.checkout-context.http-public.v4', 'sales.checkout-context.http-private.v4',
    'identity.sales-authority.http.v3', 'identity.sales-temporal-authority.http.v3'],
];
const reads = iana + 'public.sales-browser-reads-v3';
const entry = 'identity.sales-entry-authority.http.v4';
const continuation = 'identity.sales-continuation-authority.http.v5';
const priorEntry = 'sales.finalization-entry.http.v5';
const streaming = 'sales.finalization-stream.http-public.v5';
const duplex = 'sales.finalization-stream.http-private.v6';
const resolved = [6, 7, 8].map(version => ({
  version,
  submit: 'sales.resolved-sale.public.v' + version,
  receive: 'sales.resolved-sale.private.v' + (version + 1),
  recover: 'sales.resolved-sale.history.v' + version,
  lookup: 'sales.resolved-sale.internal.v' + (version + 1),
  authority: 'identity.resolved-sale.authority.v' + version,
  workload: 'identity.internal-auth.v' + ({ 6: 13, 7: 17, 8: 18 })[version],
  policy: 'sales.resolved-sale.policy.v' + version,
  intent: 'sales.resolved-sale.intent.v' + version,
  reader: 'sales.resolved-sale.read.v' + version,
}));
const descriptor = id => {
  const matches = registry.contracts.filter(row => row.id === id);
  assert.equal(matches.length, 1, id);
  assert.deepEqual(matches[0], admitted.find(row => row.id === id), 'Unreviewed source ' + id);
  assert.equal(matches[0].status, 'active');
  return matches[0];
};
const document = id => {
  const file = descriptor(id).path;
  return parseSource(live(file), file);
};
function operation(id, name) {
  const doc = document(id);
  const at = operationPointers(doc).get(name);
  assert(at, id + ' missing ' + name);
  const op = pointer(doc, at);
  return { ...op, security: op.security ?? doc.security };
}
const submitSale = 'finalizeOnlineSale';
const submitEntry = 'finalizeOnlineSaleWithEntryAuthority';
const delegate = 'createSalesDelegation';
const check = 'checkSalesAuthorization';
const authorize = 'createSalesEntryAuthorization';
const temporal = 'checkSalesTemporalAuthorization';
const resume = 'checkSalesContinuationAuthority';
const lookups = ['getSaleFinalization', 'getCompletedSale'];
const startHistory = 'createSalesHistoryReadSession';
const pageHistory = 'readSalesHistoryFacts';
const resumeSale = 'resumeSaleFinalization';
const recovery = [...lookups, startHistory, pageHistory, resumeSale];

// Use the generator in memory. Each probe selects its own operations, even
// when two probes share an authority descriptor or differ only in role.
function probe(service, selections) {
  const contracts = selections.map(([id, role, ...operations]) => ({
    id, role, version: descriptor(id).version, operations, pointers: operations.length ? [] : [''],
    purpose: 'Check retained sale finalization compatibility.',
    gates: ['node --test test/architecture/finalization.test.mjs'],
  }));
  const bytes = encoded({ formatVersion: 1, service, contracts, assets: [], bindings: [] });
  const target = {
    application: 'sample', module: service, revision: '1'.repeat(40), publication: 'local-candidate',
    toolingRevision: base, manifestSha256: sha256(bytes), lockSha256: null,
  };
  return generate(root, registry, target, { read(file) {
    assert.equal(file, 'contracts.manifest.json');
    return bytes;
  } });
}
function verifyFiles(entries, read) {
  for (const row of entries) {
    assert.equal(row.commit, descriptor(row.id).commit);
    for (const file of row.files) {
      assert.equal(sha256(read(file.path)), file.sha256, 'Unreviewed dependency ' + file.path);
    }
  }
}
function destinations() {
  const browser = [], seller = [], identity = [], gateway = [];
  for (const [front, back, authority, time] of delegated) {
    browser.push([front, 'consumer', submitSale]);
    gateway.push([back, 'consumer', submitSale], [authority, 'consumer', delegate]);
    seller.push([back, 'producer', submitSale], [authority, 'consumer', check], [time, 'consumer', temporal]);
    identity.push([authority, 'producer', delegate, check], [time, 'producer', temporal]);
  }
  browser.push([reads, 'consumer', ...lookups], [streaming, 'consumer', submitSale]);
  gateway.push([priorEntry, 'consumer', submitEntry], [duplex, 'consumer', submitEntry]);
  seller.push([duplex, 'producer', submitEntry], [entry, 'consumer', authorize], [continuation, 'consumer', resume]);
  identity.push([entry, 'producer', authorize], [continuation, 'producer', resume]);
  for (const row of resolved) {
    browser.push([row.submit, 'consumer', submitSale], [row.recover, 'consumer', ...recovery]);
    gateway.push([row.authority, 'consumer', delegate], [row.receive, 'consumer', submitEntry],
      [row.recover, 'producer', ...recovery], [row.lookup, 'consumer', ...recovery]);
    seller.push([row.receive, 'producer', submitEntry], [row.lookup, 'producer', ...recovery],
      [row.authority, 'consumer', check, authorize, temporal, resume],
      [row.policy, 'validation'], [row.intent, 'validation'], [row.reader, 'validation']);
    identity.push([row.authority, 'producer', ...descriptor(row.authority).operations],
      [row.workload, 'producer', 'issueInternalServiceToken', 'getInternalIdentityJwks']);
  }
  return { browser, gateway, seller, identity };
}

test('reproduce each destination from immutable sources and reject transitive drift', () => {
  const results = {};
  for (const [service, selections] of Object.entries(destinations())) {
    const first = probe(service, selections);
    assert.deepEqual(probe(service, selections), first);
    const { entries } = first.snapshot.lock;
    verifyFiles(entries, live);
    results[service] = entries;
    assert.deepEqual(entries.map(row => [row.id, row.role, ...row.operations]), selections);
  }
  const authority = resolved[2].authority;
  const select = service => results[service].find(row => row.id === authority);
  assert.deepEqual(select('gateway').operations, [delegate]);
  assert.deepEqual(select('seller').operations, [check, authorize, temporal, resume]);
  assert.notEqual(select('gateway').selectionSha256, select('seller').selectionSha256);
  const schema = descriptor(resolved[2].intent).path;
  const source = results.browser.find(row => row.id === resolved[2].submit);
  assert.throws(() => verifyFiles([source], file => file === schema ? Buffer.from('{}') : live(file)),
    /Unreviewed dependency/);
  assert.throws(() => probe('browser', [[streaming, 'consumer', submitEntry]]), /Unknown selected operation/);
});

// Resolve only the admitted, local request alternatives. The graph above
// independently checks the complete closures, including response schemas.
function follow(file, value) {
  if (!value.$ref) return { file, value };
  const [relative, fragment] = value.$ref.split('#');
  const next = relative ? path.posix.join(path.posix.dirname(file), relative) : file;
  return follow(next, pointer(parseSource(live(next), next), fragment));
}
function bodies(id, name, media) {
  const op = operation(id, name);
  const body = follow(descriptor(id).path, op.requestBody);
  const content = body.value.content[media];
  assert(content, 'Unsupported media');
  let schema = follow(body.file, content.schema);
  if (media === sequence) {
    const ordered = follow(body.file, content['x-ordered-records-schema']);
    assert.equal(ordered.value.items, false);
    assert.match(ordered.value.prefixItems[1].$ref, /#\/\$defs\/RevealRequest$/);
    schema = follow(ordered.file, ordered.value.prefixItems[0]);
  }
  return variants(schema).map(shape);
}
function variants({ file, value }) {
  return value.oneOf ? value.oneOf.flatMap(item => variants(follow(file, item))) : [{ file, value }];
}
function shape({ file, value }) {
  return file + '#' + sha256(encoded(value));
}

// Derive the canonical bodies independently through each Identity operation.
// The newer request union retains the older branch and adds a versioned one.
function checkCanonical(front, authority, name) {
  const op = operation(authority, name);
  const body = follow(descriptor(authority).path, op.requestBody);
  const request = follow(body.file, body.value.content[json].schema);
  assert.deepEqual(request.value.required, name === delegate ?
    ['request', 'client_signal'] : ['request', 'client_signal', 'delegation_jwt']);
  const canonical = follow(request.file, request.value.properties.request);
  const actual = variants(canonical).filter(({ value }) => value.properties.operation_id.const === submitSale)
    .flatMap(({ file, value }) => {
      const { properties } = value;
      assert.deepEqual(value.required, ['canonicalization_version', 'operation_id', 'method', 'path',
        'query', 'body', 'idempotency_key']);
      assert.equal(properties.canonicalization_version.const, operation(front, submitSale)['x-canonicalization']);
      assert.equal(properties.method.const, 'POST');
      assert.equal(properties.path.pattern, '^/api/v1/sales/finalizations$');
      assert.deepEqual(properties.query.properties, {});
      assert.equal(properties.query.additionalProperties, false);
      return variants(follow(file, properties.body)).map(shape);
    });
  assert.deepEqual(actual, bodies(front, submitSale, json), 'Canonical intention mismatch at ' + name);
}

function checkPair(front, back, media) {
  const protectedEntry = descriptor(back).operations.includes(submitEntry);
  const name = protectedEntry ? submitEntry : submitSale;
  const post = operation(front, submitSale);
  const accept = operation(back, name);
  assert.deepEqual(post.security, [{ session: [] }]);
  assert.deepEqual(accept.security, [{ workload: [], [protectedEntry ? 'gatewaySessionEnvelope' : 'delegation']: [] }]);
  for (const [id, op] of [[front, post], [back, accept]]) {
    assert.equal(op['x-permission'], 'sales.finalize');
    assert.equal(op['x-canonicalization'], 'sales-request-v1');
    const response = follow(descriptor(id).path, op.responses[202]).value;
    for (const name of ['Cache-Control', 'Location', 'Idempotency-Replayed']) assert(response.headers[name]);
    assert(response.content[media], 'Response not offered');
  }
  const offered = bodies(front, submitSale, json);
  const accepted = bodies(back, name, media);
  assert(accepted.every(shape => offered.includes(shape)), 'Incompatible request family');
  return accepted;
}

test('retain delegated JSON, require versioned intent for protected entry and opt-in sequence', () => {
  for (const [front, back, authority, time] of delegated) {
    assert.deepEqual(checkPair(front, back, json), bodies(front, submitSale, json));
    assert(operation(authority, delegate).security[0].originSession);
    assert(operation(authority, check).security[0].workload);
    assert(operation(time, temporal).security[0].workload);
    checkCanonical(front, authority, delegate);
    checkCanonical(front, authority, check);
    checkCanonical(front, time, temporal);
    for (const [other, , wrong, wrongTime] of delegated) {
      if (other === front) continue;
      for (const name of [delegate, check]) {
        assert.throws(() => checkCanonical(front, wrong, name), /Canonical intention mismatch/);
      }
      assert.throws(() => checkCanonical(front, wrongTime, temporal), /Canonical intention mismatch/);
    }
    assert.throws(() => checkPair(front, back, sequence), /Response not offered/);
  }
  const [legacy, versioned] = bodies(delegated[2][0], submitSale, json);
  assert.deepEqual(bodies(streaming, submitSale, json), [legacy, versioned]);
  assert.deepEqual(checkPair(streaming, delegated[2][1], json), [legacy, versioned]);
  assert.deepEqual(checkPair(streaming, priorEntry, json), [versioned]);
  assert.deepEqual(checkPair(streaming, duplex, json), [versioned]);
  assert.deepEqual(checkPair(streaming, duplex, sequence), [versioned]);
  assert.throws(() => checkPair(streaming, priorEntry, sequence), /Response not offered/);
  assert.throws(() => checkPair(streaming, resolved[0].receive, sequence), /Incompatible request family/);
  assert.throws(() => operation(entry, resume), /missing/);
  assert.throws(() => operation(continuation, temporal), /missing/);
});

function checkResolved(row) {
  const { version, submit, receive, intent, policy, recover, lookup, authority, workload } = row;
  const pinned = descriptor(submit).commit;
  for (const id of [receive, intent, policy, recover, lookup, authority, workload, row.reader]) {
    assert.equal(descriptor(id).commit, pinned, 'Mixed resolved revisions');
  }
  const rules = document(policy);
  assert.equal(rules.policy_version, version);
  assert.equal(rules.production_enabled, false);
  assert.equal(rules.runtime_demonstrated, false);
  for (const [id, name] of [[submit, submitSale], [receive, submitEntry]]) {
    const relative = operation(id, name)['x-policy-file'];
    assert.equal(path.posix.join(path.posix.dirname(descriptor(id).path), relative), descriptor(policy).path);
  }
  for (const name of [delegate, check, authorize, temporal, resume, 'checkSaleIssuerCapture', 'checkSaleRecipientCapture']) {
    assert(operation(authority, name).security[0].workload);
  }
  for (const name of recovery) {
    const permission = name === resumeSale ? 'sales.process.resume' :
      lookups.includes(name) ? 'sales.read' : 'sales.history.read';
    const external = operation(recover, name);
    const internal = operation(lookup, name);
    assert.deepEqual(external.security, [{ session: [] }]);
    assert.deepEqual(internal.security, [{ workload: [], delegation: [] }]);
    assert.equal(external['x-permission'], permission);
    assert.equal(internal['x-permission'], permission);
  }
  const defs = document(intent).$defs;
  const proposal = defs.Proposal.properties;
  assert.deepEqual(defs.Confirmation.required, ['intent', 'proposal', 'review_sha256', 'confirmed']);
  assert.equal(defs.Confirmation.properties.confirmed.const, true);
  assert.equal(proposal.calculation_policy_version.const,
    ({ 6: 'sales-resolved-ars-1', 7: 'sales-homologation-ars-1', 8: 'sales-cae-ars-1' })[version]);
  const confirmation = descriptor(intent).path + '#' + sha256(encoded(defs.Confirmation));
  const earlier = bodies(streaming, submitSale, json);
  assert.deepEqual(bodies(submit, submitSale, json), version === 6 ? [...earlier, confirmation] : [confirmation]);
  for (const media of [json, sequence]) {
    assert.deepEqual(checkPair(submit, receive, media), version === 6 ? [earlier[1], confirmation] : [confirmation]);
  }
  if (version >= 7) {
    assert.equal(proposal.discounts.properties.lines.maxItems, 0);
    assert.equal(proposal.discounts.properties.document.type, 'null');
    assert(defs.Proposal.required.includes('environment'));
  }
  if (version === 7) {
    assert.equal(proposal.environment.const, 'homologation');
    assert.equal(proposal.requested_document_profile.const, 'CAE_HOMOLOGATION');
  }
  if (version === 8) {
    assert(defs.Proposal.required.includes('environment_revision'));
    assert.equal(rules.activation, false);
    assert.equal(rules.production_enrollment, false);
    assert.equal(rules.external_authority, false);
    assert.deepEqual(rules.profiles, { homologation: 'CAE_HOMOLOGATION', production: 'CAE_PRODUCTION' });
    assert.deepEqual(Object.keys(rules.profiles), proposal.environment.enum);
    assert.deepEqual(Object.values(rules.profiles), proposal.requested_document_profile.enum);
    assert(document(row.reader).$defs.HistoryRequest.required.includes('origin'));
  }
}

test('bind cash, isolated homologation and electronic confirmations to their distinct authorities and readers', () => {
  for (const row of resolved) {
    checkResolved(row);
    for (const other of resolved.filter(item => item !== row)) {
      for (const key of ['receive', 'recover', 'lookup', 'authority', 'intent', 'policy', 'reader', 'workload']) {
        assert.throws(() => checkResolved({ ...row, [key]: other[key] }), /Mixed resolved revisions/);
      }
      assert.throws(() => checkPair(row.submit, other.receive, json), /Incompatible request family/);
    }
  }
});

test('transition from JSON to duplex retains entry, replay and a separate fresh read decision', () => {
  const old = checkPair(streaming, priorEntry, json);
  const stack = [priorEntry, duplex, entry, delegated[2][3], continuation];
  function preflight(available, media, retained) {
    const required = [duplex, entry, media === sequence ? continuation : delegated[2][3]];
    if (retained) required.push(priorEntry, delegated[2][3]);
    for (const id of required) assert(available.includes(id), 'Incomplete authority transition ' + id);
    assert.deepEqual(checkPair(streaming, duplex, media), old);
    assert(operation(entry, authorize).requestBody.content[json]);
    if (media === sequence) {
      const response = operation(continuation, resume).requestBody.content[sequence];
      const { file } = follow(descriptor(continuation).path, response['x-record-schema']);
      const defs = parseSource(live(file), file).$defs;
      assert.equal(defs.CommitRequest.properties.kind.const, 'commit');
      assert.equal(defs.RevealRequest.properties.kind.const, 'reveal');
      assert.deepEqual(defs.RevealResponse.required, ['kind', 'operation_id', 'challenge', 'valid_for_ms']);
      assert.equal(defs.RevealResponse.properties.valid_for_ms.maximum, 2000);
    }
  }
  preflight(stack.filter(id => id !== continuation), json, true);
  preflight(stack, sequence, true);
  for (const missing of stack) {
    assert.throws(() => preflight(stack.filter(id => id !== missing), sequence, true), /Incomplete authority/);
  }
  preflight(stack, json, true);
});

test('electronic authority agrees with both token issuance and the recovery origin', () => {
  const { receive, authority, reader, workload } = resolved[2];
  const issued = operation(workload, 'issueInternalServiceToken')['x-electronic-invoicing-workloads'];
  const origin = document(reader).$defs.HistoryRequest.properties.origin;
  function compatible(claim) {
    assert(origin.oneOf.some(({ properties }) => properties.environment.const === claim.environment &&
      properties.profile.const === claim.profile), 'Wrong recovery origin');
    const matches = issued.filter(token => token.clientId === claim.clientId);
    assert.equal(matches.length, 1);
    const { claims, ...attributes } = matches[0];
    assert(claims.$ref);
    assert.deepEqual(claim, attributes, 'Wrong workload');
  }
  for (const [id, name] of [[receive, submitEntry], ...descriptor(authority).operations.map(name => [authority, name])]) {
    const profiles = operation(id, name)['x-workload-profiles'];
    assert.deepEqual(new Set(profiles.map(item => item.environment)), new Set(['homologation', 'production']));
    for (const profile of profiles) {
      compatible(profile);
      const other = profile.environment === 'production' ? 'homologation' : 'production';
      assert.throws(() => compatible({ ...profile, environment: other }), /Wrong recovery origin/);
      assert.throws(() => compatible({ ...profile, audience: 'other' }), /Wrong workload/);
    }
  }
});

// Check both request and response families through the selected operations.
// The public session and the delegated private reader must describe the same
// originals, even where a later query can also ask for an older family.
const family = version => 'sales.sale.completed.v' + version;
function recoveryFamilies(row, id) {
  const types = document(row.reader).$defs;
  const readSchema = message => {
    const body = follow(descriptor(id).path, message);
    return follow(body.file, body.value.content[json].schema);
  };
  const create = operation(id, startHistory);
  const request = readSchema(create.requestBody);
  const session = readSchema(create.responses[201]);
  const page = readSchema(operation(id, pageHistory).responses[200]);
  const item = follow(page.file, page.value.properties.items.items);
  for (const [actual, expected] of [[request, types.HistoryRequest], [session, types.HistorySession],
    [page, types.HistoryPage], [item, types.HistoryItem]]) {
    assert.equal(actual.file, descriptor(row.reader).path);
    assert.deepEqual(actual.value, expected);
  }
  assert.deepEqual(follow(session.file, session.value.properties.request), request);
  assert(page.value.required.includes('items') && page.value.required.includes('families'));
  const { items } = request.value.properties.families;
  for (const record of [page.value.properties.families.items, item.value]) {
    assert(record.required.includes('event_type') && record.required.includes('schema_version'));
    assert.deepEqual(record.properties.event_type, items);
    assert.equal(record.properties.schema_version.const, 1);
  }
  for (const field of ['original_json', 'serialized_sha256']) assert(item.value.required.includes(field));
  if (row.version === 8) {
    for (const body of [request, session, page]) {
      assert(body.value.required.includes('origin'));
      assert.deepEqual(body.value.properties.origin, types.HistoryRequest.properties.origin);
    }
  }
  return items.enum ?? [items.const];
}

function replica(rows) {
  const ids = new Set(rows.flatMap(row => Object.values(row)));
  return Object.fromEntries(Object.entries(destinations()).map(([service, selections]) => {
    const selected = selections.filter(([id]) => ids.has(id));
    return [service, probe(service, selected).snapshot.lock.entries];
  }));
}
function transition({ readers, next, retained }) {
  assert(readers.length, 'No readers');
  for (const reader of readers) {
    function requireSelection(service, id, role, names) {
      const entry = reader[service].find(row => row.id === id && row.role === role);
      assert(entry && entry.commit === descriptor(id).commit, 'Cannot recover original ' + id);
      for (const name of names) assert(entry.operations.includes(name), service + ' missing ' + name);
    }
    for (const row of [...retained, next]) {
      requireSelection('browser', row.recover, 'consumer', recovery);
      requireSelection('gateway', row.recover, 'producer', recovery);
      requireSelection('gateway', row.lookup, 'consumer', recovery);
      requireSelection('seller', row.lookup, 'producer', recovery);
      requireSelection('gateway', row.authority, 'consumer', [delegate]);
      requireSelection('seller', row.authority, 'consumer', [check, authorize, temporal, resume]);
      requireSelection('identity', row.authority, 'producer', [delegate, check, authorize, temporal, resume]);
      requireSelection('identity', row.workload, 'producer', ['issueInternalServiceToken', 'getInternalIdentityJwks']);
      requireSelection('browser', row.submit, 'consumer', [submitSale]);
      requireSelection('gateway', row.receive, 'consumer', [submitEntry]);
      requireSelection('seller', row.receive, 'producer', [submitEntry]);
      for (const id of [row.intent, row.policy, row.reader]) requireSelection('seller', id, 'validation', []);
    }
  }
}

test('expand each reader before switching writers and retain newer evidence on rollback', () => {
  const [cash, homologation, electronic] = resolved;
  const families = [[2, 3, 4], [2, 3, 4, 5], [6]];
  for (const [index, row] of resolved.entries()) {
    for (const id of [row.recover, row.lookup]) {
      assert.deepEqual(recoveryFamilies(row, id), families[index].map(family));
    }
  }
  const old = replica([cash]);
  const expanded = replica([cash, homologation]);
  const current = replica(resolved);
  const second = replica(resolved);
  const upgrade = { next: homologation, retained: [cash], readers: [old, expanded] };
  assert.throws(() => transition(upgrade), /Cannot recover original/);
  transition({ ...upgrade, readers: [expanded, current] });
  const expand = { next: electronic, retained: [cash, homologation], readers: [current, second] };
  transition(expand);
  assert.throws(() => transition({ ...expand, readers: [replica([electronic])] }), /Cannot recover original/);
  assert.throws(() => transition({ ...expand, readers: [current, expanded] }), /Cannot recover original/);
  const rollback = { ...expand, next: cash, retained: resolved };
  transition(rollback);
  for (const item of resolved) {
    for (const id of [item.authority, item.recover, item.receive, item.policy, item.lookup]) {
      const reduced = { ...second, seller: second.seller.filter(row => row.id !== id),
        browser: second.browser.filter(row => row.id !== id) };
      assert.throws(() => transition({ ...rollback, readers: [current, reduced] }), /Cannot recover original/);
    }
  }
  // Re-generate a valid narrower selection on the very same revision. No
  // complete replica or sibling role can make up for the missing operation.
  for (const [service, id] of [['browser', electronic.recover], ['gateway', electronic.recover],
    ['gateway', electronic.lookup], ['seller', electronic.lookup]]) {
    for (const omitted of [startHistory, pageHistory, resumeSale]) {
      const full = second[service].find(row => row.id === id);
      const subset = full.operations.filter(name => name !== omitted);
      const [narrow] = probe(service, [[id, full.role, ...subset]]).snapshot.lock.entries;
      assert.equal(narrow.commit, full.commit);
      assert.notEqual(narrow.selectionSha256, full.selectionSha256);
      const incomplete = { ...second, [service]: second[service].map(row => row === full ? narrow : row) };
      for (const change of [expand, rollback]) {
        assert.throws(() => transition({ ...change, readers: [current, incomplete] }),
          new RegExp(service + ' missing ' + omitted));
      }
    }
  }
});
