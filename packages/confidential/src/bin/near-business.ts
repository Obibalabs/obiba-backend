import { setTimeout as delay } from 'node:timers/promises';
import { Pool } from 'pg';
import { EmailSink, FanoutSink, NtfySink, WebhookSink, type AlertSink } from '../alerts';
import { openBusinessService, signerAccounts } from '../business/near';
import { BUSINESS_SCHEMA } from '../business/schema';
import { PERSONAL_SCHEMA } from '../personal/schema';
import { SCHEMA } from '../schema';

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

async function main(): Promise<void> {
  const network = required('NEAR_NETWORK');
  if (!['mainnet', 'testnet', 'sandbox'].includes(network)) throw new Error('NEAR_NETWORK is invalid');
  const treasury = required('TREASURY_CONTRACT');
  if (network === 'mainnet' && /\.(testnet|sandbox)$/.test(treasury)) throw new Error('TREASURY_CONTRACT does not match mainnet');
  const sinks: AlertSink[] = [{ async fire(alert) { console.log(JSON.stringify(alert)); } }];
  if (process.env.CONFIDENTIAL_ALERT_WEBHOOK) sinks.push(new WebhookSink(process.env.CONFIDENTIAL_ALERT_WEBHOOK, required('CONFIDENTIAL_ALERT_TOKEN')));
  if (process.env.CONFIDENTIAL_NTFY_TOPIC) sinks.push(new NtfySink(required('CONFIDENTIAL_NTFY_URL'), process.env.CONFIDENTIAL_NTFY_TOPIC, process.env.CONFIDENTIAL_NTFY_TOKEN));
  const emails = (process.env.SECURITY_ALERT_EMAILS ?? '').split(',').map((e) => e.trim()).filter(Boolean);
  if (emails.length > 0) sinks.push(new EmailSink(required('RESEND_API_KEY'), required('MAIL_FROM'), emails));
  if (network === 'mainnet' && sinks.length === 1) throw new Error('mainnet needs an alert destination');
  const databaseUrl = required('BUSINESS_DATABASE_URL');
  const schema = new Pool({ connectionString: databaseUrl, max: 1 });
  try {
    for (const sql of [SCHEMA, BUSINESS_SCHEMA, PERSONAL_SCHEMA]) await schema.query(sql);
  } finally {
    await schema.end();
  }
  const alerts = new FanoutSink(sinks);
  const service = openBusinessService({
    databaseUrl,
    bridgeDatabaseUrl: required('BUSINESS_BRIDGE_DATABASE_URL'),
    appOrigin: required('APP_ORIGIN'),
    alerts,
    near: { networkId: network, treasury, token: required('TREASURY_TOKEN'), accounts: signerAccounts(required('TREASURY_SIGNER_URL'), required('TREASURY_SIGNER_READ_TOKEN')) },
  });
  if ((await service.directory.network()) !== network) throw new Error('the database belongs to another network');
  const stop = new AbortController();
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => stop.abort());
  await Promise.all(service.steps.map(async ({ everyMs, run }, index) => {
    let failing = false;
    while (!stop.signal.aborted) {
      try {
        await run();
        failing = false;
      } catch (error) {
        if (!failing) {
          console.error(JSON.stringify({ rule: 'near_business_loop_error', step: index, error: (error as Error).name }));
          await alerts.fire({ rule: 'near_business_loop_error', severity: 'page', summary: 'A payroll step could not complete', metrics: { step: index }, at: Math.floor(Date.now() / 1000) }).catch(() => undefined);
          failing = true;
        }
      }
      await delay(everyMs, undefined, { signal: stop.signal }).catch(() => undefined);
    }
  }));
  await service.close();
}

main().catch((error: Error) => {
  console.error(error.message);
  process.exit(1);
});
