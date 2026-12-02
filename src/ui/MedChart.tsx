import { formatJa } from '../domain/date';
import type { MedSeries } from '../domain/medSummary';

const W = 320, H = 120, L = 30, R = 8, T = 10, B = 30;

/** 服薬の棒グラフ。棒＝飲んだ量（飲んだ薬は高さ一定）、×＝飲まなかった、薄い点＝未記録 */
export function MedChart({ s }: { s: MedSeries }) {
  const n = s.days.length;
  const slot = (W - L - R) / n;
  const barW = Math.max(1.5, Math.min(14, slot * 0.7));
  const x = (i: number) => L + slot * i + slot / 2;
  const isDose = s.med.kind === 'dose';
  const top = H - B;
  const h = (v: number) => (isDose ? Math.max(3, ((H - T - B) * v) / s.scaleMax) : H - T - B);
  const label = (v: number | null) => (v === null ? '未記録' : isDose ? (v === 0 ? '飲まなかった' : `${v}mg`) : v ? '飲んだ' : '飲まなかった');
  const ticks = isDose ? [s.scaleMax] : [];
  return (
    <figure className="chart medchart">
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`${s.med.name}の服薬の記録。${n}日間のうち${s.recorded}日分の記録、飲んだ日は${s.taken}日。`}>
        <line x1={L} x2={W - R} y1={top} y2={top} stroke="var(--line)" />
        {ticks.map((t) => (
          <g key={t}>
            <line x1={L} x2={W - R} y1={T} y2={T} stroke="var(--line)" strokeDasharray="3 3" />
            <text x={L - 4} y={T + 4} textAnchor="end" fontSize="10" fill="var(--muted)">{t}</text>
          </g>
        ))}
        {s.days.map((d, i) => {
          if (d.value === null) return <circle key={d.date} cx={x(i)} cy={top - 3} r={1.4} fill="var(--line)" />;
          if (d.value === 0) return <text key={d.date} x={x(i)} y={top - 3} textAnchor="middle" fontSize="9" fill="var(--muted)">×</text>;
          return <rect key={d.date} x={x(i) - barW / 2} y={top - h(d.value)} width={barW} height={h(d.value)} rx={1.5} fill="var(--accent)"><title>{`${formatJa(d.date)} ${label(d.value)}`}</title></rect>;
        })}
        <text x={L} y={H - 8} fontSize="10" fill="var(--muted)">{formatJa(s.days[0].date)}</text>
        <text x={W - R} y={H - 8} fontSize="10" textAnchor="end" fill="var(--muted)">{formatJa(s.days[n - 1].date)}</text>
      </svg>
      <details>
        <summary>数値の一覧</summary>
        <table>
          <tbody>{s.days.map((d) => <tr key={d.date}><th scope="row">{formatJa(d.date)}</th><td>{label(d.value)}</td></tr>)}</tbody>
        </table>
      </details>
    </figure>
  );
}
