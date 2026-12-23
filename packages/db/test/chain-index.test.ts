import { PgIndexStore } from '../../intents/src/indexing';
import { startDb, type Harness } from './harness';

jest.setTimeout(180_000);

let db: Harness;

beforeAll(async () => {
  db = await startDb();
});

afterAll(async () => {
  await db?.stop();
});

const event = (block: number, id: string) => ({
  eventId: id,
  blockNumber: block,
  blockHash: '0xabc',
  txHash: '0xdef',
  eventKey: '0x1',
  payload: ['0x5', '0x6'],
});

test('stores events once, advances the cursor and never moves it backwards', async () => {
  const store = new PgIndexStore(db.as.worker);
  expect(await store.readCursor('p', 's')).toBeNull();

  const first = await store.commit({
    providerId: 'p',
    stream: 's',
    events: [event(10, '0x11'), event(12, '0x12')],
    cursor: { blockNumber: 12, blockHash: '0xabc' },
    headBlockNumber: 20,
  });
  expect(first).toBe(2);

  const replay = await store.commit({
    providerId: 'p',
    stream: 's',
    events: [event(10, '0x11'), event(12, '0x12'), event(12, '0x13')],
    cursor: { blockNumber: 12, blockHash: '0xabc' },
    headBlockNumber: 22,
  });
  expect(replay).toBe(1);
  expect(await store.countEvents('p', 's')).toBe(3);

  const cursor = await store.readCursor('p', 's');
  expect(cursor).toMatchObject({ blockNumber: 12, blockHash: '0xabc', headBlockNumber: 22, reorgs: 0 });

  await store.commit({
    providerId: 'p',
    stream: 's',
    events: [],
    cursor: { blockNumber: 11, blockHash: '0xabc' },
    headBlockNumber: 22,
  });
  expect((await store.readCursor('p', 's'))?.blockNumber).toBe(12);
});

test('refuses events that fall outside the committed range', async () => {
  const store = new PgIndexStore(db.as.worker);
  await expect(
    store.commit({
      providerId: 'q',
      stream: 's',
      events: [event(99, '0x21')],
      cursor: { blockNumber: 50, blockHash: '0xabc' },
      headBlockNumber: 60,
    }),
  ).rejects.toThrow('outside the committed range');
  expect(await store.countEvents('q', 's')).toBe(0);
});

test('rewinding drops the orphaned events, counts the reorganisation and re-anchors the cursor', async () => {
  const store = new PgIndexStore(db.as.worker);
  await store.commit({
    providerId: 'r',
    stream: 's',
    events: [event(30, '0x31'), event(40, '0x32'), event(45, '0x33')],
    cursor: { blockNumber: 45, blockHash: '0xaaa' },
    headBlockNumber: 50,
  });
  const removed = await store.rewind({ providerId: 'r', stream: 's', toBlock: 35, blockHash: '0xbbb' });
  expect(removed).toBe(2);
  expect(await store.countEvents('r', 's')).toBe(1);
  const cursor = await store.readCursor('r', 's');
  expect(cursor).toMatchObject({ blockNumber: 35, blockHash: '0xbbb', reorgs: 1 });
  expect(await store.findEvent('r', 's', '0x31')).toMatchObject({ blockNumber: 30, payload: ['0x5', '0x6'] });
  expect(await store.findEvent('r', 's', '0x32')).toBeNull();
});

test('keeps the raw index away from the customer-facing role', async () => {
  const store = new PgIndexStore(db.as.worker);
  await store.commit({
    providerId: 't',
    stream: 's',
    events: [event(60, '0x41')],
    cursor: { blockNumber: 60, blockHash: '0xccc' },
    headBlockNumber: 70,
  });
  await expect(db.as.app.query('select * from indexing.events')).rejects.toMatchObject({ code: '42501' });
  await expect(db.as.app.query('select * from indexing.cursors')).resolves.toBeDefined();
  await expect(db.as.nobody.query('select * from indexing.cursors')).rejects.toBeDefined();
});
