import { z } from 'zod';
import type { BuhiLogDB, SyncConfigRow } from '../db/db';
import { canonical, emptySyncData, mergeData, SYNC_TABLES, type Diff, type SyncData, type SyncSettings, type SyncTable } from '../domain/sync';
import { ApproachSchema, DailyEntrySchema, EventSchema, MedicationSchema, ProblemSchema, SCHEMA_VERSION, TodoSchema } from '../domain/types';
import { decryptText, encryptText, SyncCryptoError, type Envelope } from './crypto';

/**
 * 端末どうしの同期（さくらのサーバーなど、自分で用意した置き場を経由する）。
 *  1. サーバーから、暗号化された全データと「版」を受け取る → 開く
 *  2. 手元と足し合わせる（新しく直したほうを残す。消した印も合わせる）→ 手元に反映
 *  3. 手元と違っていれば、暗号化してサーバーへ戻す（その「版」のままのときだけ。違っていたら、1からやり直す）
 * 通信は POST（text/plain の JSON）だけ。サーバーの決まりは docs/SYNC_SERVER.md。
 */
export class SyncError extends Error {
  constructor(public code: 'not-configured' | 'network' | 'auth' | 'conflict' | 'wrong-passphrase' | 'bad-data' | 'app-too-old' | 'server', message: string) { super(message); }
}

export interface SyncResult { pulled: boolean; pushed: boolean; at: number }
type FetchFn = typeof fetch;

const Payload = z.object({ schemaVersion: z.number().int(), savedAt: z.number(), data: z.unknown() });
const DataSchema = z.object({
  problems: z.array(ProblemSchema), approaches: z.array(ApproachSchema), dailyEntries: z.array(DailyEntrySchema),
  medications: z.array(MedicationSchema), events: z.array(EventSchema), todos: z.array(TodoSchema),
  tombstones: z.array(z.object({ key: z.string(), table: z.enum(['problems', 'approaches', 'dailyEntries', 'medications', 'events', 'todos']), id: z.string(), deletedAt: z.number() })),
  settings: z.object({ groupOrder: z.array(z.string()).optional(), boostActions: z.array(z.object({ id: z.string(), name: z.string(), archivedAt: z.number().optional() })).optional(), updatedAt: z.number().optional() }),
});

// ---- 設定 ----
export const newDeviceId = () => crypto.randomUUID();
export async function getSyncConfig(db: BuhiLogDB): Promise<SyncConfigRow | undefined> { return db.syncConfig.get('sync'); }
export async function saveSyncConfig(db: BuhiLogDB, patch: Partial<Omit<SyncConfigRow, 'key'>>): Promise<SyncConfigRow> {
  const cur = (await db.syncConfig.get('sync')) ?? { key: 'sync' as const, url: '', token: '', passphrase: '', enabled: false, deviceId: newDeviceId() };
  const next = { ...cur, ...patch, key: 'sync' as const };
  await db.syncConfig.put(next);
  return next;
}
/** 新しい合言葉（長いランダムな文字列） */
export const newToken = () => Array.from(crypto.getRandomValues(new Uint8Array(24)), (b) => b.toString(16).padStart(2, '0')).join('');

// ---- 手元のデータ ----
export async function collectLocal(db: BuhiLogDB): Promise<SyncData> {
  const [problems, approaches, dailyEntries, medications, events, todos, tombstones, app] = await Promise.all([
    db.problems.toArray(), db.approaches.toArray(), db.dailyEntries.toArray(), db.medications.toArray(), db.events.toArray(), db.todos.toArray(), db.tombstones.toArray(), db.settings.get('app'),
  ]);
  const settings: SyncSettings = app ? { groupOrder: app.groupOrder, boostActions: app.boostActions, updatedAt: app.updatedAt } : {};
  return { problems, approaches, dailyEntries, medications, events, todos, tombstones, settings };
}

async function applyDiff(db: BuhiLogDB, diff: Diff): Promise<void> {
  db.applyingSync = true;
  try {
    await db.transaction('rw', [db.problems, db.approaches, db.dailyEntries, db.medications, db.events, db.todos, db.tombstones, db.settings], async () => {
      for (const t of SYNC_TABLES) {
        if (diff.remove[t].length) await db.table(t).bulkDelete(diff.remove[t]); // 先に消す（同じ日の記録で id が違うとき、一意の日付とぶつからないように）
      }
      for (const t of SYNC_TABLES) {
        if (diff.upsert[t].length) await db.table(t).bulkPut(diff.upsert[t]);
      }
      if (diff.tombstones.length) await db.tombstones.bulkPut(diff.tombstones);
      if (diff.settings) {
        const cur = await db.settings.get('app');
        if (cur) await db.settings.put({ ...cur, groupOrder: diff.settings.groupOrder, boostActions: diff.settings.boostActions, updatedAt: diff.settings.updatedAt });
      }
    });
  } finally {
    db.applyingSync = false;
  }
}

