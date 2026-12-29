import { z } from 'zod';

import { HTTP_CONFLICT, HTTP_NOT_FOUND, newId } from '@zamfono/shared';

import { assertAudioOfKind } from '../audio/_shared.js';
import { recordChange } from '../audit.js';
import { writeForwardTarget } from '../forwardTargetWrite.js';
import { insertOwnedExtension } from '../ownedExtension.js';
import { propagate } from '../propagate.js';
import { defineOperation } from '../types.js';
import {
  assertNameAvailable,
  menuFields,
  menuOut,
  toMenuOut,
  type MenuOut
} from './_shared.js';

const DEFAULT_TIMEOUT_S = 5;
const DEFAULT_MAX_ATTEMPTS = 3;

export const menuInputSchema = z
  .object({ ...menuFields, extension: menuFields.extension.optional() })
  .strict();

export const createMenu = defineOperation({
  name: 'menus.create',
  description:
    'Creates an auto-attendant menu (IVR, "press 1 for …"): a greeting, a DTMF-to-target map (menus.setTargets) and a fallback.',
  input: menuInputSchema,
  output: menuOut,
  problems: [HTTP_NOT_FOUND, HTTP_CONFLICT],
  minRole: 'admin',
  entity: (_input, out: MenuOut) => ({ kind: 'menu', id: out.id }),
  run: async (ctx, input) => {
    await assertNameAvailable(ctx.db, input.name);
    await assertAudioOfKind(ctx.db, input.audioId, 'announcement');
    const id = newId();
    const fallbackTargetId = await writeForwardTarget(
      ctx,
      input.fallbackTarget,
      null
    );
    await ctx.db
      .insertInto('menus')
      .values({
        id,
        name: input.name,
        audioId: input.audioId,
        timeoutS: input.timeoutS ?? DEFAULT_TIMEOUT_S,
        maxAttempts: input.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
        allowExtensionDialing: input.allowExtensionDialing ? 1 : 0,
        fallbackTargetId,
        createdAt: ctx.now
      })
      .execute();
    recordChange(ctx, { field: 'name', from: null, to: input.name });
    // Omitted, none: a client that knows no menu extension never takes one.
    await insertOwnedExtension(ctx, { menuId: id }, input.extension ?? null);
    const row = await ctx.db
      .selectFrom('menus')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
    // Read by the routing pipeline (§3.1), and nothing in it reaches Asterisk's own
    // configuration, so this drops `core`'s config cache without a reload.
    propagate(ctx, []);
    return toMenuOut(ctx.db, row);
  }
});
