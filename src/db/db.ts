import Dexie, { type Table } from 'dexie';
import { legacyRatingToNew } from '../domain/scale';
import { convertDayFactors, ensureMorningMotivation, ensureMotivationActions } from '../domain/dayFactors';
import { ensureVitalitySigns } from '../domain/signs';
import { applyV9 } from '../domain/v9';
import { ensureMorningTinnitus } from '../domain/tinnitus';
import { applyBaseDoseChanges, applyCautions, ensureDaevigo, ensureMedications } from '../domain/medications';
import type { AppSettings, Approach, CalendarEvent, DailyEntry, Medication, Problem, Todo } from '../domain/types';
import { tombKey, type SyncTable, type Tombstone } from '../domain/sync';

/** 端末どうしの同期の設定と状態（この端末だけのもの。バックアップには入れない） */
export interface SyncConfigRow {
  key: 'sync';
  url: string;
  token: string;
  passphrase: string;
  enabled: boolean;
  deviceId: string;
  lastSyncAt?: number;
  lastError?: string;
  /** 最後に合わせたサーバーの版 */
  remoteVersion?: number;
}

type SettingsRow = AppSettings & { key: 'app' };

export class BuhiLogDB extends Dexie {
  problems!: Table<Problem, string>;
  approaches!: Table<Approach, string>;
  dailyEntries!: Table<DailyEntry, string>;
  settings!: Table<SettingsRow, string>;
  medications!: Table<Medication, string>;
  events!: Table<CalendarEvent, string>;
  todos!: Table<Todo, string>;
  tombstones!: Table<Tombstone, string>;
  syncConfig!: Table<SyncConfigRow, string>;
  /** 同期の書き込み中は、「変更があった」と数えない（同期が同期を呼ばないように） */
  applyingSync = false;
  /** 消した印の書き込み（消したあとに、少し遅れて行う）。同期の前に、これが終わるのを待つ */
  private pendingTombstones = new Set<Promise<unknown>>();
  flushTombstones = () => Promise.all([...this.pendingTombstones]).then(() => undefined);
  private writeTombstone(op: () => Promise<unknown>) {
    const p: Promise<unknown> = Dexie.ignoreTransaction(op).catch(() => undefined).finally(() => this.pendingTombstones.delete(p));
    this.pendingTombstones.add(p);
  }
  /** 手元のデータが変わったときに呼ぶ（自動同期のきっかけ）。設定されていなければ何もしない */
  onLocalChange: (() => void) | null = null;

