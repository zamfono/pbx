import { z } from 'zod';

import { HTTP_NOT_FOUND, newId } from '@zamfono/shared';

import { recordChange } from '../audit.js';
import {
  readableTarget,
  resolveOwnTarget,
  writeTarget
} from '../forwardTargets.js';
import { ownTargetSchema } from '../forwardTargetSchema.js';
import { resolveTarget } from '../forwardTargetSpec.js';
import { propagate } from '../propagate.js';
import {
  assertScopeExists,
  ownScopeInput,
  scopeColumns,
  scopeInputSchema
} from '../scope.js';
import { defineOperation, type Context } from '../types.js';
import {
  intervalSchema,
  loadIntervals,
  loadSchedule,
  validateIntervals,
  type IntervalInput
} from './_shared.js';
import { hoursWire, type HoursWire } from './get.js';

const inputSchema = z
  .object({
    scope: scopeInputSchema,
    active: z
      .boolean()
      .optional()
      .describe(
        "Whether the schedule applies (on by default); off, it is kept and the scope follows the tenant's."
      ),
    closedTarget: ownTargetSchema.describe(
      "Where inbound and forwarded calls go outside every open interval; internal calls ignore opening hours. An admin-set target's { managed: true } marker, sent back unchanged, keeps it."
    ),
    intervals: z
      .array(intervalSchema)
      .describe(
        'The weekly open intervals; none may cross midnight, so split one that does in two.'
      )
  })
  .strict();

/** The `opening_hours_intervals` rows equivalent to `intervals`, so the diff is `JSON`-comparable. */
function intervalsDiff(
  rows: { weekday: number; opens: string; closes: string }[]
): {
  weekday: number;
  opens: string;
  closes: string;
}[] {
  return rows.map(row => ({
    weekday: row.weekday,
    opens: row.opens,
    closes: row.closes
  }));
}

/** Replaces `openingHoursId`'s intervals as a whole with `intervals` (already validated, sorted). */
async function replaceIntervals(
  ctx: Context,
  openingHoursId: string,
  intervals: IntervalInput[]
): Promise<void> {
  await ctx.db
    .deleteFrom('openingHoursIntervals')
    .where('openingHoursId', '=', openingHoursId)
    .execute();
  if (intervals.length > 0) {
    await ctx.db
      .insertInto('openingHoursIntervals')
      .values(
        intervals.map(interval => ({
          openingHoursId,
          weekday: interval.weekday,
          opens: interval.opens,
          closes: interval.closes
        }))
      )
      .execute();
  }
}

/**
 * `PUT /users/{id}/hours`, `/ringGroups/{id}/hours`, `/menus/{id}/hours`, `/tenant/hours` (§10.2
 * "Opening hours"): replaces the scope's schedule and its open intervals as a whole.
 */
export const set = defineOperation({
  name: 'hours.set',
  description:
    "Replaces a scope's weekly opening-hours (business hours) schedule and the target its calls go to while closed (night service)",
  input: inputSchema,
  output: hoursWire,
  problems: [HTTP_NOT_FOUND],
  minRole: 'user',
  scope: ownScopeInput,
  entity: (_input, output: HoursWire) => ({
    kind: 'openingHours',
    id: output.id
  }),
  run: async (ctx, input) => {
    await assertScopeExists(ctx.db, input.scope);
    const intervals = validateIntervals(input.intervals);
    const active = input.active ?? true;
    const before = await loadSchedule(ctx.db, input.scope);
    const held = before && {
      targetId: before.closedTargetId,
      target: await resolveTarget(ctx.db, before.closedTargetId)
    };
    const closed = resolveOwnTarget(ctx, input.closedTarget, held);
    const closedTargetId =
      closed.targetId ??
      (await writeTarget(ctx, closed.target, before?.closedTargetId ?? null));
    const beforeIntervals = before
      ? await loadIntervals(ctx.db, before.id)
      : [];
    const id = before?.id ?? newId();
    if (before) {
      if (active !== (before.active === 1)) {
        recordChange(ctx, {
          field: 'active',
          from: before.active === 1,
          to: active
        });
      }
      recordChange(ctx, {
        field: 'closedTarget',
        from: held?.target,
        to: closed.target
      });
      await ctx.db
        .updateTable('openingHours')
        .set({ active: active ? 1 : 0, closedTargetId })
        .where('id', '=', id)
        .execute();
    } else {
      recordChange(ctx, {
        field: 'closedTarget',
        from: null,
        to: closed.target
      });
      await ctx.db
        .insertInto('openingHours')
        .values({
          id,
          ...scopeColumns(input.scope),
          active: active ? 1 : 0,
          closedTargetId,
          createdAt: ctx.now
        })
        .execute();
    }
    recordChange(ctx, {
      field: 'intervals',
      from: intervalsDiff(beforeIntervals),
      to: intervalsDiff(intervals)
    });
    await replaceIntervals(ctx, id, intervals);
    // Read by the routing pipeline (§3.1), and nothing in it reaches Asterisk's own
    // configuration, so this drops `core`'s config cache without a reload.
    propagate(ctx, []);
    return {
      id,
      scope: input.scope,
      active,
      closedTarget: readableTarget(ctx, closed.target),
      intervals
    };
  }
});
