// Test-only: the snoop recordings a recorded participation starts (calls/recording.ts), as the
// fake Asterisk saw them requested, and their end as Asterisk reports it.
import { expect } from 'vitest';

import { nowIso } from '@zamfono/shared';

import type { FakeAri } from './ari/fake.js';
import { eventually } from './eventually.js';
import type { Rig } from './pipelineRig.js';

type AriCall = FakeAri['calls'][number];

/** Every `POST channels/{snoop}/record` the core sent, oldest first: two per participation. */
export function recordRequests(rig: Rig): AriCall[] {
  return rig.fakeAri.calls.filter(
    entry => entry.method === 'POST' && entry.path.endsWith('/record')
  );
}

/** Whether the core hung up the snoop channel `entry` records. */
export function snoopHungUp(rig: Rig, entry: AriCall): boolean {
  return rig.hungUp(entry.path.slice('channels/'.length, -'/record'.length));
}

/** Waits until the core has hung up every snoop channel it recorded, then ends each recording as
 * Asterisk does once its snoop is gone, with a `RecordingFinished`. */
export async function finishSnoopRecordings(rig: Rig): Promise<void> {
  const records = await eventually(() => {
    const all = recordRequests(rig);
    expect(all.every(entry => snoopHungUp(rig, entry))).toBe(true);
    return all;
  });
  for (const entry of records) {
    rig.fakeAri.emit({
      type: 'RecordingFinished',
      timestamp: nowIso(),
      application: 'zamfono',
      recording: { name: (entry.body as { name?: string }).name }
    });
  }
}
