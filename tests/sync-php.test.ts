// 本物のPHPの受付と、同期のエンジンをつなぐ確認（手元で php -S を動かしたときだけ実行）。
//   BUHILOG_PHP_URL=http://127.0.0.1:8099/index.php BUHILOG_PHP_TOKEN=... npm test -- tests/sync-php.test.ts
import { BuhiLogDB } from '../src/db/db';
import { createRepo } from '../src/db/repo';
import { saveSyncConfig, syncOnce } from '../src/sync/engine';

const URL_ = process.env.BUHILOG_PHP_URL;
const TOKEN = process.env.BUHILOG_PHP_TOKEN ?? '';
const run = URL_ ? describe : describe.skip;

run('本物のPHPの受付との同期', () => {
  it('2台の端末が、PHPの受付を通して、予定・ToDo・消した印まで合う', async () => {
    const mk = async (name: string) => {
      const db = new BuhiLogDB(name);
      const repo = createRepo(db);
      await db.settings.put({ ...(await repo.saveSettings({ onboardingCompleted: true })), key: 'app' });
      await saveSyncConfig(db, { url: URL_!, token: TOKEN, passphrase: '本物のテスト', enabled: true });
      return { db, repo };
    };
    const a = await mk('php-a'); const b = await mk('php-b');
    const t = await a.repo.addTodo('shop', 'PHP経由の牛乳');
    await a.repo.saveEvent({ title: 'PHP経由の予定', date: '2026-12-24', allDay: true });
    await syncOnce(a.db); await syncOnce(b.db);
    expect((await b.repo.listTodos()).map((x) => x.text)).toEqual(['PHP経由の牛乳']);
    expect((await b.repo.listEvents()).map((x) => x.title)).toEqual(['PHP経由の予定']);
    await b.repo.deleteTodo(t.id);
    await new Promise((r) => setTimeout(r, 50));
    await syncOnce(b.db); await syncOnce(a.db);
    expect(await a.repo.listTodos()).toHaveLength(0);
    await expect(syncOnce(await (async () => { const c = await mk('php-c'); await saveSyncConfig(c.db, { token: 'wrong' }); return c.db; })())).rejects.toMatchObject({ code: 'auth' });
  }, 30_000);
});
