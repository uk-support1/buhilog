import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import Dexie from 'dexie';
import { BuhiLogDB } from '../src/db/db';
import { createRepo } from '../src/db/repo';
import { parseBackup } from '../src/db/backup';
import { applyCautions, CONCERTA_CAUTION } from '../src/domain/medications';
import { Today } from '../src/features/Today';
import type { Medication } from '../src/domain/types';

const mk = (id: string, name: string, extra: Partial<Medication> = {}): Medication =>
  ({ id, name, kind: 'taken', group: '朝要因', section: '服薬', order: 0, createdAt: 0, updatedAt: 0, ...extra });

describe('コンサータの注意メモ', () => {
  it('内容: 睡眠が悪い日は飲まない／良い日は効果高く副作用少ない／副作用の例', () => {
    expect(CONCERTA_CAUTION.title).toContain('睡眠が悪い日');
    for (const w of ['睡眠が悪い日', '副作用が強くなり', '効果も低い', '睡眠が良い日', '効果が高く', '副作用も少ない', '頭痛', '食いしばり', 'イライラ']) expect(CONCERTA_CAUTION.text).toContain(w);
  });
  it('コンサータに付ける。何度実行しても同じ。自分で書いた注意メモは上書きしない。他の薬には付かない', () => {
    const r = applyCautions([mk('c', 'コンサータ'), mk('x', 'ロキソニン')], 5);
    expect(r.changed).toBe(true);
    expect(r.medications[0]).toMatchObject({ caution: CONCERTA_CAUTION.text, cautionTitle: CONCERTA_CAUTION.title });
    expect(r.medications[1].caution).toBeUndefined();
    expect(applyCautions(r.medications, 6).changed).toBe(false);
    const mine = applyCautions([mk('c', 'コンサータ', { caution: '自分の文' })], 7);
    expect(mine.changed).toBe(false);
    expect(mine.medications[0].caution).toBe('自分の文');
  });
  it('旧いDBを開くと付く。旧い形式のバックアップの復元でも付く', async () => {
    const legacy = new Dexie('legacy-v16');
    const stores = { problems: 'id, order, archivedAt', approaches: 'id, archivedAt', dailyEntries: 'id, &localDate', settings: 'key', medications: 'id, order, archivedAt', events: 'id, date', todos: 'id, list, order', tombstones: 'key, deletedAt', syncConfig: 'key' };
    for (let v = 1; v <= 16; v++) legacy.version(v).stores(stores);
    await legacy.table('medications').add(mk('c', 'コンサータ'));
    await legacy.table('settings').add({ key: 'app', schemaVersion: 16, onboardingCompleted: true, backupReminderDays: 14 });
    legacy.close();
    const repo = createRepo(new BuhiLogDB('legacy-v16'));
    expect((await repo.listMedications())[0].caution).toBe(CONCERTA_CAUTION.text);
    const old = { formatVersion: 2, exportedAt: '2026-12-01T00:00:00Z', problems: [], approaches: [], medications: [mk('c', 'コンサータ')], dailyEntries: [], settings: { schemaVersion: 16, onboardingCompleted: true, backupReminderDays: 14 } };
    const r = parseBackup(JSON.stringify(old));
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.backup.medications[0].caution).toBe(CONCERTA_CAUTION.text);
  });
});

describe('今日の画面：注意メモのアコーディオン', () => {
  async function setup(name: string) {
    const d = new BuhiLogDB(name);
    const repo = createRepo(d);
    await d.medications.bulkAdd([
      mk('c', 'コンサータ', { cautionTitle: CONCERTA_CAUTION.title, caution: CONCERTA_CAUTION.text }),
      mk('t', '別の薬（注意メモなし）', { order: 1 }),
      mk('z', 'もう一つの薬', { order: 2 }),
    ]);
    await repo.addProblem('睡眠の質', undefined, '睡眠');
    await repo.addApproach('朝の習慣', [], undefined, '朝要因');
    return repo;
  }
  it('ふだんは閉じている。「飲んだ」を選ぶと開き、自分で閉じることもできる。メモのない薬には出ない', async () => {
    const user = userEvent.setup();
    const repo = await setup('caut1');
    render(<Today repo={repo} initialDate="2026-12-14" />);
    await user.click(await screen.findByRole('tab', { name: /朝要因/ }));
    const group = await screen.findByRole('radiogroup', { name: 'コンサータ' });
    const det = group.querySelector('details')!;
    expect(det.open).toBe(false);
    expect(within(det).getByText(/注意メモ：睡眠が悪い日は、絶対に飲まない/)).toBeInTheDocument();
    expect(screen.getByRole('radiogroup', { name: '別の薬（注意メモなし）' }).querySelector('details')).toBeNull();
    await user.click(within(group).getByRole('radio', { name: '飲まなかった' }));
    expect(group.querySelector('details')!.open).toBe(false); // 飲まなかったでは開かない
    await user.click(within(group).getByRole('radio', { name: '飲んだ' }));
    await waitFor(() => expect(group.querySelector('details')!.open).toBe(true));
    expect(group.querySelector('.cautiontext')!.textContent).toContain('副作用の例：頭痛、食いしばり、イライラ');
    group.querySelector('summary')!.click(); // 自分で閉じる
    await waitFor(() => expect(group.querySelector('details')!.open).toBe(false));
  });
  it('「すべて飲んだ」を押しても、注意メモが開く', async () => {
    const user = userEvent.setup();
    const repo = await setup('caut2');
    render(<Today repo={repo} initialDate="2026-12-14" />);
    await user.click(await screen.findByRole('tab', { name: /朝要因/ }));
    const group = await screen.findByRole('radiogroup', { name: 'コンサータ' });
    expect(group.querySelector('details')!.open).toBe(false);
    await user.click(screen.getByRole('button', { name: /すべて飲んだ/ }));
    await waitFor(() => expect(group.querySelector('details')!.open).toBe(true));
  });
});
