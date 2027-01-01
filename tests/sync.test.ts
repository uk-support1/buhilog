import { BuhiLogDB } from '../src/db/db';
import { createRepo } from '../src/db/repo';
import { canonical, emptySyncData, mergeData, tombKey, type SyncData, type Tombstone } from '../src/domain/sync';
import { decryptText, encryptText, kdf, SyncCryptoError } from '../src/sync/crypto';
import { collectLocal, getSyncConfig, pingServer, saveSyncConfig, SyncError, syncOnce } from '../src/sync/engine';
import { fakeSyncServer } from './helpers/fakeSyncServer';
import type { CalendarEvent, DailyEntry, Todo } from '../src/domain/types';

const ev = (id: string, title: string, updatedAt: number, date = '2026-12-01'): CalendarEvent => ({ id, title, date, allDay: true, createdAt: 1, updatedAt });
const todo = (id: string, text: string, updatedAt: number): Todo => ({ id, list: 'shop', text, order: 0, createdAt: 1, updatedAt });
const entry = (id: string, localDate: string, updatedAt: number, extra: Partial<DailyEntry> = {}): DailyEntry => ({ id, localDate, problemRatings: {}, problemNotes: {}, approachStatuses: {}, createdAt: 1, updatedAt, ...extra });
const tomb = (table: Tombstone['table'], id: string, deletedAt: number): Tombstone => ({ key: tombKey(table, id), table, id, deletedAt });
const data = (p: Partial<SyncData>): SyncData => ({ ...emptySyncData(), ...p });
kdf.iterations = 1000; // 試験を速くするため（本番は20万回）
const NOW = 1_800_000_000_000;
const B = NOW - 1_000_000; // 消した印が「古すぎ」にならない、最近の時刻

describe('足し合わせの決まり（mergeData）', () => {
  it('両方にない項目は、そのまま足される', () => {
    const r = mergeData(data({ events: [ev('a', 'A', 10)] }), data({ events: [ev('b', 'B', 10)] }), NOW);
    expect(r.merged.events.map((e) => e.id).sort()).toEqual(['a', 'b']);
    expect(r.diff.upsert.events.map((e) => e.id)).toEqual(['b']); // 手元に足りないのは b
    expect(r.localChanged).toBe(true);
  });
  it('同じ項目は、新しく直したほうが残る。同じ時刻なら手元', () => {
    const r1 = mergeData(data({ events: [ev('a', '手元', 10)] }), data({ events: [ev('a', '相手', 20)] }), NOW);
    expect(r1.merged.events[0].title).toBe('相手');
    const r2 = mergeData(data({ events: [ev('a', '手元', 20)] }), data({ events: [ev('a', '相手', 10)] }), NOW);
    expect(r2.merged.events[0].title).toBe('手元');
    expect(r2.localChanged).toBe(false);
    const r3 = mergeData(data({ events: [ev('a', '手元', 10)] }), data({ events: [ev('a', '相手', 10)] }), NOW);
    expect(r3.merged.events[0].title).toBe('手元');
  });
  it('消した印: 相手が消したものは、手元からも消える。消したあとに直されたものは残る', () => {
    const r = mergeData(data({ todos: [todo('t1', '牛乳', B + 10), todo('t2', '卵', B + 50)] }), data({ tombstones: [tomb('todos', 't1', B + 20), tomb('todos', 't2', B + 20)] }), NOW);
    expect(r.merged.todos.map((t) => t.id)).toEqual(['t2']); // t1 は消え、t2 は消した印より新しいので残る
    expect(r.diff.remove.todos).toEqual(['t1']);
    expect(r.merged.tombstones.map((t) => t.id).sort()).toEqual(['t1', 't2']);
    expect(r.diff.tombstones.length).toBe(2); // 印は手元にも保存する
  });
  it('手元で消した印は、相手の古い項目を消す（復活させない）', () => {
    const r = mergeData(data({ events: [], tombstones: [tomb('events', 'e1', B + 30)] }), data({ events: [ev('e1', '古い', B + 10)] }), NOW);
    expect(r.merged.events).toEqual([]);
    expect(r.localChanged).toBe(false);
  });
  it('記録（1日1件）は、日付で合わせる。id が違っても1つにまとまり、新しいほうの id が残る', () => {
    const r = mergeData(data({ dailyEntries: [entry('x', '2026-12-01', 10, { noteOther: '手元' })] }), data({ dailyEntries: [entry('y', '2026-12-01', 20, { noteOther: '相手' })] }), NOW);
    expect(r.merged.dailyEntries).toHaveLength(1);
    expect(r.merged.dailyEntries[0]).toMatchObject({ id: 'y', noteOther: '相手' });
    expect(r.diff.remove.dailyEntries).toEqual(['x']); // 手元の古い id は消してから入れる
    expect(r.diff.upsert.dailyEntries.map((e) => e.id)).toEqual(['y']);
  });
  it('古すぎる消した印は捨てる', () => {
    const r = mergeData(data({ tombstones: [tomb('events', 'old', NOW - 200 * 86_400_000)] }), emptySyncData(), NOW);
    expect(r.merged.tombstones).toEqual([]);
  });
  it('設定は、新しいほうを丸ごと', () => {
    const r = mergeData(data({ settings: { groupOrder: ['A'], updatedAt: 5 } }), data({ settings: { groupOrder: ['B'], updatedAt: 9 } }), NOW);
    expect(r.merged.settings.groupOrder).toEqual(['B']);
    expect(r.diff.settings?.groupOrder).toEqual(['B']);
  });
  it('順番を変えても、同じ内容なら canonical は同じ', () => {
    const a = data({ events: [ev('a', 'A', 1), ev('b', 'B', 1)] });
    const b = data({ events: [ev('b', 'B', 1), ev('a', 'A', 1)] });
    expect(canonical(a)).toBe(canonical(b));
  });
});

