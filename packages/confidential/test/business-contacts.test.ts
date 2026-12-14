import { Keypair } from '@stellar/stellar-sdk';
import { ContactsService } from '../src/business/contacts';
import { PgLiveDirectory, type VerifiedCaller } from '../src/business/identity';
import { Recipients } from '../src/business/recipients';
import { Team, TEAM_DEFAULTS } from '../src/business/team';
import { canonicalBusiness } from './canonical';
import { startTwoDatabases, type TwoDatabases } from './live-db';

let dbs: TwoDatabases;
let team: Team;
let contacts: ContactsService;
let recipients: Recipients;
let bizA: string;
let bizB: string;

const now = () => 1_900_000_000;
const caller = (uid: string): VerifiedCaller => ({ uid: `uid-${uid}-c`, email: null, emailVerified: true, authTime: now() });

beforeAll(async () => {
  dbs = await startTwoDatabases();
  team = new Team(dbs.confidential, new PgLiveDirectory(dbs.bridge), { ...TEAM_DEFAULTS, now, appOrigin: 'https://app.example.com' });
  contacts = new ContactsService(team);
  recipients = new Recipients(team);
  for (const [uid, handle, phone] of [
    ['owner', 'owner_c', '+233242000001'],
    ['efua', 'efua_c', '+233242000002'],
    ['kofi', 'kofi_c', '+233242000003'],
    ['outsider', 'out_c', '+233242000004'],
  ] as const) {
    await dbs.liveAdmin.query(
      "INSERT INTO identity.users (uid, display_name, handle, email, phone_e164, privacy_mode) VALUES ($1, $2, $3, $4, $5, 'public')",
      [`uid-${uid}-c`, handle, handle, `${handle}@example.com`, phone],
    );
  }
  bizA = await canonicalBusiness(dbs.liveAdmin, 'uid-owner-c', 'Studio A', []);
  bizB = await canonicalBusiness(dbs.liveAdmin, 'uid-owner-c', 'Studio B', []);
}, 240_000);

afterAll(async () => {
  await dbs?.stop();
});

it('manages Personal contacts with duplicate prevention, self-guard and strict owner isolation', async () => {
  await expect(contacts.savePersonal(caller('owner'), { kind: 'obiba_account', name: 'Me', tag: '@owner_c' })).rejects.toThrow('own account');

  const saved = await contacts.savePersonal(caller('owner'), { kind: 'obiba_account', name: 'Efua', tag: '@efua_c', note: 'Friend' });
  expect(saved).toMatchObject({ kind: 'obiba_account', name: 'Efua', handle: 'efua_c', note: 'Friend' });

  await expect(contacts.savePersonal(caller('owner'), { kind: 'obiba_account', name: 'Efua Dup', tag: 'EFUA_C' })).rejects.toThrow('already in your contacts');

  const extWallet = Keypair.random().publicKey();
  const ext = await contacts.savePersonal(caller('owner'), { kind: 'external_wallet', name: 'Vendor Wallet', wallet: extWallet, network: 'stellar-testnet', asset: 'USDC' });
  expect(ext.wallet).toBe(extWallet);
  await expect(contacts.savePersonal(caller('owner'), { kind: 'external_wallet', name: 'Dup Wallet', wallet: extWallet, network: 'stellar-testnet', asset: 'USDC' })).rejects.toThrow('already in your contacts');

  const edited = await contacts.savePersonal(caller('owner'), { id: saved.id, kind: 'obiba_account', name: 'Efua Boateng', tag: 'efua_c', note: 'Collaborator' });
  expect(edited.name).toBe('Efua Boateng');

  expect(await contacts.listPersonal(caller('outsider'))).toEqual([]);
  await expect(contacts.deletePersonal(caller('outsider'), saved.id)).rejects.toThrow('not found');
  expect(await contacts.listPersonal(caller('owner'))).toHaveLength(2);
});

it('keeps Personal and Business contacts separate, supports explicit import, enforces business scoping and syncs payroll updates', async () => {
  const personal = await contacts.listPersonal(caller('owner'));
  const efuaPersonal = personal.find((c) => c.handle === 'efua_c')!;

  expect(await contacts.listBusiness(caller('owner'), bizA)).toEqual([]);
  await expect(contacts.listBusiness(caller('outsider'), bizA)).rejects.toThrow('permission');

  const imported = await contacts.addPersonalToBusiness(caller('owner'), bizA, efuaPersonal.id, { category: 'contractor', department: 'Audio', payrollId: 'A-01' });
  expect(imported).toMatchObject({ handle: 'efua_c', category: 'contractor', department: 'Audio', payrollId: 'A-01', sourcePersonalContactId: efuaPersonal.id });

  await expect(contacts.addPersonalToBusiness(caller('owner'), bizA, efuaPersonal.id, {})).rejects.toThrow('already in this business directory');
  expect(await contacts.listBusiness(caller('owner'), bizB)).toEqual([]);

  await recipients.save(caller('owner'), bizA, [{ name: 'Efua Boateng', tag: '@efua_c', department: 'Audio', payrollId: 'A-01' }], false);
  const syncedList = await contacts.listBusiness(caller('owner'), bizA);
  expect(syncedList[0]!.inPayroll).toBe(true);

  await contacts.saveBusiness(caller('owner'), bizA, { id: imported.id, kind: 'obiba_account', category: 'employee', name: 'Efua B.', tag: 'efua_c', department: 'Production', payrollId: 'A-01' });
  const internalA = (await team.provision(caller('owner'), bizA)).id;
  const emp = (await dbs.confidential.query("SELECT name, department FROM employees WHERE business_id = $1 AND handle = 'efua_c'", [internalA])).rows[0];
  expect(emp).toEqual({ name: 'Efua B.', department: 'Production' });

  expect(await contacts.deleteBusiness(caller('owner'), bizA, imported.id)).toBe(true);
  expect(await contacts.listBusiness(caller('owner'), bizA)).toEqual([]);
  expect(await contacts.listPersonal(caller('owner'))).toHaveLength(2);
});
