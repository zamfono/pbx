import {
  inputRequired,
  type CallToolResult,
  type InputRequiredResult,
  type ServerContext
} from '@modelcontextprotocol/server';
import { z } from 'zod';

import { HTTP_CONFLICT, HTTP_NOT_FOUND, isRecord } from '@zamfono/shared';

import { OpError } from '../ops/types.js';
import {
  closeSecretEntries,
  openSecretEntry,
  secretEntry,
  secretRef,
  type SecretOwner
} from '../secretEntry.js';
import { secretLink } from './links.js';
import { toolErrorResult, toolResult } from './results.js';
import type { McpCall } from './server.js';
import type { ToolDefinition } from './tools.js';

// §10.5 "Secrets": the tool that asks the person for a password or API key on the stack's own
// page, so it never passes through the chat. Where the client takes URL-mode elicitation, the
// link is shown to the person as one; otherwise the result carries it for the assistant to pass on.
export const SECRET_TOOL_NAME = 'zamfono.secret';
const SECRET_KEY = 'secret';

export const SECRET_TOOL: ToolDefinition = {
  name: SECRET_TOOL_NAME,
  description:
    'Asks the person for a password or API key on a Zamfono page, outside the chat; returns a reference to pass in its place in a secret field.',
  inputSchema: z.object({
    label: z
      .string()
      .min(1)
      .describe(
        'What the person is asked to enter, as the page shows it, such as Ringotel Admin API token.'
      )
  }),
  outputSchema: z
    .object({
      ref: z
        .string()
        .describe(
          'The reference, zsr_…, to pass in place of the value in a secret field, usable once the person saved the value and until expiresAt, by one successful call.'
        ),
      entered: z
        .boolean()
        .describe(
          'Whether the person has saved the value; a call carrying ref before then is refused with 409.'
        ),
      url: z
        .string()
        .optional()
        .describe(
          'The page the person enters the value on, to hand them; left out once they saved it.'
        ),
      expiresAt: z
        .string()
        .describe('When the page and the reference stop working.')
    })
    .strict(),
  // It changes nothing the stack is configured with: the entry is the person's own to fill.
  annotations: { readOnlyHint: true, destructiveHint: false }
};

/** Whether the request's client takes URL-mode elicitation (§10.5). */
function takesUrlElicitation(
  capabilities: Record<string, unknown> | undefined
): boolean {
  const value = capabilities?.elicitation;
  return isRecord(value) && 'url' in value;
}

/** What the model is told when the client showed the person the page itself (§10.5 "Secrets"),
 *  since it sees neither the dialog nor the person's answer to it. */
export const SHOWN_SAVED_NOTE =
  "The person was shown the page in the client's dialog and saved the value there: pass ref in its place.";
export const SHOWN_UNSAVED_NOTE =
  "The person was shown the page in the client's dialog but has not saved a value yet: ask them to save it at url, then pass ref.";

/**
 * The tool's result for entry `id`: its reference, whether the value is saved, and, until it is,
 * the page's link. `shown` is a result after the client showed the person the page, which says so
 * in a text block of its own.
 */
async function entryResult(
  call: McpCall,
  id: string,
  entry: { entered: boolean; expiresAtMs: number },
  shown: boolean
): Promise<CallToolResult> {
  const link = await secretLink(call.deps, call.auth, id, entry.expiresAtMs);
  const result = toolResult({
    ref: secretRef(id),
    entered: entry.entered,
    ...(entry.entered ? {} : { url: link.url }),
    expiresAt: link.expiresAt
  });
  if (shown) {
    result.content.push({
      type: 'text',
      text: entry.entered ? SHOWN_SAVED_NOTE : SHOWN_UNSAVED_NOTE
    });
  }
  return result;
}

/**
 * `zamfono.secret` (§10.5 "Secrets"): opens an entry and answers with its reference and page link,
 * first shown to the person as a URL-mode elicitation where the client takes one. The client's
 * second call carries the entry's id as `requestState`, which acts only for the entry's own user
 * and client, and answers whether the person saved the value, the link left out once they did; a
 * person who declined has the entry closed.
 */
export async function secretCall(
  call: McpCall,
  args: { label: string },
  ctx: ServerContext,
  capabilities: Record<string, unknown> | undefined
): Promise<CallToolResult | InputRequiredResult> {
  const owner: SecretOwner = {
    userId: call.auth.actor.id,
    clientId: call.auth.clientId ?? null
  };
  const state = ctx.mcpReq.requestState();
  if (typeof state === 'string') {
    const entry = secretEntry(state, owner);
    if (!entry) {
      return toolErrorResult(
        new OpError(
          HTTP_NOT_FOUND,
          'the secret request has expired; call zamfono.secret again'
        )
      );
    }
    const answer = ctx.mcpReq.inputResponses?.[SECRET_KEY];
    if (!isRecord(answer) || answer.action !== 'accept') {
      closeSecretEntries([state]);
      return toolErrorResult(
        new OpError(HTTP_CONFLICT, 'the person did not open the page')
      );
    }
    return entryResult(call, state, entry, true);
  }
  const { id, expiresAtMs } = openSecretEntry(owner, args.label);
  if (!takesUrlElicitation(capabilities)) {
    return entryResult(call, id, { entered: false, expiresAtMs }, false);
  }
  const { url } = await secretLink(call.deps, call.auth, id, expiresAtMs);
  return inputRequired({
    inputRequests: {
      [SECRET_KEY]: inputRequired.elicitUrl({
        message: `Enter ${args.label} on this Zamfono page, so it stays out of the chat.`,
        url
      })
    },
    requestState: id
  });
}
