"use client";

import Chart from "chart.js/auto";
import type { ChartConfiguration } from "chart.js";
import { useEffect, useRef } from "react";
import { fmt, pct1, usd, type ChartSeries, type Series } from "./model";

const C = { surface: "#0a0a0a", text: "#e5e7eb", text2: "#9ca3af", muted: "#6b7280", grid: "#1c1c1c", axis: "#374151" };
const MONO = { family: "ui-monospace, SFMono-Regular, Menlo, monospace", size: 11 };

function Canvas({ config, label, className }: { config: () => ChartConfiguration<any, any, any>; label: string; className: string }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const chart = new Chart(ref.current!, config());
    return () => chart.destroy();
  }, [config]);
  return <div className={`relative ${className}`}><canvas ref={ref} role="img" aria-label={label} /></div>;
}

const ticks = { color: C.muted, font: MONO };
const axes = (stacked: boolean, o: { small?: boolean; x?: (v: string) => string; y?: (v: number) => string; zero?: boolean } = {}) => ({
  x: {
    stacked, grid: { display: false }, border: { color: C.axis },
    ticks: { ...ticks, maxRotation: 0, autoSkipPadding: 16, callback(this: any, v: any) { return (o.x ?? ((s: string) => s.slice(5)))(this.getLabelForValue(v)); } },
  },
  y: {
    stacked, beginAtZero: o.zero ?? true, grid: { color: C.grid }, border: { display: false },
    ticks: { ...ticks, maxTicksLimit: o.small ? 3 : 6, callback: (v: any) => (o.y ?? fmt)(v) },
  },
});
const tooltip = {
  backgroundColor: C.surface, borderColor: C.axis, borderWidth: 1, padding: 10, cornerRadius: 4, boxPadding: 4, usePointStyle: true,
  titleColor: C.text, bodyColor: C.text2, footerColor: C.text, titleFont: MONO, bodyFont: MONO, footerFont: MONO,
};
const legend = { position: "top", align: "start", labels: { color: C.text2, font: MONO, usePointStyle: true, pointStyle: "rectRounded", boxWidth: 10, boxHeight: 10, padding: 14 } };
const base = { maintainAspectRatio: false, animation: false, interaction: { mode: "index", intersect: false } };
const bar = { borderRadius: { topLeft: 3, topRight: 3 }, borderSkipped: "start", maxBarThickness: 24, categoryPercentage: 0.9, barPercentage: 0.9 };

export function StackedBars({ dates, series, label }: { dates: string[]; series: ChartSeries[]; label: string }) {
  const config = () => ({
    type: "bar" as const,
    data: {
      labels: dates,
      datasets: series.map((s) => ({
        label: s.label, data: dates.map((d) => s.data.get(d) ?? 0), backgroundColor: s.color,
        borderColor: "#000", borderWidth: { top: 1, left: 0, right: 0, bottom: 0 }, borderSkipped: "start",
        maxBarThickness: 24, categoryPercentage: 0.9, barPercentage: 0.9,
      })),
    },
    options: {
      ...base, scales: axes(true),
      plugins: {
        legend,
        tooltip: {
          ...tooltip,
          itemSort: (a: any, b: any) => b.datasetIndex - a.datasetIndex,
          filter: (item: any) => item.raw > 0,
          callbacks: {
            label: (item: any) => ` ${item.dataset.label}: ${fmt(item.raw)}`,
            footer: (items: any[]) => (items.length > 1 ? `Total: ${fmt(items.reduce((a, i) => a + i.raw, 0))}` : ""),
          },
        },
      },
    },
  });
  return <Canvas config={config} label={label} className="h-80" />;
}

export function MiniBars({ dates, data, color, label }: { dates: string[]; data?: Series; color: string; label: string }) {
  const config = () => ({
    type: "bar" as const,
    data: { labels: dates, datasets: [{ ...bar, label, data: dates.map((d) => data?.get(d) ?? 0), backgroundColor: color }] },
    options: { ...base, scales: axes(false, { small: true }), plugins: { legend: { display: false }, tooltip: { ...tooltip, callbacks: { label: (i: any) => ` ${fmt(i.raw)} tokens` } } } },
  });
  return <Canvas config={config} label={`${label} tokens per day`} className="h-32" />;
}

type Level = { discount: number; usd: number };
export function CreditBook({ asks, bids }: { asks: Level[]; bids: Level[] }) {
  const config = () => {
    const levels = [...new Set([...asks, ...bids].map((x) => x.discount))].sort((a, b) => a - b);
    const set = (label: string, backgroundColor: string, side: Level[]) => ({ ...bar, label, backgroundColor, data: levels.map((d) => side.find((x) => x.discount === d)?.usd ?? 0) });
    return {
      type: "bar" as const,
      data: { labels: levels, datasets: [set("Asks", "#d95926", asks), ...(bids.length ? [set("Bids", "#3987e5", bids)] : [])] },
      options: {
        ...base, scales: axes(false, { x: (v) => pct1(Number(v)), y: usd }),
        plugins: {
          legend: { ...legend, display: bids.length > 0 },
          tooltip: { ...tooltip, filter: (i: any) => i.raw > 0, callbacks: { title: (i: any[]) => (i.length ? `${pct1(Number(i[0].label))} discount` : ""), label: (i: any) => ` ${i.dataset.label}: ${usd(i.raw)}` } },
        },
      },
    };
  };
  return <Canvas config={config} label="Orbio CREDIT asks and bids in dollars by discount" className="h-64" />;
}

export function PriceLine({ points, label }: { points: Array<{ date: string; value: number }>; label: string }) {
  const config = () => ({
    type: "line" as const,
    data: { labels: points.map((p) => p.date), datasets: [{ label, data: points.map((p) => p.value), borderColor: "#3987e5", borderWidth: 2, pointRadius: 0, pointHoverRadius: 4, tension: 0 }] },
    options: { ...base, scales: axes(false, { y: usd, zero: false }), plugins: { legend: { display: false }, tooltip: { ...tooltip, callbacks: { label: (i: any) => ` ${usd(i.raw)}` } } } },
  });
  return <Canvas config={config} label={label} className="h-64" />;
}
