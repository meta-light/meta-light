import type { ReactNode } from "react";
import { fmt, type Totals } from "./model";
import { Delta } from "./ui";

export const left = (label: string) => ({ label, left: true });

export const volumeCells = (w: Totals): ReactNode[] => [
  w.y == null ? "—" : fmt(w.y),
  fmt(w.w),
  <Delta key="w" now={w.w} prev={w.wp} />,
  fmt(w.m),
  <Delta key="m" now={w.m} prev={w.mp} />,
];
