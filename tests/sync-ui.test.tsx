import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { vi } from 'vitest';
import { BuhiLogDB } from '../src/db/db';
import { createRepo } from '../src/db/repo';
import { getSyncStatus, resetSyncStatus, setUnsavedInput, hasUnsavedInput, startAutoSync } from '../src/sync/auto';
import { getSyncConfig, saveSyncConfig } from '../src/sync/engine';
import { SyncPanel } from '../src/features/SyncPanel';
import { SyncBadge } from '../src/ui/SyncBadge';
import { kdf } from '../src/sync/crypto';
import { fakeSyncServer } from './helpers/fakeSyncServer';

kdf.iterations = 1000; // 試験を速くするため（本番は20万回）

const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('自動の同期（startAutoSync）', () => {
  it('開いたときに同期し、記録を変えると少し待って同期する。止めると動かない', async () => {
    const server = fakeSyncServer();
    const db = new BuhiLogDB('auto1');
    const repo = createRepo(db);
    await db.settings.put({ ...(await repo.saveSettings({ onboardingCompleted: true })), key: 'app' });
    await saveSyncConfig(db, { url: 'https://example.test/', token: 'tok', passphrase: 'pass', enabled: true });
    const stop = startAutoSync(db, { fetchFn: server.fetchFn, debounceMs: 20, intervalMs: 1_000_000 });
    await waitFor(() => expect(server.state.version).toBe(1), { timeout: 3000 }); // 最初の同期
    expect(getSyncStatus().state).toBe('idle');
    await repo.addTodo('shop', '牛乳');
    await waitFor(() => expect(server.state.version).toBe(2), { timeout: 3000 }); // 変更のあと
    stop();
    await repo.addTodo('shop', '卵');
    await tick(150);
    expect(server.state.version).toBe(2); // 止めたあとは、同期しない
  });

  it('同期がオフなら何もしない。失敗は、状態とエラーの文に残る', async () => {
    const server = fakeSyncServer('other');
    const db = new BuhiLogDB('auto2');
    const repo = createRepo(db);
    await db.settings.put({ ...(await repo.saveSettings({ onboardingCompleted: true })), key: 'app' });
    await saveSyncConfig(db, { url: 'https://example.test/', token: 'bad', passphrase: 'pass', enabled: false });
    const stop = startAutoSync(db, { fetchFn: server.fetchFn, debounceMs: 10, intervalMs: 1_000_000 });
    await tick(1200);
    expect(server.calls).toEqual([]);
    await saveSyncConfig(db, { enabled: true });
    await repo.addTodo('shop', 'x');
    await waitFor(() => expect(getSyncStatus().state).toBe('error'), { timeout: 3000 });
    expect(getSyncStatus().errorCode).toBe('auth');
    expect((await getSyncConfig(db))?.lastError).toContain('合言葉');
    stop();
  });

  it('入力途中の目印を覚えておける', () => {
    setUnsavedInput(true); expect(hasUnsavedInput()).toBe(true);
    setUnsavedInput(false); expect(hasUnsavedInput()).toBe(false);
  });
});

describe('同期の設定画面（SyncPanel）', () => {
  it('合言葉を作り、接続テストして、オンにすると同期される。サーバー用のファイルも出せる', async () => {
    const user = userEvent.setup();
    const server = fakeSyncServer();
    vi.stubGlobal('fetch', server.fetchFn);
    const db = new BuhiLogDB('panel1');
    const repo = createRepo(db);
    await db.settings.put({ ...(await repo.saveSettings({ onboardingCompleted: true })), key: 'app' });
    await repo.addTodo('shop', '牛乳');
    render(<SyncPanel db={db} />);
    const sec = await screen.findByRole('region', { name: '端末どうしの同期' });
    const turnOn = within(sec).getByRole('button', { name: '同期をオンにする' });
    expect(turnOn).toBeDisabled();
    expect(within(sec).getByRole('button', { name: /index\.php/ })).toBeDisabled(); // 合言葉を作るまでは出せない
    await user.click(within(sec).getByRole('button', { name: '新しく作る' }));
    expect((within(sec).getByLabelText('合言葉') as HTMLInputElement).value.length).toBeGreaterThanOrEqual(16);
    expect(within(sec).getByRole('button', { name: /index\.php/ })).toBeEnabled();
    await user.type(within(sec).getByLabelText('サーバーのアドレス'), 'https://example.test/buhilog-sync/index.php');
    await user.type(within(sec).getByLabelText('パスフレーズ'), 'ひみつの合い言葉');
    // サーバーの合言葉を、いま作ったものに合わせる
    const token = (within(sec).getByLabelText('合言葉') as HTMLInputElement).value;
    const real = fakeSyncServer(token);
    vi.stubGlobal('fetch', real.fetchFn);
    await user.click(within(sec).getByRole('button', { name: '接続テスト' }));
    expect(await within(sec).findByText(/つながりました/)).toBeInTheDocument();
    await user.click(within(sec).getByRole('button', { name: '同期をオンにする' }));
    expect(await within(sec).findByText(/同期をオンにしました/)).toBeInTheDocument();
    expect(real.state.version).toBe(1); // 手元のToDoが、暗号化されて送られた
    expect(JSON.stringify(real.state.envelope)).not.toContain('牛乳');
    expect((await getSyncConfig(db))?.enabled).toBe(true);
    vi.unstubAllGlobals();
  });

  it('設定コードで、2台目の入力を省ける', async () => {
    const user = userEvent.setup();
    const db = new BuhiLogDB('panel2');
    render(<SyncPanel db={db} />);
    const sec = await screen.findByRole('region', { name: '端末どうしの同期' });
    const code = btoa(unescape(encodeURIComponent(JSON.stringify({ url: 'https://x.test/a.php', token: 'a'.repeat(32), passphrase: 'ぱすふれーず' }))));
    await user.type(within(sec).getByLabelText('設定コード'), code);
    await user.click(within(sec).getByRole('button', { name: '入れる' }));
    expect((within(sec).getByLabelText('サーバーのアドレス') as HTMLInputElement).value).toBe('https://x.test/a.php');
    expect((within(sec).getByLabelText('パスフレーズ') as HTMLInputElement).value).toBe('ぱすふれーず');
  });
});

describe('同期の状態表示（SyncBadge）', () => {
  it('同期がオフなら出ない', () => {
    resetSyncStatus();
    const { container } = render(<SyncBadge onOpen={() => {}} />);
    expect(container.textContent).toBe('');
  });
});