// ---- 通信 ----
interface ServerReply { ok: boolean; code?: string; version?: number; envelope?: Envelope | null }
async function call(fetchFn: FetchFn, url: string, body: unknown): Promise<ServerReply> {
  let res: Response;
  try {
    res = await fetchFn(url, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=UTF-8' }, body: JSON.stringify(body), cache: 'no-store' });
  } catch {
    throw new SyncError('network', 'サーバーにつながりません。ネットワークとアドレスを確認してください。');
  }
  let json: ServerReply;
  try { json = (await res.json()) as ServerReply; } catch { throw new SyncError('server', `サーバーの返事が読めません（${res.status}）。アドレスと、サーバーのファイルの置き場所を確認してください。`); }
  if (json.code === 'auth') throw new SyncError('auth', '合言葉（トークン）が合いません。');
  return json;
}

/** 接続のテスト（データは触らない） */
export async function pingServer(url: string, token: string, fetchFn: FetchFn = fetch): Promise<{ version: number }> {
  const r = await call(fetchFn, url, { op: 'ping', token });
  if (!r.ok) throw new SyncError('server', 'サーバーが、接続のテストに失敗しました。');
  return { version: r.version ?? 0 };
}

/** 1回の同期。成功すれば、手元もサーバーも最新になる */
export async function syncOnce(db: BuhiLogDB, fetchFn: FetchFn = fetch): Promise<SyncResult> {
  const cfg = await getSyncConfig(db);
  if (!cfg || !cfg.enabled || !cfg.url || !cfg.token || !cfg.passphrase) throw new SyncError('not-configured', '同期の設定がまだです。');
  let pulled = false, pushed = false;
  for (let attempt = 0; attempt < 4; attempt++) {
    const got = await call(fetchFn, cfg.url, { op: 'get', token: cfg.token });
    if (!got.ok) throw new SyncError('server', 'サーバーから受け取れませんでした。');
    let remote: SyncData = emptySyncData();
    if (got.envelope) {
      let text: string;
      try { text = await decryptText(got.envelope, cfg.passphrase); }
      catch (e) { if (e instanceof SyncCryptoError) throw new SyncError(e.code === 'wrong-passphrase' ? 'wrong-passphrase' : 'bad-data', e.message); throw e; }
      const payload = Payload.safeParse(JSON.parse(text));
      if (!payload.success) throw new SyncError('bad-data', '同期データの形式が正しくありません。');
      if (payload.data.schemaVersion > SCHEMA_VERSION) throw new SyncError('app-too-old', 'ほかの端末のほうが新しい版です。このアプリを更新してから、同期してください。');
      const data = DataSchema.safeParse(payload.data.data);
      if (!data.success) throw new SyncError('bad-data', '同期データの中身が正しくありません。');
      remote = data.data as SyncData;
    }
    await db.flushTombstones(); // 消した直後でも、消した印が書き終わってから手元を集める（消したものが復活しないように）
    const local = await collectLocal(db);
    const { merged, diff, localChanged } = mergeData(local, remote);
    if (localChanged || diff.tombstones.length) { await applyDiff(db, diff); pulled = pulled || localChanged; }
    let version = got.version ?? 0;
    if (!got.envelope || canonical(merged) !== canonical(remote)) {
      const env = await encryptText(JSON.stringify({ schemaVersion: SCHEMA_VERSION, savedAt: Date.now(), data: merged }), cfg.passphrase);
      const put = await call(fetchFn, cfg.url, { op: 'put', token: cfg.token, version, envelope: env });
      if (!put.ok && put.code === 'conflict') continue; // 取りに行ったあとに、ほかの端末が書いた。やり直す
      if (!put.ok) throw new SyncError('server', 'サーバーへの保存に失敗しました。');
      version = put.version ?? version + 1;
      pushed = true;
    }
    const at = Date.now();
    await saveSyncConfig(db, { lastSyncAt: at, lastError: undefined, remoteVersion: version });
    return { pulled, pushed, at };
  }
  throw new SyncError('conflict', '同期がぶつかり続けました。少し待って、もう一度試してください。');
}

export type { SyncTable };