  constructor(name = 'buhilog') {
    super(name);
    // localDate を一意インデックスにして同日重複を防ぐ
    this.version(1).stores({
      problems: 'id, order, archivedAt',
      approaches: 'id, archivedAt',
      dailyEntries: 'id, &localDate',
      settings: 'key',
    });
    // v2: 困りごとの点数を 0〜10（0が良い）から 1〜5（5が良い）へ。既存の記録を一度だけ変換する。
    this.version(2)
      .stores({
        problems: 'id, order, archivedAt',
        approaches: 'id, archivedAt',
        dailyEntries: 'id, &localDate',
        settings: 'key',
      })
      .upgrade(async (tx) => {
        await tx.table('dailyEntries').toCollection().modify((e: { problemRatings?: Record<string, number | null> }) => {
          const r = e.problemRatings ?? {};
          for (const k of Object.keys(r)) if (typeof r[k] === 'number') r[k] = legacyRatingToNew(r[k] as number);
          e.problemRatings = r;
        });
        await tx.table('problems').toCollection().modify((p: { description?: string }) => {
          if (p.description) p.description = p.description.replace('（0＝よく眠れた）', '（5＝よく眠れた）');
        });
        await tx.table('settings').toCollection().modify((s: { schemaVersion?: number }) => { s.schemaVersion = 2; });
      });
    // v3: 中途覚醒は5区間に（6〜7時間目を廃止）、メモを3つに分割（旧「自由メモ」は「その他」へ）、睡眠の質のメモは「理由」として常に表示。
    this.version(3)
      .stores({
        problems: 'id, order, archivedAt',
        approaches: 'id, archivedAt',
        dailyEntries: 'id, &localDate',
        settings: 'key',
      })
      .upgrade(async (tx) => {
        await tx.table('dailyEntries').toCollection().modify((e: { awakenings?: unknown[]; note?: string; noteOther?: string }) => {
          if (Array.isArray(e.awakenings) && e.awakenings.length > 5) e.awakenings = e.awakenings.slice(0, 5);
          if (e.note) { e.noteOther = e.noteOther ? `${e.noteOther}\n${e.note}` : e.note; }
          delete e.note;
        });
        await tx.table('problems').toCollection().modify((p: { name?: string; noteLabel?: string; noteAlways?: boolean }) => {
          if (p.name === '睡眠の質') { p.noteLabel = '理由'; p.noteAlways = true; }
        });
        await tx.table('settings').toCollection().modify((s: { schemaVersion?: number }) => { s.schemaVersion = 3; });
      });
    // v4: 「いきいきサイン」（背筋の伸び・口角: 状態と「意識した」の2つの面）を追加。既存の項目・記録は変更しない。
    this.version(4)
      .stores({
        problems: 'id, order, archivedAt',
        approaches: 'id, archivedAt',
        dailyEntries: 'id, &localDate',
        settings: 'key',
      })
      .upgrade(async (tx) => {
        const problems = await tx.table('problems').toArray();
        const approaches = await tx.table('approaches').toArray();
        const settings = await tx.table('settings').get('app');
        const r = ensureVitalitySigns(problems, approaches, settings?.groupOrder, () => crypto.randomUUID(), Date.now());
        if (r.changed) {
          await tx.table('problems').bulkPut(r.problems);
          await tx.table('approaches').bulkPut(r.approaches);
          if (settings && r.groupOrder) await tx.table('settings').put({ ...settings, groupOrder: r.groupOrder });
        }
        await tx.table('settings').toCollection().modify((s: { schemaVersion?: number }) => { s.schemaVersion = 4; });
      });
    // v5: 日中要因の3項目（マルチタスク・コミュニケーション・誰かの役に立つ）を5段階評価へ。旧い記録は変換して引き継ぐ。
    this.version(5)
      .stores({
        problems: 'id, order, archivedAt',
        approaches: 'id, archivedAt',
        dailyEntries: 'id, &localDate',
        settings: 'key',
      })
      .upgrade(async (tx) => {
        const r = convertDayFactors(await tx.table('problems').toArray(), await tx.table('approaches').toArray(), await tx.table('dailyEntries').toArray(), () => crypto.randomUUID(), Date.now());
        if (r.changed) {
          await tx.table('problems').bulkPut(r.problems);
          await tx.table('approaches').bulkPut(r.approaches);
          await tx.table('dailyEntries').bulkPut(r.entries);
        }
        await tx.table('settings').toCollection().modify((s: { schemaVersion?: number }) => { s.schemaVersion = 5; });
      });
    // v6: 服薬の記録（クービビック・セルトラリン・トラゾドン・コンサータ・頭痛の頓服）。メモに文字で残っていた服薬を、読み取れた分だけ移す。
    this.version(6)
      .stores({
        problems: 'id, order, archivedAt',
        approaches: 'id, archivedAt',
        dailyEntries: 'id, &localDate',
        settings: 'key',
        medications: 'id, order, archivedAt',
      })
      .upgrade(async (tx) => {
        const r = ensureMedications(await tx.table('problems').toArray(), await tx.table('medications').toArray(), await tx.table('dailyEntries').toArray(), () => crypto.randomUUID(), Date.now());
        if (r.changed) {
          await tx.table('medications').bulkPut(r.medications);
          await tx.table('dailyEntries').bulkPut(r.entries);
        }
        await tx.table('settings').toCollection().modify((s: { schemaVersion?: number }) => { s.schemaVersion = 6; });
      });
    // v7: 予定（カレンダー）。新しい表を足すだけで、既存の記録には触れない。
    this.version(7)
      .stores({
        problems: 'id, order, archivedAt',
        approaches: 'id, archivedAt',
        dailyEntries: 'id, &localDate',
        settings: 'key',
        medications: 'id, order, archivedAt',
        events: 'id, date',
      })
      .upgrade(async (tx) => {
        await tx.table('settings').toCollection().modify((s: { schemaVersion?: number }) => { s.schemaVersion = 7; });
      });
    // v8: 朝要因に「出社前の活動（やる気）」（5段階）を足す。ほかの記録には触れない。
    this.version(8)
      .stores({
        problems: 'id, order, archivedAt',
        approaches: 'id, archivedAt',
        dailyEntries: 'id, &localDate',
        settings: 'key',
        medications: 'id, order, archivedAt',
        events: 'id, date',
      })
      .upgrade(async (tx) => {
        const r = ensureMorningMotivation(await tx.table('problems').toArray(), () => crypto.randomUUID(), Date.now());
        if (r.changed) await tx.table('problems').add(r.problems[r.problems.length - 1]);
        await tx.table('settings').toCollection().modify((s: { schemaVersion?: number }) => { s.schemaVersion = 8; });
      });
    // v9: ボタンの名前・筋肉痛・足と肩の分割・マルチタスクの向き・「生き生き」への名称変更（記録の削除はしない）
    this.version(9)
      .stores({
        problems: 'id, order, archivedAt',
        approaches: 'id, archivedAt',
        dailyEntries: 'id, &localDate',
        settings: 'key',
        medications: 'id, order, archivedAt',
        events: 'id, date',
      })
      .upgrade(async (tx) => {
        const st = await tx.table('settings').get('app');
        const r = applyV9(
          { problems: await tx.table('problems').toArray(), approaches: await tx.table('approaches').toArray(), entries: await tx.table('dailyEntries').toArray(), groupOrder: st?.groupOrder },
          () => crypto.randomUUID(), Date.now(),
        );
        await tx.table('problems').bulkPut(r.problems);
        await tx.table('approaches').bulkPut(r.approaches);
        await tx.table('dailyEntries').bulkPut(r.entries);
        await tx.table('settings').toCollection().modify((s: { schemaVersion?: number; groupOrder?: string[] }) => {
          s.schemaVersion = 9;
          if (r.groupOrder) s.groupOrder = r.groupOrder;
        });
      });
    // v10: ToDo（買い物・やること・いつか）。新しい表を足すだけで、既存の記録には触れない。
    this.version(10)
      .stores({
        problems: 'id, order, archivedAt',
        approaches: 'id, archivedAt',
        dailyEntries: 'id, &localDate',
        settings: 'key',
        medications: 'id, order, archivedAt',
        events: 'id, date',
        todos: 'id, list, order',
      })
      .upgrade(async (tx) => {
        await tx.table('settings').toCollection().modify((s: { schemaVersion?: number }) => { s.schemaVersion = 10; });
      });
    // v11: 「出社前の活動（やる気）」のすぐ下に、やる気を上げる方法（実施した／実施しなかった）を足す。ほかの記録には触れない。
    this.version(11)
      .stores({
        problems: 'id, order, archivedAt',
        approaches: 'id, archivedAt',
        dailyEntries: 'id, &localDate',
        settings: 'key',
        medications: 'id, order, archivedAt',
        events: 'id, date',
        todos: 'id, list, order',
      })
      .upgrade(async (tx) => {
        const r = ensureMotivationActions(await tx.table('problems').toArray(), await tx.table('approaches').toArray(), () => crypto.randomUUID(), Date.now());
        if (r.changed) await tx.table('approaches').bulkPut(r.approaches);
        await tx.table('settings').toCollection().modify((s: { schemaVersion?: number }) => { s.schemaVersion = 11; });
      });
    // v12: やる気を上げる方法は「やる気が3以下のときだけ」出す。ほかの記録には触れない。
    this.version(12)
      .stores({
        problems: 'id, order, archivedAt',
        approaches: 'id, archivedAt',
        dailyEntries: 'id, &localDate',
        settings: 'key',
        medications: 'id, order, archivedAt',
        events: 'id, date',
        todos: 'id, list, order',
      })
      .upgrade(async (tx) => {
        const r = ensureMotivationActions(await tx.table('problems').toArray(), await tx.table('approaches').toArray(), () => crypto.randomUUID(), Date.now());
        if (r.changed) await tx.table('approaches').bulkPut(r.approaches);
        await tx.table('settings').toCollection().modify((s: { schemaVersion?: number }) => { s.schemaVersion = 12; });
      });
    // v13: 服薬に「デエビゴ」（たまに飲む薬。2.5mg か 5mg）を足す。ほかの記録には触れない。
    this.version(13)
      .stores({
        problems: 'id, order, archivedAt',
        approaches: 'id, archivedAt',
        dailyEntries: 'id, &localDate',
        settings: 'key',
        medications: 'id, order, archivedAt',
        events: 'id, date',
        todos: 'id, list, order',
      })
      .upgrade(async (tx) => {
        const r = ensureDaevigo(await tx.table('medications').toArray(), () => crypto.randomUUID(), Date.now());
        if (r.changed) await tx.table('medications').add(r.medications[r.medications.length - 1]);
        await tx.table('settings').toCollection().modify((s: { schemaVersion?: number }) => { s.schemaVersion = 13; });
      });
    // v14: 睡眠に「朝の耳鳴り」（5段階）を、「睡眠の質」のすぐ下に足す。ほかの記録には触れない。
    this.version(14)
      .stores({
        problems: 'id, order, archivedAt',
        approaches: 'id, archivedAt',
        dailyEntries: 'id, &localDate',
        settings: 'key',
        medications: 'id, order, archivedAt',
        events: 'id, date',
        todos: 'id, list, order',
      })
      .upgrade(async (tx) => {
        const r = ensureMorningTinnitus(await tx.table('problems').toArray(), () => crypto.randomUUID(), Date.now());
        if (r.changed) await tx.table('problems').bulkPut(r.problems);
        await tx.table('settings').toCollection().modify((s: { schemaVersion?: number }) => { s.schemaVersion = 14; });
      });
    // v15: デエビゴを「ふだん飲む薬」（基本5mg）に、セルトラリンの基本の量を25mgに。過去の記録には触れない。
    this.version(15)
      .stores({
        problems: 'id, order, archivedAt',
        approaches: 'id, archivedAt',
        dailyEntries: 'id, &localDate',
        settings: 'key',
        medications: 'id, order, archivedAt',
        events: 'id, date',
        todos: 'id, list, order',
      })
      .upgrade(async (tx) => {
        const r = applyBaseDoseChanges(await tx.table('medications').toArray(), Date.now());
        if (r.changed) await tx.table('medications').bulkPut(r.medications);
        await tx.table('settings').toCollection().modify((s: { schemaVersion?: number }) => { s.schemaVersion = 15; });
      });
    // v16: 端末どうしの同期。「消した印」と、同期の設定の表を足す。既存の記録には触れない。
    this.version(16)
      .stores({
        problems: 'id, order, archivedAt',
        approaches: 'id, archivedAt',
        dailyEntries: 'id, &localDate',
        settings: 'key',
        medications: 'id, order, archivedAt',
        events: 'id, date',
        todos: 'id, list, order',
        tombstones: 'key, deletedAt',
        syncConfig: 'key',
      })
      .upgrade(async (tx) => {
        await tx.table('settings').toCollection().modify((s: { schemaVersion?: number }) => { s.schemaVersion = 16; });
      });

    // v17: コンサータに、自分用の注意メモ（睡眠が悪い日は飲まない）を付ける。ほかの記録には触れない。
    this.version(17)
      .stores({
        problems: 'id, order, archivedAt',
        approaches: 'id, archivedAt',
        dailyEntries: 'id, &localDate',
        settings: 'key',
        medications: 'id, order, archivedAt',
        events: 'id, date',
        todos: 'id, list, order',
        tombstones: 'key, deletedAt',
        syncConfig: 'key',
      })
      .upgrade(async (tx) => {
        const r = applyCautions(await tx.table('medications').toArray(), Date.now());
        if (r.changed) await tx.table('medications').bulkPut(r.medications);
        await tx.table('settings').toCollection().modify((s: { schemaVersion?: number }) => { s.schemaVersion = 17; });
      });

    // ※ 新しい版（this.version(N)）は、必ずこの「消した印」の設定より上に書く。
    //   テーブルを使ったあとに版を足すと、テーブルが作り直されて、下の設定（フック）が効かなくなる。
    // 消した印: 予定・ToDo・記録を消したとき、同期のために残す。同じ項目を作り直したら、印は外す。
    const track = (name: SyncTable, keyOf: (o: { id: string; localDate?: string }) => string) => {
      const table = this.table(name);
      table.hook('creating', (_pk, obj) => {
        if (this.applyingSync) return;
        this.onLocalChange?.();
        this.writeTombstone(() => this.tombstones.delete(tombKey(name, keyOf(obj))));
      });
      table.hook('updating', () => { if (!this.applyingSync) this.onLocalChange?.(); });
      table.hook('deleting', (_pk, obj) => {
        if (this.applyingSync) return;
        this.onLocalChange?.();
        const t: Tombstone = { key: tombKey(name, keyOf(obj)), table: name, id: keyOf(obj), deletedAt: Date.now() };
        this.writeTombstone(() => this.tombstones.put(t));
      });
    };
    track('events', (o) => o.id);
    track('todos', (o) => o.id);
    track('dailyEntries', (o) => o.localDate ?? o.id);
    for (const n of ['problems', 'approaches', 'medications'] as const) {
      const table = this.table(n);
      table.hook('creating', () => { if (!this.applyingSync) this.onLocalChange?.(); });
      table.hook('updating', () => { if (!this.applyingSync) this.onLocalChange?.(); });
    }
    this.settings.hook('updating', () => { if (!this.applyingSync) this.onLocalChange?.(); });
  }
}

export const db = new BuhiLogDB();
