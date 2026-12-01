import { equalWeightSigned, Frame } from '../core/frame';
import { type StrategyConfig } from '../core/types';
import { WeightsStrategy } from '../core/strategy';
import { deepMerge, type Mode, PARAMS } from '../core/config';
import type { StrategyEntry } from '../engine/registry';

/**
 * How many members must agree: all of them, any one, more than half, or at least k. `mean` sizes the
 * position by the net share of members that agree instead, so 2 of 3 long holds 2/3 of the cap.
 */
export type Rule = 'all' | 'any' | 'majority' | 'mean' | number;

export function parseRule(raw: string): Rule {
  if (raw === 'all' || raw === 'any' || raw === 'majority' || raw === 'mean') return raw;
  const k = Number(raw);
  if (!Number.isInteger(k) || k < 1) throw new Error(`--rule must be all, any, majority, mean or a count, got ${raw}`);
  return k;
}

export function votesNeeded(rule: Exclude<Rule, 'mean'>, members: number): number {
  if (rule === 'all') return members;
  if (rule === 'any') return 1;
  if (rule === 'majority') return Math.floor(members / 2) + 1;
  if (rule > members) throw new Error(`rule needs ${rule} votes but the combo has ${members} members`);
  return rule;
}

export function vote(memberWeights: readonly Frame[], need: number, mode: Mode): Frame {
  const [first] = memberWeights;
  if (!first) throw new Error('a combo needs at least one member');
  return first.map((_, i, j) => {
    let longs = 0;
    let shorts = 0;
    for (const w of memberWeights) {
      const v = w.values[i]![j]!;
      if (v > 1e-9) longs++;
      else if (v < -1e-9) shorts++;
    }
    if (longs >= need && longs > shorts) return 1;
    if (mode === 'long-short' && shorts >= need && shorts > longs) return -1;
    return 0;
  });
}

export function meanVote(memberWeights: readonly Frame[], mode: Mode): Frame {
  const [first] = memberWeights;
  if (!first) throw new Error('a combo needs at least one member');
  return first.map((_, i, j) => {
    let net = 0;
    for (const w of memberWeights) {
      const v = w.values[i]![j]!;
      if (v > 1e-9) net++;
      else if (v < -1e-9) net--;
    }
    const s = net / memberWeights.length;
    return mode === 'long-short' ? s : Math.max(0, s);
  });
}

export function hasModeKnob(id: string): boolean {
  const p = (PARAMS as Record<string, object>)[id];
  return p !== undefined && 'mode' in p;
}

export type ComboEntry = StrategyEntry & { memberParams: Record<string, object> };

export const isCombo = (e: StrategyEntry): e is ComboEntry => 'memberParams' in e;

export interface ComboSpec {
  members: StrategyEntry[];
  rule: Rule;
  mode: Mode;
  cap: number;
}

export function comboEntry({ members, rule, mode, cap }: ComboSpec): ComboEntry {
  const off = members.filter((m) => m.mode !== 'weights').map((m) => m.id);
  if (off.length) throw new Error(`combos take weights strategies only; ${off.join(', ')} place orders`);
  const need = rule === 'mean' ? null : votesNeeded(rule, members.length);
  const id = `combo(${members.map((m) => m.id).join('+')}|${rule}|${mode})`;
  // A fixed-universe member (the BTC-only cycle strategies) pins the whole combo to its universe.
  const fixed = members.find((m) => m.fixedUniverse);
  const base = members[0]!.config;
  const config: StrategyConfig = {
    ...base,
    instruments: fixed?.config.instruments ?? base.instruments,
    strategyName: id,
    strategyType: mode === 'long-short' ? 'Long / Short' : 'Long / Cash',
    maxPositionSize: cap,
    rebalancePolicy: { frequency: null, rebalanceOnSignalChange: true },
    indicators: members.flatMap((m) => m.config.indicators ?? []),
    series: [...new Set(members.flatMap((m) => m.config.series ?? []))],
  };
  delete config.params;
  delete config.riskModel;

  class Combo extends WeightsStrategy {
    computeSignals(): Frame {
      const weights = members.map((m) => {
        const own = (this.config.params as Record<string, object> | undefined)?.[m.id];
        const over = { ...(hasModeKnob(m.id) && { mode }), ...own };
        const child = m.create({
          ...m.config,
          instruments: this.config.instruments,
          backtestPeriod: this.config.backtestPeriod,
          ...(this.config.granularity && { granularity: this.config.granularity }),
          ...(Object.keys(over).length && { params: deepMerge(m.config.params ?? {}, over) }),
        });
        if (!(child instanceof WeightsStrategy)) throw new Error(`${m.id} is not a weights strategy`);
        child.data = this.data;
        child.signals = child.computeSignals();
        return child.computeWeights();
      });
      return need === null ? meanVote(weights, mode) : vote(weights, need, mode);
    }

    computeWeights(): Frame {
      const c = this.config.maxPositionSize ?? cap;
      // equalWeightSigned zeroes anything but ±1, so fractional mean votes are scaled directly.
      return need === null ? this.signals.map((s) => s * c) : equalWeightSigned(this.signals, c);
    }
  }

  return {
    id,
    mode: 'weights',
    config,
    minAssets: Math.max(...members.map((m) => m.minAssets)),
    ...(fixed && { fixedUniverse: true, maxAssets: fixed.maxAssets }),
    create: (c) => new Combo(c),
    memberParams: Object.fromEntries(
      members.flatMap((m) => {
        const p = (PARAMS as Record<string, object>)[m.id];
        return p ? [[m.id, p]] : [];
      }),
    ),
  };
}
