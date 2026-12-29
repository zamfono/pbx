import { describe, expect, it } from 'vitest';

import { cutoffIso, epochSeconds } from './time.js';

describe('time', () => {
  it('rounds an instant down to whole epoch seconds', () => {
    expect(epochSeconds(1_999)).toBe(1);
  });

  it('puts the cutoff whole days before now', () => {
    expect(cutoffIso('2026-09-30T12:00:00.000Z', 2)).toBe(
      '2026-09-28T12:00:00.000Z'
    );
  });
});