describe('暗号化', () => {
  it('同じパスフレーズで戻り、違うと失敗する。毎回違う暗号文になる', async () => {
    const e1 = await encryptText('こんにちは🐷'.repeat(500), 'pass-1');
    const e2 = await encryptText('こんにちは🐷'.repeat(500), 'pass-1');
    expect(e1.data).not.toBe(e2.data);
    expect(await decryptText(e1, 'pass-1')).toBe('こんにちは🐷'.repeat(500));
    await expect(decryptText(e1, 'pass-2')).rejects.toMatchObject({ code: 'wrong-passphrase' });
    expect(JSON.stringify(e1)).not.toContain('こんにちは');
    await expect(decryptText({ ...e1, v: 2 as never }, 'pass-1')).rejects.toBeInstanceOf(SyncCryptoError);
  });
});

async function device(name: string, server: ReturnType<typeof fakeSyncServer>, passphrase = 'pass') {
  const db = new BuhiLogDB(name);
  const repo = createRepo(db);
  await repo.getSettings();
  await db.settings.put({ ...(await repo.saveSettings({ onboardingCompleted: true })), key: 'app' });
  await saveSyncConfig(db, { url: 'https://example.test/sync/', token: 'tok', passphrase, enabled: true });
  return { db, repo, sync: () => syncOnce(db, server.fetchFn) };
}

