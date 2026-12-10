import type { BuhiLogDB } from '../db/db';
import { getSyncConfig, saveSyncConfig, syncOnce, SyncError } from './engine';

/**
 * 自動の同期。アプリを開いたとき・画面にもどったとき・ネットにつながったとき・記録を変えたとき（少し待ってから）・
 * 開いている間の一定の間隔で、同期する。アプリを閉じている間は動かない（iPhoneの制約）。
 */
export interface SyncStatus {
  state: 'off' | 'idle' | 'syncing' | 'error';
  lastSyncAt?: number;
  error?: string;
  errorCode?: SyncError['code'];
}

let status: SyncStatus = { state: 'off' };
const listeners = new Set<() => void>();
export const getSyncStatus = () => status;
export function subscribeSyncStatus(fn: () => void): () => void { listeners.add(fn); return () => listeners.delete(fn); }
/** 状態を「オフ」に戻す（全データを削除したときなど） */
export const resetSyncStatus = () => setStatus({ state: 'off' });
const setStatus = (s: SyncStatus) => { status = s; listeners.forEach((f) => f()); };

/** 入力途中（未保存）の画面があるかどうか。同期で手元が変わったとき、入力中の画面を作り直さないために使う */
let dirty = false;
export const setUnsavedInput = (v: boolean) => { dirty = v; };
export const hasUnsavedInput = () => dirty;

interface Opts { fetchFn?: typeof fetch; debounceMs?: number; intervalMs?: number; onPulled?: () => void }
let current: { run: () => Promise<void> } | null = null;

/** 今すぐ同期する（設定画面のボタン用）。自動同期が動いていなければ、1回だけ実行する */
export async function syncNow(db: BuhiLogDB, opts: Opts = {}): Promise<void> {
  if (current) return current.run();
  await runOnce(db, opts);
}

async function runOnce(db: BuhiLogDB, opts: Opts): Promise<void> {
  const cfg = await getSyncConfig(db);
  if (!cfg?.enabled) { setStatus({ state: 'off' }); return; }
  setStatus({ state: 'syncing', lastSyncAt: cfg.lastSyncAt });
  try {
    const r = await syncOnce(db, opts.fetchFn);
    setStatus({ state: 'idle', lastSyncAt: r.at });
    if (r.pulled) opts.onPulled?.();
  } catch (e) {
    const err = e instanceof SyncError ? e : new SyncError('server', e instanceof Error ? e.message : '同期に失敗しました');
    const lastError = err.message;
    await saveSyncConfig(db, { lastError }).catch(() => undefined);
    // ネットワークの一時的な失敗は、静かに次の機会を待つ（それでも状態としては「エラー」にして、設定で見られるようにする）
    setStatus({ state: 'error', lastSyncAt: cfg.lastSyncAt, error: lastError, errorCode: err.code });
  }
}

export function startAutoSync(db: BuhiLogDB, opts: Opts = {}): () => void {
  const debounceMs = opts.debounceMs ?? 3000;
  const intervalMs = opts.intervalMs ?? 5 * 60_000;
  let running = false, again = false, stopped = false;
  let debounce: ReturnType<typeof setTimeout> | undefined;

  const run = async (): Promise<void> => {
    if (stopped) return;
    if (running) { again = true; return; }
    running = true;
    try { await runOnce(db, opts); } finally { running = false; }
    if (again && !stopped) { again = false; await run(); }
  };
  const later = () => { clearTimeout(debounce); debounce = setTimeout(() => void run(), debounceMs); };
  const onVisible = () => { if (document.visibilityState === 'visible') void run(); };

  db.onLocalChange = later;
  document.addEventListener('visibilitychange', onVisible);
  window.addEventListener('online', later);
  const timer = setInterval(() => { if (document.visibilityState === 'visible') void run(); }, intervalMs);
  const first = setTimeout(() => void run(), 800);
  current = { run };
  return () => {
    stopped = true;
    clearTimeout(debounce); clearTimeout(first); clearInterval(timer);
    document.removeEventListener('visibilitychange', onVisible);
    window.removeEventListener('online', later);
    if (db.onLocalChange === later) db.onLocalChange = null;
    if (current?.run === run) current = null;
  };
}
