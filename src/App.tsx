import { useEffect, useState } from 'react';
import { repo } from './db/repo';
import { Today } from './features/Today';
import { Manage } from './features/Manage';
import { History } from './features/History';
import { Review } from './features/Review';
import { Calendar } from './features/Calendar';
import { TodoPage } from './features/Todo';
import { Settings } from './features/Settings';
import { BackupReminder } from './features/BackupReminder';
import { Welcome } from './features/Welcome';
import { UpdateBanner } from './ui/UpdateBanner';
import { SyncBadge } from './ui/SyncBadge';
import { db } from './db/db';
import { hasUnsavedInput, startAutoSync } from './sync/auto';
import { Buhio } from './ui/Buhio';

type Tab = 'record' | 'calendar' | 'todo' | 'review' | 'settings';
type Sub = 'today' | 'history' | 'manage';

export function App() {
  const [ready, setReady] = useState(false);
  const [onboarded, setOnboarded] = useState(false);
  const [tab, setTab] = useState<Tab>('record');
  const [sub, setSub] = useState<Sub>('today');
  const [editDate, setEditDate] = useState<string | undefined>();
  const [key, setKey] = useState(0);
  const [calDate, setCalDate] = useState<string | undefined>();
  const [todoCount, setTodoCount] = useState(0);
  const [tick, setTick] = useState(0); // 同期で手元のデータが変わったら増やす（画面を読み直す）

  useEffect(() => {
    void repo.getSettings().then((s) => { setOnboarded(s.onboardingCompleted); setReady(true); });
    void repo.listTodos().then((t) => setTodoCount(t.length));
  }, []);

  // 自動の同期（設定でオンにしてあるときだけ動く）。手元が変わったら、入力中でない画面だけ読み直す
  useEffect(() => {
    if (!ready || !onboarded) return;
    return startAutoSync(db, { onPulled: () => { setTick((t) => t + 1); if (!hasUnsavedInput()) setKey((k) => k + 1); } });
  }, [ready, onboarded]);

  if (!ready) return null;
  if (!onboarded) return <Welcome repo={repo} onDone={() => setOnboarded(true)} />;

  return (
    <div className="app">
      <header><Buhio size={48} pose="jumping" /><span>ぶひろぐ</span><SyncBadge onOpen={() => setTab('settings')} /></header>
      <main>
        <UpdateBanner />
        {tab !== 'settings' && <BackupReminder key={`${tab}-${sub}`} repo={repo} onGo={() => setTab('settings')} />}
        {tab === 'record' && (
          <>
            <nav className="subnav" aria-label="記録メニュー">
              {([['today', '今日'], ['history', '履歴'], ['manage', '管理']] as [Sub, string][]).map(([s, l]) => (
                <button key={s} className={sub === s ? 'sel' : ''} onClick={() => { setSub(s); if (s === 'today') setEditDate(undefined); setKey((k) => k + 1); }}>{l}</button>
              ))}
            </nav>
            {sub === 'today' && <Today key={`${key}-${editDate ?? ''}`} repo={repo} initialDate={editDate} onOpenCalendar={(d) => { setCalDate(d); setTab('calendar'); }} />}
            {sub === 'history' && <History key={tick} repo={repo} onEdit={(d) => { setEditDate(d); setSub('today'); }} />}
            {sub === 'manage' && <Manage key={tick} repo={repo} />}
          </>
        )}
        {tab === 'calendar' && <Calendar key={`${calDate ?? 'cal'}-${tick}`} repo={repo} initialDate={calDate} onPick={(d) => { setEditDate(d); setSub('today'); setTab('record'); setKey((k) => k + 1); }} />}
        {tab === 'todo' && <TodoPage key={tick} repo={repo} onCount={setTodoCount} />}
        {tab === 'review' && <Review key={tick} repo={repo} />}
        {tab === 'settings' && <Settings repo={repo} onSynced={() => { setTick((t) => t + 1); if (!hasUnsavedInput()) setKey((k) => k + 1); }} onRestored={() => { setOnboarded(true); setKey((k) => k + 1); setTab('record'); setSub('today'); }} onWiped={() => { setOnboarded(false); setTab('record'); setSub('today'); }} />}
      </main>
      <nav className="tabs" aria-label="メインメニュー">
        {([['record', '記録'], ['calendar', '予定'], ['todo', 'ToDo'], ['review', 'ふりかえり'], ['settings', '設定']] as [Tab, string][]).map(([t, l]) => (
          <button key={t} className={tab === t ? 'sel' : ''} aria-current={tab === t ? 'page' : undefined} onClick={() => { if (t === 'calendar') setCalDate(undefined); setTab(t); }}>{l}{t === 'todo' && todoCount > 0 && <span className="tabbadge" aria-label={`${todoCount}件`}>{todoCount}</span>}</button>
        ))}
      </nav>
    </div>
  );
}
