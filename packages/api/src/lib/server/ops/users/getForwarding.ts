import { z } from 'zod';

import { HTTP_NOT_FOUND } from '@zamfono/shared';

import { readableTarget } from '../forwardTargets.js';
import { ownUserId } from '../gates.js';
import { defineOperation } from '../types.js';
import { forwardingSchema, storedForwardRules } from './_forwarding.js';
import { liveUser } from './_shared.js';

/**
 * `GET /users/{id}/forwarding` (§10.3 "Users"): reads a user's forwarding rules as `{ id, rules }`,
 * the shape `users.setForwarding` takes and returns, `sip` targets with their `headers`, so a
 * read, an edit and a `PUT` round-trip unchanged. Self-service on a `user` actor's own id, who
 * reads an admin-set target as its marker (`readableTarget`).
 */
export const getForwarding = defineOperation({
  name: 'users.getForwarding',
  description:
    "Reads a user's call-forwarding rules (always, busy, no answer, DND, offline) in the shape users.setForwarding takes; a user reads their own, an admin anyone's.",
  input: z.object({ id: z.string() }).strict(),
  output: forwardingSchema,
  problems: [HTTP_NOT_FOUND],
  minRole: 'user',
  scope: ownUserId,
  readOnly: true,
  run: async (ctx, input) => {
    await liveUser(ctx.db, input.id);
    const rules = await storedForwardRules(ctx.db, input.id);
    return {
      id: input.id,
      rules: rules.map(({ condition, target }) => ({
        condition,
        target: readableTarget(ctx, target)
      }))
    };
  }
});
