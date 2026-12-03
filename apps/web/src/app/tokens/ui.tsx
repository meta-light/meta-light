import { Fragment, type ReactNode } from "react";
import { changeOf, color, fmt, type Totals } from "./model";

export function Section({ title, note, children }: { title: string; note?: ReactNode; children: ReactNode }) {
  return (
    <section className="mt-10">
      <h2 className="mb-3 text-green-400">{title}</h2>
      {children}
      {note && <p className="mt-3 max-w-4xl text-xs leading-relaxed text-gray-500">{note}</p>}
    </section>
  );
}

export const left = (label: string) => ({ label, left: true });
type Head = string | { label: string; left: boolean };
export type Row = { key: string; cells: ReactNode[]; strong?: boolean; onToggle?: () => void; detail?: ReactNode };

export function Table({ head, rows }: { head: Head[]; rows: Row[] }) {
  const isLeft = (i: number) => i === 0 || typeof head[i] === "object";
  return (
    <div className="overflow-x-auto">
      <table className="w-full whitespace-nowrap text-xs">
        <thead>
          <tr className="text-gray-500">
            {head.map((h, i) => (
              <th key={i} className={`px-3 py-2 font-normal ${isLeft(i) ? "text-left" : "text-right"}`}>{typeof h === "string" ? h : h.label}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <Fragment key={r.key}>
              <tr
                className={`border-t border-gray-900 hover:bg-gray-950 ${r.strong ? "text-white" : ""} ${r.onToggle ? "cursor-pointer" : ""}`}
                {...(r.onToggle && {
                  tabIndex: 0,
                  "aria-expanded": !!r.detail,
                  onClick: r.onToggle,
                  onKeyDown: (e: React.KeyboardEvent) => {
                    if (e.key !== "Enter" && e.key !== " ") return;
                    e.preventDefault();
                    r.onToggle!();
                  },
                })}
              >
                {r.cells.map((c, i) => (
                  <td key={i} className={`px-3 py-2.5 align-top ${isLeft(i) ? "text-left" : "text-right tabular-nums"}`}>{c}</td>
                ))}
              </tr>
              {r.detail && <tr><td colSpan={head.length} className="border-l-2 border-green-400/40 bg-gray-950 p-3">{r.detail}</td></tr>}
            </Fragment>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export const Dim = ({ children }: { children: ReactNode }) => <span className="text-gray-500">{children}</span>;
export const Chip = ({ children }: { children: ReactNode }) => <span className="mr-1 inline-block border border-gray-800 px-1.5 text-gray-400">{children}</span>;

export function Name({ slot, fill, children }: { slot?: number; fill?: string; children: ReactNode }) {
  return (
    <span className="inline-flex items-center gap-2">
      <span className="h-2.5 w-2.5 shrink-0" style={{ background: fill ?? color(slot) }} />
      {children}
    </span>
  );
}

export function Delta({ now, prev }: { now: number; prev: number }) {
  const { text, tone } = changeOf(now, prev);
  return <span className={{ up: "text-green-400", down: "text-red-400", dim: "text-gray-500" }[tone]}>{text}</span>;
}

export const volumeCells = (w: Totals): ReactNode[] => [
  w.y == null ? "—" : fmt(w.y),
  fmt(w.w),
  <Delta key="w" now={w.w} prev={w.wp} />,
  fmt(w.m),
  <Delta key="m" now={w.m} prev={w.mp} />,
];

export function Stats({ items }: { items: Array<[ReactNode, string]> }) {
  return (
    <div className="mb-4 grid grid-cols-2 gap-px border border-gray-900 bg-gray-900 sm:grid-cols-3 lg:grid-cols-5">
      {items.map(([value, label]) => (
        <div key={label} className="bg-black px-3 py-3">
          <div className="text-lg tabular-nums text-white">{value}</div>
          <div className="text-xs text-gray-500">{label}</div>
        </div>
      ))}
    </div>
  );
}

export function Multiple({ name, value, children, foot }: { name: ReactNode; value: string; children: ReactNode; foot: ReactNode }) {
  return (
    <div className="border border-gray-900 p-4">
      <div className="mb-3 flex items-center justify-between gap-2">{name}<span className="tabular-nums text-white">{value}</span></div>
      {children}
      <div className="mt-2 text-xs text-gray-500">{foot}</div>
    </div>
  );
}
export const Grid = ({ children }: { children: ReactNode }) => <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">{children}</div>;

export function Segmented<T extends string | number>({ label, options, value, onChange }: { label: string; options: Array<[T, string]>; value: T; onChange: (v: T) => void }) {
  return (
    <div role="group" aria-label={label} className="flex flex-wrap items-center gap-1 text-xs">
      <span className="mr-1 text-gray-600">{label}</span>
      {options.map(([v, text]) => (
        <button key={v} type="button" aria-pressed={v === value} onClick={() => onChange(v)}
          className={`border px-2 py-1 ${v === value ? "border-green-400/60 text-green-400" : "border-gray-900 text-gray-500 hover:text-gray-200"}`}>
          {text}
        </button>
      ))}
    </div>
  );
}
