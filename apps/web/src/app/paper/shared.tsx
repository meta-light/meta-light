import type { PaperStrategy } from './format';

export function Spark({ points, width = 120, height = 30 }: { points: number[]; width?: number; height?: number }) {
  if (points.length < 2) return null;
  const lo = Math.min(0, ...points);
  const hi = Math.max(0, ...points);
  const span = hi - lo || 1;
  const y = (p: number) => height - ((p - lo) / span) * height;
  const xy = points.map((p, i) => `${(i / (points.length - 1)) * width},${y(p)}`).join(' ');
  return (
    <svg width={width} height={height} className="overflow-visible">
      <line x1={0} x2={width} y1={y(0)} y2={y(0)} className="stroke-gray-700" />
      <polyline points={xy} fill="none" className={points.at(-1)! >= 0 ? 'stroke-green-400' : 'stroke-red-400'} strokeWidth={1.5} />
    </svg>
  );
}

export function Status({ info }: { info: PaperStrategy | undefined | null }) {
  if (!info) return <span className="text-gray-600">unknown</span>;
  return (
    <span className={info.enabled ? 'text-green-400' : 'text-yellow-500'} title={info.note ?? undefined}>
      {info.enabled ? 'on' : 'off'}
      {info.note && <span className="ml-2 text-gray-500">{info.note}</span>}
    </span>
  );
}
