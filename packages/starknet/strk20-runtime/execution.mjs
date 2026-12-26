import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import service from '../dist/index.js';

const { assertStrk20Registration, assertStrk20Shield, assertStrk20Transfer, assertStrk20Withdraw, authorizeStrk20Invoke, CIRCLE_SEPOLIA_USDC,
  prepareStrk20Allowance, prepareStrk20ProofInvoke,
  prepareStrk20Submission, strk20GasRequirement, STRK20_SEPOLIA, STARKNET_SEPOLIA_CHAIN_ID, strk20Felt, strk20InvokeDigest,
  strk20NextNoteIndex, strk20SelfChannelKey, STRK20_VIEWING_KEY_LIMIT, Strk20SubmissionRejected } = service;
const asset = strk20Felt(CIRCLE_SEPOLIA_USDC.address);
const felt = (value) => strk20Felt('0x' + BigInt(value).toString(16));
const preimage = (tx) => ({ senderAddress: tx.sender_address, calldata: tx.calldata, nonce: tx.nonce,
  resourceBounds: tx.resource_bounds, proofFacts: tx.proof_facts ?? [] });

export async function loadStrk20Execution(sdkDirectory) {
  if (process.versions.node.split('.')[0] !== '24' || process.env.SDK_DEBUG) throw new Error('STRK20 runtime unavailable');
  const root = resolve(sdkDirectory);
  const manifest = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'));
  if (manifest.name !== '@starkware-libs/starknet-privacy-sdk' || manifest.version !== '0.14.4-rc.2') {
    throw new Error('Unexpected STRK20 SDK release');
  }
  const moduleAt = (file) => import(pathToFileURL(resolve(root, 'dist', file)).href);
  const [{ createPrivateTransfers }, { getDefaultProofDetails }, { derivePublicKey }] = await Promise.all([
    moduleAt('index.js'), moduleAt('internal/proof-invocation-factory.js'), moduleAt('utils/crypto.js'),
  ]);

  async function execute({ operationId, userId, accountClassHash, viewingKeyBytes, proofBlock, discovery, poolStartBlock,
    chain, prover, operations, privateCompiler, authorize, submission, pool: poolConfig = STRK20_SEPOLIA, screener = null, fundGas = null }) {
    const pool = strk20Felt(poolConfig.address);
    if (screener && strk20Felt(screener.poolAddress) !== pool) throw new Error('STRK20 screening unavailable');
    try {
      const { intent, operation, account, recipient } = await operations.openExecution(operationId, userId, accountClassHash);
      const sendingAccount = strk20Felt(account.address);
      const destinationAddress = intent.direction === 'WITHDRAW' && intent.destinationAddress ? strk20Felt(intent.destinationAddress) : null;
      const recipientAddress = recipient ? strk20Felt(recipient.address) : destinationAddress;
      const amount = intent.amountUnits;
      const notes = operation.notes.map((note) => strk20Felt(note));
      if (operation.state !== 'PREPARED' || operation.expiresAt.getTime() <= Date.now() ||
          intent.accountId !== account.id || intent.uid !== account.uid || !['PERSONAL', 'PAYROLL'].includes(account.accountClass) ||
          (account.accountClass === 'PAYROLL' && intent.direction === 'WITHDRAW') ||
          sendingAccount === '0x0' || sendingAccount === pool || typeof amount !== 'bigint' || amount <= 0n ||
          (intent.direction === 'TRANSFER' && (!recipientAddress || recipientAddress === sendingAccount ||
            recipientAddress === pool || recipientAddress === '0x0' || recipient.id !== intent.recipientId || recipient.accountClass !== 'PERSONAL')) ||
          (destinationAddress && (destinationAddress === sendingAccount || destinationAddress === pool || destinationAddress === '0x0')) ||
          (intent.destinationAddress && !destinationAddress) ||
          !(viewingKeyBytes instanceof Uint8Array) || viewingKeyBytes.length !== 32) throw new Error('Invalid STRK20 operation');
      const key = BigInt('0x' + Buffer.from(viewingKeyBytes.buffer, viewingKeyBytes.byteOffset, viewingKeyBytes.byteLength).toString('hex'));
      if (key <= 0n || key >= STRK20_VIEWING_KEY_LIMIT) throw new Error('Invalid STRK20 viewing key');
      const verify = (blockHash) => (message, words) => account.accountClass === 'PAYROLL'
        ? chain.verifyKey(sendingAccount, account.classHash, blockHash, message, words)
        : chain.verifyPasskey(sendingAccount, account.classHash, blockHash, message, words);
      const binding = (stage) => ({ operationId: operation.id, accountId: account.id, uid: account.uid, stage,
        chainId: STARKNET_SEPOLIA_CHAIN_ID, poolAddress: pool, accountAddress: sendingAccount, asset,
        direction: intent.direction, amountUnits: amount, recipientAddress: recipientAddress,
        maxGasFee: intent.maxGasFee, maxPoolFee: intent.maxPoolFee });
      const current = await chain.inspectDeployment();
      const block = await chain.verifyProofBlock(proofBlock.number, proofBlock.hash, intent.maxPoolFee, current);
      const sessionEnds = await chain.sessionDeadline(block.number);
      const currentViewingKey = await chain.getRegisteredViewingPublicKey(sendingAccount);
      if (currentViewingKey !== null && BigInt(currentViewingKey) !== derivePublicKey(key)) throw new Error('STRK20 viewing key mismatch');
      if (currentViewingKey === null && intent.direction !== 'SHIELD') throw new Error('STRK20 account registration unavailable');
      if (intent.direction === 'TRANSFER' && !(await chain.getRegisteredViewingPublicKey(recipientAddress))) throw new Error('Recipient Savings unavailable');
      const shielding = intent.direction === 'SHIELD';
      const gasNeeded = strk20GasRequirement((await submission.bounds(sendingAccount)).bounds, intent.maxGasFee);
      const poolFee = BigInt(current.poolFeeFri);
      const fundedBlock = fundGas === null ? null
        : await fundGas({ accountId: account.id, operationId: operation.id, address: sendingAccount, requiredFri: poolFee + gasNeeded });
      if (fundedBlock !== null) await chain.waitForBlock(fundedBlock);
      await chain.requireFunding(sendingAccount, shielding ? amount : 0n, poolFee, gasNeeded, shielding);
      const poolNonce = BigInt(await submission.poolNonce(block));
      const defaults = { ...getDefaultProofDetails(STARKNET_SEPOLIA_CHAIN_ID), nonce: poolNonce };
      const signer = {
        async signTransaction(calls, details) {
          const [call] = calls;
          if (calls.length !== 1 || strk20Felt(call.contractAddress) !== pool || call.entrypoint !== 'compile_actions' ||
              strk20Felt(details.chainId) !== STARKNET_SEPOLIA_CHAIN_ID) throw new Error('Invalid STRK20 proof invocation');
          const [owner, viewingKey, ...clientActions] = call.calldata.map(felt);
          if (owner !== sendingAccount || BigInt(viewingKey) !== key) throw new Error('Invalid STRK20 proof owner');
          const bounds = Object.fromEntries(Object.entries(details.resourceBounds).map(([name, limits]) => [name,
            { max_amount: felt(limits.max_amount), max_price_per_unit: felt(limits.max_price_per_unit) }]));
          const tx = prepareStrk20ProofInvoke(owner, viewingKey, clientActions, felt(details.nonce), bounds, poolConfig);
          const digest = strk20InvokeDigest(tx);
          await operations.recordAuthorization(digest, binding('PROOF'));
          const signature = await authorize({ operationId: operation.id, stage: 'PROOF', digest,
            account: sendingAccount, recipient: recipientAddress, asset, direction: intent.direction, amountUnits: amount.toString(),
            maxGasFee: intent.maxGasFee.toString(), maxPoolFee: intent.maxPoolFee.toString(), sessionExpiresAt: sessionEnds,
            transaction: preimage(tx) });
          return (await authorizeStrk20Invoke(tx, digest, signature, verify(block.hash))).signature;
        },
      };
      const { provider: discoveryProvider, reader: discoveryReader } = await discovery.providerAt(block);
      const transfers = createPrivateTransfers({ account: { address: sendingAccount, signer },
        viewingKeyProvider: { getViewingKey: async () => key }, discoveryProvider, poolContractAddress: pool,
        provingProvider: { getDefaultDetails: async () => defaults,
          prove: async (invocation) => {
            const actions = await privateCompiler.compile(invocation.calldata.slice(4), block);
            const result = await prover.prove(invocation, block, shielding && !screener, actions);
            const screening = result.screening ?? (shielding && screener
              ? await screener.attest({ depositor: sendingAccount, asset, amountUnits: amount })
              : undefined);
            if (shielding && !screening) throw new Error('STRK20 screening unavailable');
            return { data: result.proof, output: result.output, proofFacts: result.proofFacts,
              additionalData: screening ? { signature: screening } : undefined };
          } },
      });
      const builder = transfers.build().with(asset);
      if (intent.direction === 'SHIELD') {
        if (notes.length) throw new Error('Invalid STRK20 shield reservation');
        builder.deposit({ amount });
      } else {
        const reserved = await discovery.reservedNotes({ accountAddress: sendingAccount, viewingKeyBytes, block, poolStartBlock }, notes);
        const selected = reserved.map((note) => felt(note.id)).sort();
        if (!selected.length || selected.length !== notes.length || ![...notes].sort().every((id, i) => selected[i] === id)) {
          throw new Error('STRK20 reserved notes unavailable');
        }
        builder.inputs(...reserved).surplusTo(sendingAccount);
        if (intent.direction === 'TRANSFER') builder.transfer({ recipient: recipientAddress, amount });
        else if (intent.direction === 'WITHDRAW') builder.withdraw({ recipient: destinationAddress ?? sendingAccount, amount });
        else throw new Error('Invalid STRK20 direction');
      }
      const compiled = await builder.createProofInvocation({ autoRegister: currentViewingKey === null,
        autoSetup: true, provingBlockId: { block_hash: block.hash } });
      const { callAndProof } = await transfers.executeWithInvocation(compiled, { block_hash: block.hash });
      const { call, proof } = callAndProof;
      if (strk20Felt(call.contractAddress) !== pool || call.entrypoint !== 'apply_actions') throw new Error('Invalid STRK20 pool call');
      if (intent.direction === 'SHIELD') {
        const viewingKey = felt('0x' + key.toString(16));
        const channelKey = strk20SelfChannelKey(sendingAccount, viewingKey);
        const noteIndexFrom = await strk20NextNoteIndex(
          async (noteId) => (await discoveryReader.get_note(noteId)).token, channelKey, asset);
        const decision = assertStrk20Shield(call.calldata.map(felt), { account: sendingAccount, token: asset,
          viewingKey, maxUnits: amount, noteIndexFrom, noteIndexLookahead: 8,
          registration: currentViewingKey === null ? { auditorPublicKey: await chain.getAuditorPublicKey() } : null });
        if (decision.amountUnits !== amount) throw new Error('STRK20 shield rejected');
      } else if (intent.direction === 'WITHDRAW') {
        assertStrk20Withdraw(call.calldata.map(felt), { account: destinationAddress ?? sendingAccount, token: asset, amountUnits: amount });
      } else {
        assertStrk20Transfer(call.calldata.map(felt));
      }
      const live = await chain.inspectDeployment();
      await chain.verifyProofBlock(block.number, block.hash, intent.maxPoolFee, live);
      const funding = await submission.bounds(sendingAccount, callAndProof);
      const tx = prepareStrk20Submission({ account: sendingAccount, nonce: felt(funding.nonce), bounds: funding.bounds,
        maxGasFee: intent.maxGasFee, applyCalldata: call.calldata.map(felt), proofFacts: proof.proofFacts, proof: proof.data, pool: poolConfig,
        ...(intent.direction === 'SHIELD' ? { allowance: { asset: 'USDC', allowance: amount, maximumAllowance: amount } } : {}) });
      const digest = strk20InvokeDigest(tx);
      await operations.recordAuthorization(digest, binding('SUBMIT'));
      const sessionExpiresAt = (await chain.sessionOpen(sessionEnds, live.blockNumber)) ? sessionEnds : null;
      const signature = await authorize({ operationId: operation.id, stage: 'SUBMIT', digest, sessionExpiresAt,
        account: sendingAccount, recipient: recipientAddress, asset, direction: intent.direction, amountUnits: amount.toString(),
        maxGasFee: intent.maxGasFee.toString(), maxPoolFee: intent.maxPoolFee.toString(), transaction: preimage(tx) });
      const signed = await authorizeStrk20Invoke(tx, digest, signature, verify(live.blockHash));
      await chain.verifyProofBlock(block.number, block.hash, intent.maxPoolFee);
      await operations.recordSubmission(operation.id, account.id, digest, felt(funding.nonce), block);
      await operations.requireAuthorization(digest, binding('SUBMIT'));
      const txHash = strk20Felt(await submission.broadcast(signed).catch(async (error) => {
        if (error instanceof Strk20SubmissionRejected) await operations.releaseRefused(operation.id, digest);
        throw error;
      }));
      if (txHash !== digest) throw new Error('STRK20 transaction hash mismatch');
      await operations.confirmSubmission(operation.id, txHash);
      return { transactionHash: txHash, status: 'SUBMITTED' };
    } catch (error) {
      throw new Error('STRK20 operation could not be submitted', { cause: error });
    }
  }

  execute.register = async function register({ registrationId, account, accountClassHash, viewingKeyBytes, proofBlock, discovery, chain,
    prover, registrations, privateCompiler, authorize, submission, maxGasFee, maxPoolFee, pool: poolConfig = STRK20_SEPOLIA, fundGas = null }) {
    try {
      const pool = strk20Felt(poolConfig.address);
      const owner = strk20Felt(account.address);
      if (owner === '0x0' || owner === pool || !(viewingKeyBytes instanceof Uint8Array) || viewingKeyBytes.length !== 32) {
        throw new Error('Invalid STRK20 registration');
      }
      const key = BigInt('0x' + Buffer.from(viewingKeyBytes.buffer, viewingKeyBytes.byteOffset, viewingKeyBytes.byteLength).toString('hex'));
      if (key <= 0n || key >= STRK20_VIEWING_KEY_LIMIT) throw new Error('Invalid STRK20 viewing key');
      const viewingKey = felt(key);
      const current = await chain.inspectDeployment();
      const block = await chain.verifyProofBlock(proofBlock.number, proofBlock.hash, maxPoolFee, current);
      const sessionEnds = await chain.sessionDeadline(block.number);
      if (await chain.getRegisteredViewingPublicKey(owner) !== null) throw new Error('STRK20 account already registered');
      const gasNeeded = strk20GasRequirement((await submission.bounds(owner)).bounds, maxGasFee);
      const poolFee = BigInt(current.poolFeeFri);
      const fundedBlock = fundGas === null ? null
        : await fundGas({ accountId: account.id, operationId: null, address: owner, requiredFri: poolFee + gasNeeded });
      if (fundedBlock !== null) await chain.waitForBlock(fundedBlock);
      await chain.requireFunding(owner, 0n, poolFee, gasNeeded, false);
      const defaults = { ...getDefaultProofDetails(STARKNET_SEPOLIA_CHAIN_ID), nonce: BigInt(await submission.poolNonce(block)) };
      const approve = async (tx, stage, sessionExpiresAt, blockHash) => {
        const digest = strk20InvokeDigest(tx);
        const signature = await authorize({ operationId: registrationId, stage, digest, account: owner, recipient: null, asset,
          direction: 'REGISTER', amountUnits: '0', maxGasFee: maxGasFee.toString(), maxPoolFee: maxPoolFee.toString(),
          sessionExpiresAt, transaction: preimage(tx) });
        return authorizeStrk20Invoke(tx, digest, signature,
          (message, words) => chain.verifyPasskey(owner, strk20Felt(accountClassHash), blockHash, message, words));
      };
      const signer = {
        async signTransaction(calls, details) {
          const [call] = calls;
          if (calls.length !== 1 || strk20Felt(call.contractAddress) !== pool || call.entrypoint !== 'compile_actions' ||
              strk20Felt(details.chainId) !== STARKNET_SEPOLIA_CHAIN_ID) throw new Error('Invalid STRK20 proof invocation');
          const [from, sealedKey, ...clientActions] = call.calldata.map(felt);
          if (from !== owner || BigInt(sealedKey) !== key) throw new Error('Invalid STRK20 proof owner');
          const bounds = Object.fromEntries(Object.entries(details.resourceBounds).map(([name, limits]) => [name,
            { max_amount: felt(limits.max_amount), max_price_per_unit: felt(limits.max_price_per_unit) }]));
          const tx = prepareStrk20ProofInvoke(from, sealedKey, clientActions, felt(details.nonce), bounds, poolConfig);
          return (await approve(tx, 'PROOF', sessionEnds, block.hash)).signature;
        },
      };
      const { provider: discoveryProvider } = await discovery.providerAt(block);
      const transfers = createPrivateTransfers({ account: { address: owner, signer },
        viewingKeyProvider: { getViewingKey: async () => key }, discoveryProvider, poolContractAddress: pool,
        provingProvider: { getDefaultDetails: async () => defaults,
          prove: async (invocation) => {
            const actions = await privateCompiler.compile(invocation.calldata.slice(4), block);
            const result = await prover.prove(invocation, block, false, actions);
            return { data: result.proof, output: result.output, proofFacts: result.proofFacts };
          } },
      });
      const compiled = await transfers.build().with(asset).setup(owner)
        .createProofInvocation({ autoRegister: true, autoSetup: true, provingBlockId: { block_hash: block.hash } });
      const { callAndProof } = await transfers.executeWithInvocation(compiled, { block_hash: block.hash });
      const { call, proof } = callAndProof;
      if (strk20Felt(call.contractAddress) !== pool || call.entrypoint !== 'apply_actions') throw new Error('Invalid STRK20 pool call');
      assertStrk20Registration(call.calldata.map(felt), { account: owner, token: asset, viewingKey,
        auditorPublicKey: await chain.getAuditorPublicKey() });
      const live = await chain.inspectDeployment();
      await chain.verifyProofBlock(block.number, block.hash, maxPoolFee, live);
      const funding = await submission.bounds(owner, callAndProof);
      const tx = prepareStrk20Submission({ account: owner, nonce: felt(funding.nonce), bounds: funding.bounds, maxGasFee,
        applyCalldata: call.calldata.map(felt), proofFacts: proof.proofFacts, proof: proof.data, pool: poolConfig });
      const signed = await approve(tx, 'SUBMIT', (await chain.sessionOpen(sessionEnds, live.blockNumber)) ? sessionEnds : null, live.blockHash);
      await chain.verifyProofBlock(block.number, block.hash, maxPoolFee);
      const txHash = strk20Felt(await submission.broadcast(signed));
      if (txHash !== strk20InvokeDigest(tx)) throw new Error('STRK20 transaction hash mismatch');
      await registrations.submitted(registrationId, txHash);
      return { transactionHash: txHash, status: 'SUBMITTED' };
    } catch (error) {
      throw new Error('STRK20 registration could not be submitted', { cause: error });
    }
  };

  return execute;
}

