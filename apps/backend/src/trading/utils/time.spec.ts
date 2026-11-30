import { describe, expect, it } from 'vitest';
import { stdDayWindow, zonedMs } from './time';

const utc = (s: string) => Date.parse(s);

describe('time', () => {
  it('converts local wall-clock to UTC across DST', () => {
    expect(zonedMs('2026-01-15', 12, 'America/New_York')).toBe(utc('2026-01-15T17:00:00Z'));
    expect(zonedMs('2026-07-01', 12, 'America/New_York')).toBe(utc('2026-07-01T16:00:00Z'));
    expect(zonedMs('2026-03-08', 12, 'America/New_York')).toBe(utc('2026-03-08T16:00:00Z'));
  });
  it('uses local standard time for the NWS climate day, even in summer', () => {
    expect(stdDayWindow('2026-07-01', -5)).toEqual([utc('2026-07-01T05:00:00Z'), utc('2026-07-02T05:00:00Z')]);
  });
});
