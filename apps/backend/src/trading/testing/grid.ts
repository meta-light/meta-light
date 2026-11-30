export type Grid = Record<string, readonly unknown[]>;

export interface Point {
  flat: Record<string, unknown>;
  params: Record<string, unknown>;
}

function parseValue(raw: string): unknown {
  const v = raw.trim();
  if (v === 'null') return null;
  if (v === 'true' || v === 'false') return v === 'true';
  return v !== '' && Number.isFinite(Number(v)) ? Number(v) : v;
}

/** `"fast=20,50;slow=100,200;entry.kind=market"` → a Grid. */
export function parseGrid(spec: string): Grid {
  const grid: Record<string, unknown[]> = {};
  for (const part of spec.split(';')) {
    if (!part.trim()) continue;
    const eq = part.indexOf('=');
    if (eq <= 0) throw new Error(`grid term "${part}" needs the form path=v1,v2`);
    const key = part.slice(0, eq).trim();
    const values = part.slice(eq + 1).split(',').map(parseValue);
    if (key in grid) throw new Error(`grid key "${key}" given twice`);
    grid[key] = values;
  }
  return grid;
}

export function setPath(target: Record<string, unknown>, path: string, value: unknown): void {
  const keys = path.split('.');
  let node = target;
  for (const k of keys.slice(0, -1)) {
    const next = node[k];
    if (typeof next !== 'object' || next === null) node[k] = {};
    node = node[k] as Record<string, unknown>;
  }
  node[keys[keys.length - 1]!] = value;
}

export function expand(grid: Grid): Point[] {
  let flats: Record<string, unknown>[] = [{}];
  for (const [key, values] of Object.entries(grid))
    flats = flats.flatMap((f) => values.map((v) => ({ ...f, [key]: v })));
  return flats.map((flat) => {
    const params: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(flat)) setPath(params, k, v);
    return { flat, params };
  });
}

export const label = (flat: Record<string, unknown>): string =>
  Object.entries(flat)
    .map(([k, v]) => `${k}=${v}`)
    .join(' ') || 'prod';

/**
 * Whether the top of `path` is a knob in `defaults`, so a typo fails instead of doing nothing.
 * Only the top is checked: `entry.takeProfit` is valid when switching a market entry to a bracket.
 */
export function knownKnob(defaults: object, path: string): boolean {
  return path.split('.')[0]! in defaults;
}

function getPath(source: unknown, path: string): unknown {
  return path.split('.').reduce<unknown>((node, k) => (node as Record<string, unknown> | undefined)?.[k], source);
}

export const isProd = (flat: Record<string, unknown>, defaults: object): boolean =>
  Object.entries(flat).every(([k, v]) => JSON.stringify(getPath(defaults, k)) === JSON.stringify(v));

export function withProd(points: Point[], defaults: object | undefined): Point[] {
  const i = defaults ? points.findIndex((p) => isProd(p.flat, defaults)) : points.findIndex((p) => !Object.keys(p.flat).length);
  if (i < 0) return [{ flat: {}, params: {} }, ...points];
  return [points[i]!, ...points.slice(0, i), ...points.slice(i + 1)];
}
