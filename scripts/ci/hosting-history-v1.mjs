import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createGitReader } from '../../tools/architecture/git-source.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const workflow = '.github/workflows/ci.yml';
const baseline = 'd5632446074aec371e51d1a5b02b776d8859d625';
const reviewedWorkflowHashes = new Set([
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
