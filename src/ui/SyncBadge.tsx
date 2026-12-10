import { useSyncExternalStore } from 'react';
import { getSyncStatus, subscribeSyncStatus } from '../sync/auto';

/** 画面の上に出す、同期の小さな状態表示（同期がオフのときは出さない）。エラーのときは、押すと設定へ */
export function SyncBadge({ onOpen }: { onOpen: () => void }) {
  const s = useSyncExternalStore(subscribeSyncStatus, getSyncStatus);
  if (s.state === 'off') return null;
  const label = s.state === 'syncing' ? '同期中…' : s.state === 'error' ? '同期できていません' : '同期OK';
  return (
    <button type="button" className={`syncbadge ${s.state}`} onClick={onOpen} aria-label={`同期の状態: ${label}`}>
      <span aria-hidden="true">{s.state === 'error' ? '⚠' : '☁'}</span> {label}
    </button>
  );
}
