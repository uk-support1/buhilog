import { addDays } from './date';
import type { DailyEntry, Medication } from './types';

/**
 * 服薬の記録の見返し（グラフ用）。記録を並べて見せるだけで、効果の判定や、飲み方の提案はしない。
 * value: 量(mg)、または 飲んだ=1／飲まなかった=0。未記録は null。
 */
export interface MedDay { date: string; value: number | null }
export interface MedSeries {
  med: Medication;
  days: MedDay[];
  /** 記録のある日数 */
  recorded: number;
  /** 飲んだ日数（量が0より大きい日） */
  taken: number;
  /** 飲んだ日の量の平均（量の薬だけ）。飲んだ日がなければ null */
  avgDose: number | null;
  /** グラフの縦軸の上限（量の薬は、期間内の最大の量と基本の量の大きいほう） */
  scaleMax: number;
}

export function medSeries(entries: DailyEntry[], meds: Medication[], end: string, period: number): MedSeries[] {
  const byDate = new Map(entries.map((e) => [e.localDate, e]));
  const dates = Array.from({ length: period }, (_, i) => addDays(end, i - (period - 1)));
  return meds
    .map((med) => {
      const days: MedDay[] = dates.map((date) => ({ date, value: byDate.get(date)?.medIntake?.[med.id] ?? null }));
      const rec = days.filter((d) => d.value !== null);
      const took = rec.filter((d) => (d.value ?? 0) > 0);
      const doses = took.map((d) => d.value as number);
      return {
        med, days, recorded: rec.length, taken: took.length,
        avgDose: med.kind === 'dose' && doses.length ? doses.reduce((s, x) => s + x, 0) / doses.length : null,
        scaleMax: med.kind === 'dose' ? Math.max(med.baseDose ?? 0, ...doses, 1) : 1,
      };
    })
    // 期間内に1度も記録がない薬は出さない（アーカイブ済みや、まだ使っていない薬）
    .filter((s) => s.recorded > 0)
    .sort((a, b) => a.med.order - b.med.order);
}
