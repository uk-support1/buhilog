import { render, screen, within } from '@testing-library/react';
import { BuhiLogDB } from '../src/db/db';
import { createRepo } from '../src/db/repo';
import { medSeries } from '../src/domain/medSummary';
import { Review } from '../src/features/Review';
import { toLocalDate, addDays } from '../src/domain/date';
import type { DailyEntry, Medication } from '../src/domain/types';

const med = (id: string, name: string, order: number, extra: Partial<Medication> = {}): Medication =>
  ({ id, name, kind: 'dose', unit: 'mg', group: '前夜要因', order, createdAt: 0, updatedAt: 0, ...extra });
const en = (d: string, e: Partial<DailyEntry>): DailyEntry => ({ id: `e${d}`, localDate: d, problemRatings: {}, problemNotes: {}, approachStatuses: {}, createdAt: 0, updatedAt: 0, ...e });

describe('服薬のまとめ（domain）', () => {
  const meds = [med('t', 'トラゾドン', 1, { baseDose: 25 }), med('c', 'コンサータ', 2, { kind: 'taken', unit: undefined }), med('x', '使っていない薬', 3), med('s', 'セルトラリン', 0, { baseDose: 50 })];
  const es = [
    en('2026-12-01', { medIntake: { t: 25, c: 1, s: 50 } }),
    en('2026-12-02', { medIntake: { t: 12.5, c: 0, s: 50 } }),
    en('2026-12-03', { medIntake: { t: 0, c: 1 } }),
    en('2026-11-20', { medIntake: { t: 25 } }), // 期間の外
  ];
  it('期間の日数分の並びにし、記録のない日は null。量の平均は、飲んだ日だけ', () => {
    const r = medSeries(es, meds, '2026-12-03', 3);
    expect(r.map((s) => s.med.name)).toEqual(['セルトラリン', 'トラゾドン', 'コンサータ']); // 並びは med.order。記録のない薬は出さない
    const t = r.find((s) => s.med.id === 't')!;
    expect(t.days.map((d) => [d.date, d.value])).toEqual([['2026-12-01', 25], ['2026-12-02', 12.5], ['2026-12-03', 0]]);
    expect(t).toMatchObject({ recorded: 3, taken: 2, avgDose: 18.75, scaleMax: 25 });
    const c = r.find((s) => s.med.id === 'c')!;
    expect(c).toMatchObject({ recorded: 3, taken: 2, avgDose: null, scaleMax: 1 });
    const s = r.find((x) => x.med.id === 's')!;
    expect(s.days[2].value).toBeNull(); // 12/3 は未記録
    expect(s).toMatchObject({ recorded: 2, taken: 2, avgDose: 50 });
  });
});

describe('ふりかえり：服薬の記録', () => {
  it('記録のある薬が、飲んだ日の数つきで出る（コンサータも）。記録がなければ枠ごと出ない', async () => {
    const d = new BuhiLogDB('med-review');
    const repo = createRepo(d);
    await repo.addProblem('頭痛', undefined, '困りごと');
    await d.medications.bulkAdd([med('t', 'トラゾドン', 0, { baseDose: 25 }), med('c', 'コンサータ', 1, { kind: 'taken', unit: undefined }), med('x', '使っていない薬', 2)]);
    const render1 = render(<Review repo={repo} />);
    await screen.findByRole('heading', { name: /頭痛の推移/ });
    expect(screen.queryByRole('region', { name: '服薬の記録' })).toBeNull(); // 記録がない間は出ない
    render1.unmount();

    const today = toLocalDate();
    await repo.saveEntry({ localDate: addDays(today, -1), problemRatings: {}, problemNotes: {}, approachStatuses: {}, medIntake: { t: 25, c: 1 } });
    await repo.saveEntry({ localDate: today, problemRatings: {}, problemNotes: {}, approachStatuses: {}, medIntake: { t: 12.5, c: 0 } });
    render(<Review repo={repo} />);
    const sec = await screen.findByRole('heading', { name: '服薬の記録' });
    const card = sec.closest('section')!;
    const tra = within(card).getByRole('heading', { name: 'トラゾドン' }).closest('article')!;
    expect(tra.textContent).toMatch(/記録のある日\s*2日/);
    expect(tra.textContent).toMatch(/飲んだ日\s*2日/);
    expect(tra.textContent).toMatch(/平均\s*18\.8mg|平均\s*18\.7mg/);
    const con = within(card).getByRole('heading', { name: 'コンサータ' }).closest('article')!;
    expect(con.textContent).toMatch(/飲んだ日\s*1日/);
    expect(within(card).queryByRole('heading', { name: '使っていない薬' })).toBeNull();
    expect(within(card).getAllByRole('img').length).toBe(2); // グラフ（読み上げ用の説明つき）
    expect(within(card).getAllByRole('img')[0]).toHaveAttribute('aria-label', expect.stringContaining('服薬の記録'));
  });

  it('ふだんは閉じている（アコーディオン）。タップで開く', async () => {
    const d = new BuhiLogDB('med-review-fold');
    const repo = createRepo(d);
    await repo.addProblem('頭痛', undefined, '困りごと');
    await d.medications.bulkAdd([med('t', 'トラゾドン', 0, { baseDose: 25 })]);
    await repo.saveEntry({ localDate: toLocalDate(), problemRatings: {}, problemNotes: {}, approachStatuses: {}, medIntake: { t: 25 } });
    render(<Review repo={repo} />);
    const h = await screen.findByRole('heading', { name: '服薬の記録' });
    const details = h.closest('details')!;
    expect(details.open).toBe(false);
    details.querySelector('summary')!.click();
    expect(details.open).toBe(true);
  });
});
