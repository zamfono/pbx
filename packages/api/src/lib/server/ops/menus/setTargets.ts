import { HTTP_NOT_FOUND, HTTP_UNPROCESSABLE_CONTENT } from '@zamfono/shared';

import { recordChange } from '../audit.js';
import { resolveTarget } from '../forwardTargetSpec.js';
import {
  deleteForwardTargets,
  writeForwardTarget
} from '../forwardTargetWrite.js';
import { propagate } from '../propagate.js';
import { defineOperation, OpError } from '../types.js';
import { liveMenu, menuTargetsSchema } from './_shared.js';

/** `PUT /menus/{id}/targets` (§10.3): replaces a menu's DTMF map as a whole. A key the menu
 * keeps keeps its forward target row, written in place (§11.2); a key it loses loses its row. */
export const setMenuTargets = defineOperation({
  name: 'menus.setTargets',
  description:
    "Replaces a menu's DTMF-to-target map, which key goes where, as a whole.",
  input: menuTargetsSchema,
  output: menuTargetsSchema,
  problems: [HTTP_NOT_FOUND],
  minRole: 'admin',
  entity: input => ({ kind: 'menu', id: input.id }),
  run: async (ctx, input) => {
    await liveMenu(ctx.db, input.id);
    const seenDigits = new Set<string>();
    for (const target of input.targets) {
      if (seenDigits.has(target.digits)) {
        throw new OpError(
          HTTP_UNPROCESSABLE_CONTENT,
          `menus: duplicate target digits '${target.digits}'`
        );
      }
      seenDigits.add(target.digits);
    }
    const existing = await ctx.db
      .selectFrom('menuTargets')
      .select(['digits', 'targetId'])
      .where('menuId', '=', input.id)
      .execute();
    // Resolved before the writes below, which change the kept keys' rows in place.
    const existingTargets = await Promise.all(
      existing.map(async row => ({
        digits: row.digits,
        target: await resolveTarget(ctx.db, row.targetId)
      }))
    );
    await ctx.db
      .deleteFrom('menuTargets')
      .where('menuId', '=', input.id)
      .execute();
    await deleteForwardTargets(
      ctx,
      existing
        .filter(row => !seenDigits.has(row.digits))
        .map(row => row.targetId)
    );
    const rows: { menuId: string; digits: string; targetId: string }[] = [];
    for (const option of input.targets) {
      // eslint-disable-next-line no-await-in-loop -- in input order, so the first invalid target is the one refused and warnings follow the input
      const targetId = await writeForwardTarget(
        ctx,
        option.target,
        existing.find(row => row.digits === option.digits)?.targetId ?? null
      );
      rows.push({ menuId: input.id, digits: option.digits, targetId });
    }
    if (rows.length > 0) {
      await ctx.db.insertInto('menuTargets').values(rows).execute();
    }
    // Recorded in this operation's own input shape, so `audit.undo` replays `from` through it as
    // one replace (§5.8).
    recordChange(ctx, {
      field: 'targets',
      from: existingTargets,
      to: input.targets
    });
    // Read by the routing pipeline (§3.1), and nothing in it reaches Asterisk's own
    // configuration, so this drops `core`'s config cache without a reload.
    propagate(ctx, []);
    return { id: input.id, targets: input.targets };
  }
});
