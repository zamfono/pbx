import { z } from 'zod';

import {
  HTTP_BAD_GATEWAY,
  HTTP_CONFLICT,
  HTTP_NOT_FOUND,
  HTTP_UNPROCESSABLE_CONTENT,
  type Db
} from '@zamfono/shared';

import { activeRingotelProvider } from '#lib/server/provisioning/index.js';

import { setUndoable } from '../audit.js';
import { idOutput } from '../rows.js';
import { defineOperation, OpError } from '../types.js';
import { inTurn } from './_ringotelPush.js';
import { liveDevice } from './_shared.js';

/** The device's owner, as the mail and the question name them. */
async function owner(
  db: Db,
  userId: string
): Promise<{ name: string; email: string | null }> {
  return db
    .selectFrom('users')
    .select(['name', 'email'])
    .where('id', '=', userId)
    .executeTakeFirstOrThrow();
}

/**
 * `POST /devices/{id}/resendActivation` (§10.4 "Configuration and lifecycle"): Ringotel mails
 * the owner of a `ringotel` device a new welcome mail with a new app password, which signs the
 * app out wherever it is signed in, so it cannot be undone. It runs in the device pushes' turn,
 * after a push still queued, so a device created a moment ago has its Ringotel user by then.
 */
export const resendActivation = defineOperation({
  name: 'devices.resendActivation',
  description:
    'Has Ringotel mail the owner of a ringotel device a new welcome mail with a new app password; signs the app out until they sign in again.',
  input: z.object({ id: z.string() }).strict(),
  output: idOutput,
  problems: [
    HTTP_NOT_FOUND,
    HTTP_CONFLICT,
    HTTP_UNPROCESSABLE_CONTENT,
    HTTP_BAD_GATEWAY
  ],
  minRole: 'admin',
  writesDatabase: false,
  pureAction: true,
  confirm: async (ctx, input) => {
    const device = await liveDevice(ctx.db, input.id);
    const { name } = await owner(ctx.db, device.userId);
    return `Send ${name} a new Ringotel welcome mail for ${device.label}? It sets a new app password, so the app signs out on every phone until they sign in with it.`;
  },
  entity: input => ({ kind: 'device', id: input.id }),
  run: async (ctx, input) => {
    const device = await liveDevice(ctx.db, input.id);
    if (device.kind !== 'ringotel') {
      throw new OpError(
        HTTP_UNPROCESSABLE_CONTENT,
        'devices: only a ringotel device has a welcome mail to send again'
      );
    }
    const { email } = await owner(ctx.db, device.userId);
    if (email === null || email === '') {
      throw new OpError(
        HTTP_CONFLICT,
        'devices: the user has no e-mail address for the welcome mail; set one with users.update first'
      );
    }
    const resend = (await activeRingotelProvider(ctx.db))?.resendActivation;
    if (resend === undefined) {
      throw new OpError(
        HTTP_CONFLICT,
        'devices: Ringotel is not set up yet (provisioning.ringotelSetup)'
      );
    }
    await inTurn(() => resend(device));
    setUndoable(ctx, false);
    return { id: input.id };
  }
});