describe('2台の端末の同期（syncOnce）', () => {
  it('片方の予定・ToDo・記録が、もう片方に届く。2回目は何も送らない', async () => {
    const server = fakeSyncServer();
    const a = await device('sync-a1', server);
    const b = await device('sync-b1', server);
    await a.repo.saveEvent({ title: '通院', date: '2026-12-10', allDay: true });
    await a.repo.addTodo('shop', '牛乳 2本');
    await a.repo.saveEntry({ localDate: '2026-12-01', problemRatings: {}, problemNotes: {}, approachStatuses: {}, noteOther: 'メモ' });
    expect(await a.sync()).toMatchObject({ pushed: true });
    expect(await b.sync()).toMatchObject({ pulled: true });
    expect((await b.repo.listEvents()).map((e) => e.title)).toEqual(['通院']);
    expect((await b.repo.listTodos()).map((t) => t.text)).toEqual(['牛乳 2本']);
    expect((await b.repo.getEntry('2026-12-01'))?.noteOther).toBe('メモ');
    const before = server.state.version;
    expect(await b.sync()).toMatchObject({ pulled: false, pushed: false }); // 変化なし
    expect(server.state.version).toBe(before);
  });

  it('消したものが、もう片方でも消える（復活しない）。元に戻すと、戻る', async () => {
    const server = fakeSyncServer();
    const a = await device('sync-a2', server);
    const b = await device('sync-b2', server);
    const t = await a.repo.addTodo('shop', '牛乳');
    const e = await a.repo.saveEvent({ title: '会議', date: '2026-12-02', allDay: true });
    await a.sync(); await b.sync();
    expect(await b.repo.listTodos()).toHaveLength(1);
    await a.repo.deleteTodo(t.id);
    await a.repo.deleteEvents([e.id]);
    await a.db.flushTombstones(); // 消した印の書き込みを待つ
    await a.sync(); await b.sync();
    expect(await b.repo.listTodos()).toHaveLength(0);
    expect(await b.repo.listEvents()).toHaveLength(0);
    await b.sync(); await a.sync();
    expect(await a.repo.listTodos()).toHaveLength(0); // 消えたまま
    // 「元に戻す」
    const gone = [{ ...e }];
    await a.repo.restoreEvents(gone);
    await a.db.flushTombstones();
    await a.sync(); await b.sync();
    expect((await b.repo.listEvents()).map((x) => x.title)).toEqual(['会議']);
  });

  it('両方で別々に足した項目は、両方に残る。同じ日の記録は、新しいほうが残る', async () => {
    const server = fakeSyncServer();
    const a = await device('sync-a3', server);
    const b = await device('sync-b3', server);
    await a.repo.addTodo('shop', 'A端末のToDo');
    await b.repo.addTodo('shop', 'B端末のToDo');
    await a.repo.saveEntry({ localDate: '2026-12-03', problemRatings: {}, problemNotes: {}, approachStatuses: {}, noteOther: 'Aの記録' });
    await new Promise((r) => setTimeout(r, 5));
    await b.repo.saveEntry({ localDate: '2026-12-03', problemRatings: {}, problemNotes: {}, approachStatuses: {}, noteOther: 'Bの記録（新しい）' });
    await a.sync(); await b.sync(); await a.sync();
    for (const d of [a, b]) {
      expect((await d.repo.listTodos()).map((t) => t.text).sort()).toEqual(['A端末のToDo', 'B端末のToDo']);
      expect((await d.repo.listEntries())).toHaveLength(1);
      expect((await d.repo.getEntry('2026-12-03'))?.noteOther).toBe('Bの記録（新しい）');
    }
    expect(canonical(await collectLocal(a.db))).toBe(canonical(await collectLocal(b.db)));
  });

  it('サーバーに取りに行ったあとで、ほかの端末が書いたら、やり直して両方を反映する', async () => {
    const server = fakeSyncServer();
    const a = await device('sync-a4', server);
    const b = await device('sync-b4', server);
    await a.repo.addTodo('shop', 'A');
    let injected = false;
    const base = server.fetchFn;
    const racing = (async (url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      if (body.op === 'put' && !injected) { injected = true; await b.repo.addTodo('shop', 'B'); await syncOnce(b.db, base); } // 割り込み
      return base(url, init);
    }) as unknown as typeof fetch;
    await syncOnce(a.db, racing);
    await b.sync();
    expect((await a.repo.listTodos()).map((t) => t.text).sort()).toEqual(['A', 'B']);
    expect((await b.repo.listTodos()).map((t) => t.text).sort()).toEqual(['A', 'B']);
  });

  it('パスフレーズが違う端末は、読めず、データも壊さない', async () => {
    const server = fakeSyncServer();
    const a = await device('sync-a5', server, 'right');
    const b = await device('sync-b5', server, 'wrong');
    await a.repo.addTodo('shop', '牛乳');
    await a.sync();
    await b.repo.addTodo('shop', 'Bのだけ');
    await expect(b.sync()).rejects.toMatchObject({ code: 'wrong-passphrase' });
    expect((await b.repo.listTodos()).map((t) => t.text)).toEqual(['Bのだけ']); // 手元は変わらない
    expect(server.state.version).toBe(1); // サーバーのデータも上書きされない
  });

  it('合言葉（トークン）が違うと断られる。接続のテストもできる', async () => {
    const server = fakeSyncServer('secret');
    const a = await device('sync-a6', server); // トークンは tok（不一致）
    await expect(a.sync()).rejects.toMatchObject({ code: 'auth' });
    await expect(pingServer('https://example.test/', 'secret', server.fetchFn)).resolves.toEqual({ version: 0 });
    await expect(pingServer('https://example.test/', 'bad', server.fetchFn)).rejects.toBeInstanceOf(SyncError);
  });

  it('ほかの端末のほうが新しい版なら、更新をうながして止まる', async () => {
    const server = fakeSyncServer();
    const a = await device('sync-a7', server);
    const env = await encryptText(JSON.stringify({ schemaVersion: 9999, savedAt: 1, data: emptySyncData() }), 'pass');
    server.state.version = 5; server.state.envelope = env;
    await expect(a.sync()).rejects.toMatchObject({ code: 'app-too-old' });
  });

  it('設定をオフにしていると、同期しない', async () => {
    const server = fakeSyncServer();
    const a = await device('sync-a8', server);
    await saveSyncConfig(a.db, { enabled: false });
    await expect(a.sync()).rejects.toMatchObject({ code: 'not-configured' });
    expect((await getSyncConfig(a.db))?.enabled).toBe(false);
    expect(server.calls).toEqual([]);
  });
});