export async function submitStrk20Allowance({ operationId, userId, accountClassHash, asset, operations, chain, authorize, submission,
  pool: poolConfig = STRK20_SEPOLIA }) {
  const pool = strk20Felt(poolConfig.address);
  try {
    const { intent, operation, account } = await operations.openExecution(operationId, userId, accountClassHash);
    const settings = await chain.inspectDeployment();
    const allowance = asset === 'USDC' && intent.direction === 'SHIELD' ? intent.amountUnits :
      asset === 'STRK' ? BigInt(settings.poolFeeFri) : 0n;
    const maximum = asset === 'USDC' ? intent.amountUnits : intent.maxPoolFee;
    if (settings.paused || !settings.screeningKeyConfigured || !settings.auditorKeyConfigured ||
        allowance <= 0n || allowance > maximum) throw new Error('Invalid STRK20 allowance');
    const funding = await submission.bounds(account.address);
    const tx = prepareStrk20Allowance({ account: account.address, nonce: felt(funding.nonce), bounds: funding.bounds,
      maxGasFee: intent.maxGasFee, asset, allowance, maximumAllowance: maximum, pool: poolConfig });
    const digest = strk20InvokeDigest(tx);
    const signature = await authorize({ operationId, stage: 'ALLOWANCE', digest, account: account.address,
      recipient: pool, direction: intent.direction, asset, amountUnits: allowance.toString(),
      maxGasFee: intent.maxGasFee.toString(), transaction: preimage(tx) });
    const signed = await authorizeStrk20Invoke(tx, digest, signature,
      (message, words) => chain.verifyPasskey(account.address, account.classHash, settings.blockHash, message, words));
    if (operation.expiresAt.getTime() <= Date.now()) throw new Error('STRK20 authorization expired');
    const txHash = strk20Felt(await submission.broadcast(signed));
    if (txHash !== digest) throw new Error('STRK20 allowance hash mismatch');
    return { transactionHash: txHash, status: 'SUBMITTED' };
  } catch (error) {
    throw new Error('STRK20 allowance could not be submitted', { cause: error });
  }
}
