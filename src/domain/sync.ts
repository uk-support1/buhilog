import type { Approach, CalendarEvent, DailyEntry, Medication, Problem, Todo } from './types';

/**
 * 端末どうしの同期で、データを足し合わせる決まり（純粋な関数。通信や保存はしない）。
 *  - 同じ項目（id。記録は日付）が両方にあれば、新しく直したほう（updatedAt が大きいほう）を残す。同じなら手元を残す。
 *  - 消した項目は「消した印（tombstone）」を残し、新しい直しがない限り、相手の端末でも消える。
 *    消したあとに、別の端末で直された項目は、残る（消えた分より新しい直しを優先）。
 *  - 記録（1日1件）は、日付で合わせる（端末ごとに id が違っても、同じ日の記録は1つにまとまる）。
 */
export interface Tombstone { key: string; table: SyncTable; id: string; deletedAt: number }

export type SyncTable = 'problems' | 'approaches' | 'dailyEntries' | 'medications' | 'events' | 'todos';
export const SYNC_TABLES: SyncTable[] = ['problems', 'approaches', 'dailyEntries', 'medications', 'events', 'todos'];

/** 同期する設定（画面のグループの並びなど）。updatedAt が新しいほうを丸ごと残す */
export interface SyncSettings { groupOrder?: string[]; boostActions?: { id: string; name: string; archivedAt?: number }[]; updatedAt?: number }

export interface SyncData {
  problems: Problem[];
  approaches: Approach[];
  dailyEntries: DailyEntry[];
  medications: Medication[];
  events: CalendarEvent[];
  todos: Todo[];
  tombstones: Tombstone[];
  settings: SyncSettings;
}

export const emptySyncData = (): SyncData => ({ problems: [], approaches: [], dailyEntries: [], medications: [], events: [], todos: [], tombstones: [], settings: {} });

type Rec = { id: string; updatedAt: number; localDate?: string };
/** 記録は日付、ほかは id で同じ項目とみなす */
export const recKey = (table: SyncTable, r: Rec) => `${table}:${table === 'dailyEntries' ? r.localDate : r.id}`;
export const tombKey = (table: SyncTable, idOrDate: string) => `${table}:${idOrDate}`;

/** 消した印は、半年たったら捨てる */
export const TOMBSTONE_TTL_MS = 180 * 86_400_000;

export interface Diff {
  /** 手元に書き込む（追加・更新）項目 */
  upsert: Record<SyncTable, Rec[]>;
  /** 手元から消す項目（テーブルごとの、手元の id） */
  remove: Record<SyncTable, string[]>;
  tombstones: Tombstone[];
  settings: SyncSettings | null;
}

const emptyMap = <T,>(v: () => T): Record<SyncTable, T> => ({ problems: v(), approaches: v(), dailyEntries: v(), medications: v(), events: v(), todos: v() });

export function mergeData(local: SyncData, remote: SyncData, now = Date.now()): { merged: SyncData; diff: Diff; localChanged: boolean } {
  // 消した印: 両方を合わせ、同じ項目なら新しいほうの時刻。古すぎるものは捨てる
  const tomb = new Map<string, Tombstone>();
  for (const t of [...local.tombstones, ...remote.tombstones]) {
    const cur = tomb.get(t.key);
    if (!cur || t.deletedAt > cur.deletedAt) tomb.set(t.key, t);
  }
  for (const [k, t] of tomb) if (now - t.deletedAt > TOMBSTONE_TTL_MS) tomb.delete(k);

  const merged = emptySyncData();
  const diff: Diff = { upsert: emptyMap<Rec[]>(() => []), remove: emptyMap<string[]>(() => []), tombstones: [], settings: null };
  let localChanged = false;

  for (const table of SYNC_TABLES) {
    const l = new Map((local[table] as Rec[]).map((r) => [recKey(table, r), r]));
    const r = new Map((remote[table] as Rec[]).map((x) => [recKey(table, x), x]));
    const keys = new Set([...l.keys(), ...r.keys()]);
    const out: Rec[] = [];
    for (const k of keys) {
      const a = l.get(k), b = r.get(k);
      const pick = a && b ? (b.updatedAt > a.updatedAt ? b : a) : (a ?? b)!;
      const t = tomb.get(k);
      const dead = !!t && t.deletedAt >= pick.updatedAt; // 消した印のほうが新しければ、消す
      if (dead) {
        if (a) { diff.remove[table].push(a.id); localChanged = true; }
        continue;
      }
      out.push(pick);
      if (!a) { diff.upsert[table].push(pick); localChanged = true; }
      else if (pick !== a) {
        diff.upsert[table].push(pick); localChanged = true;
        // 同じ日の記録で id が違うときは、手元の古い id を消してから、新しい記録を入れる
        if (table === 'dailyEntries' && a.id !== pick.id) diff.remove[table].push(a.id);
      }
    }
    (merged[table] as Rec[]) = out;
  }
  merged.tombstones = [...tomb.values()];
  // 手元にない消した印は、手元にも保存する
  const localTombKeys = new Set(local.tombstones.map((t) => t.key));
  diff.tombstones = merged.tombstones.filter((t) => !localTombKeys.has(t.key));

  // 設定: 新しいほうを丸ごと
  const ls = local.settings, rs = remote.settings;
  merged.settings = (rs.updatedAt ?? 0) > (ls.updatedAt ?? 0) ? rs : ls;
  if (merged.settings === rs && rs !== ls && JSON.stringify(rs) !== JSON.stringify(ls)) { diff.settings = rs; localChanged = true; }
  return { merged, diff, localChanged };
}

/** 比べやすい形（並びと、項目の順番をそろえた文字列）。同期で「変わったか」の判断に使う */
export function canonical(d: SyncData): string {
  const sortBy = <T,>(xs: T[], k: (x: T) => string) => [...xs].sort((a, b) => k(a).localeCompare(k(b)));
  return JSON.stringify({
    problems: sortBy(d.problems, (x) => x.id), approaches: sortBy(d.approaches, (x) => x.id), medications: sortBy(d.medications, (x) => x.id),
    events: sortBy(d.events, (x) => x.id), todos: sortBy(d.todos, (x) => x.id), dailyEntries: sortBy(d.dailyEntries, (x) => x.localDate),
    tombstones: sortBy(d.tombstones, (x) => x.key), settings: d.settings,
  });
}
