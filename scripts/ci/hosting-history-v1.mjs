import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createGitReader } from '../../tools/architecture/git-source.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const workflow = '.github/workflows/ci.yml';
const baseline = 'd5632446074aec371e51d1a5b02b776d8859d625';
const reviewedWorkflowHashes = new Set([
  '737463933d236cedc18612493ec8db78a897baf0ad4a41a4bfe6dc9a376593f6', // Directed generation and pnpm 12.10.0.
  '36d7b59e5fe62892ac2954d5cf9307b446cdf7f2bc4f89cdfbb97eca701f7378', // First V2 publication.
  'ad9ffc7e6e9eb8729f65e72c05e7dd1963cc5417339e21dd2d911b202c1d0e83', // Registration comment.
]);
let readBaseline;

// Historical checks can map only the exact reviewed workflow revisions. Live
// workflow coverage and isolation inspect the actual workflow independently.
export function projectHostingWorkflow(file, bytes, { local = false } = {}) {
  if (file !== workflow || !Buffer.isBuffer(bytes)) return bytes;
  const input = local && process.platform === 'win32' && bytes.includes('\r\n')
    ? Buffer.from(bytes.toString('latin1').replaceAll('\r\n', '\n'), 'latin1') : bytes;
  if (!reviewedWorkflowHashes.has(createHash('sha256').update(input).digest('hex'))) return bytes;
  readBaseline ??= createGitReader()(root, baseline);
  return readBaseline(workflow);
}

export const registeredRevision = '547c26f780a5405eba340f8713340cb5eb0f6744';
const reviewedUpdates = Object.freeze({
  "package.json": "6f73edf1e7ea64933e8d3efd9c7184dd73056168668e64523aebe0ecc6f7a1fa",
  "pnpm-lock.yaml": "93602a9f31f8bf13e1362a93298ddaf70e43ae6a8de35ced0066c2bf8e52f053",
  "registry/README.md": "41c051071e9c1a2aa5bfbd5698e76c29e01827dc67ef142e3ee892f997231953",
  "tools/architecture/cli.mjs": "d01b2ced66c80f82d90ea993c32dad5fcda83ec76a20a8a073146495b3d791a0",
  "scripts/inventory/run-capture-authority-v2.mjs": "a43a776e46f712af3d9dcd9e9cd24a1681c50658317b042fb0e93d9613980f88",
  "test/sales/homologation-v1.test.mjs": "a5c66c0b02206d0099c786543d1781451a492732c516bd53f95e47543562e2d2",
  "test/sales/electronic-v1.test.mjs": "7ba7bdde3fadbf52316a14eb97dde032aa048066f0cc09bb7ecdfd9e6d575734",
  "test/sales/assignment-authority-v1.test.mjs": "65aae4eb0b9f7c103b08ad6d1087a7f1bdb51e3b127c888dbe58c91353d212ce",
  "test/sales/follow-up-v1.test.mjs": "80169ff3aaa3628fa0ad242b3e14aa3ebcbb99787d80d7259810e80333641f4d",
  "test/sales/cae-ingress-v1.test.mjs": "8fb9783c4eebd8934c827ab29e9fe57ad0921d6710db3a0ca7e29680401d44d9"
});
let registered;

// Only reviewed bytes may stand in for the prior toolchain in historical
// comparisons. Live validation and the consumer resolver keep the real bytes.
export function beforeToolchain(file, bytes) {
  if (!Object.hasOwn(reviewedUpdates, file) || !Buffer.isBuffer(bytes)) return bytes;
  const input = process.platform === 'win32' && bytes.includes('\r\n')
    ? Buffer.from(bytes.toString('latin1').replaceAll('\r\n', '\n'), 'latin1') : bytes;
  if (createHash('sha256').update(input).digest('hex') !== reviewedUpdates[file]) return bytes;
  registered ??= createGitReader()(root, registeredRevision);
  return registered(file);
}
