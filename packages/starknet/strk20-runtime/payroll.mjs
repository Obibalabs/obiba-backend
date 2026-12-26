import { readFile, stat } from 'node:fs/promises';
import { ec } from 'starknet';
import service from '../dist/index.js';

const { strk20Felt, strk20ViewingKey } = service;

async function secret(path) {
  if ((await stat(path)).mode & 0o077) throw new Error('STRK20 payroll key file must be private');
  return strk20Felt((await readFile(path, 'utf8')).trim());
}

export async function loadPayrollPayer({ address, classHash, keyFile, viewingKeyFile }) {
  const [key, viewer] = await Promise.all([secret(keyFile), secret(viewingKeyFile)]);
  strk20ViewingKey(viewer);
  if (key === '0x0' || key === viewer) throw new Error('STRK20 payroll keys unavailable');
  const account = strk20Felt(address);
  return {
    address: account,
    classHash: strk20Felt(classHash),
    viewingKey: async () => Uint8Array.from(Buffer.from(viewer.slice(2).padStart(64, '0'), 'hex')),
    sign: async (challenge) => {
      if (strk20Felt(challenge.account) !== account || !['SHIELD', 'TRANSFER'].includes(challenge.direction) ||
          !['PROOF', 'SUBMIT'].includes(challenge.stage)) throw new Error('STRK20 payroll authorization refused');
      const { r, s } = ec.starkCurve.sign(strk20Felt(challenge.digest), key);
      return ['0x' + r.toString(16), '0x' + s.toString(16)];
    },
  };
}
