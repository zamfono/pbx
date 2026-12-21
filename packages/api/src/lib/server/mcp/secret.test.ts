import * as privateEnv from '$app/env/private';
import { describe, expect, it } from 'vitest';

import { seedSettings } from '@zamfono/shared/testDb.js';

import {
  currentRequest,
  ORIGIN,
  rpc,
  seededDeps
} from '#testing/mcp/testKit.js';

import { loadSettings } from '../ops/settings/_shared.js';
import { decrypt, keyringFromEnv } from '../secretbox.js';
import { enterSecret, secretPageEntry } from '../secretEntry.js';
import type { McpDeps } from './auth.js';
import { SHOWN_SAVED_NOTE, SHOWN_UNSAVED_NOTE } from './secret.js';

type ToolResult = {
  content?: { type: string; text: string }[];
  resultType?: string;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
  inputRequests?: { secret: { params: Record<string, unknown> } };
  requestState?: string;
};

async function call(
  deps: McpDeps,
  name: string,
  args: Record<string, unknown>,
  extra: Record<string, unknown> = {},
  capabilities: Record<string, unknown> = {}
): Promise<ToolResult> {
  const body = await rpc(
    deps,
    currentRequest(
      1,
      'tools/call',
      { name, arguments: args, ...extra },
      capabilities
    )
  );
  return body.result as ToolResult;
}

/** The person entering `value` on the page `url` opens, as its form does. */
async function enterOnPage(
  deps: McpDeps,
  url: string,
  value: string
): Promise<string> {
  const page = await secretPageEntry(deps, new URL(url));
  if (!page) {
    throw new Error('the secret page did not open');
  }
  expect(enterSecret(page.id, page.owner, value)).toBe(true);
  return page.label;
}

async function storedRingotelToken(deps: McpDeps): Promise<string> {
  const { ringotelApiTokenEnc } = await loadSettings(deps.db);
  if (ringotelApiTokenEnc === null) {
    throw new Error('expected ringotel_api_token_enc to be set');
  }
  return decrypt(
    keyringFromEnv(privateEnv),
    'settings.ringotelApiTokenEnc',
    ringotelApiTokenEnc
  ).toString();
}

describe('zamfono.secret (§10.5 "Secrets")', () => {
  it('hands a client without URL elicitation the reference and the page link', async () => {
    const deps = await seededDeps();
    await seedSettings(deps.db);
    const asked = await call(deps, 'zamfono.secret', {
      label: 'Ringotel Admin API token'
    });
    const { ref, url } = asked.structuredContent as {
      ref: string;
      url: string;
    };
    expect(ref).toMatch(/^zsr_/u);
    expect(asked.structuredContent).toMatchObject({ entered: false });
    expect(asked.content).toHaveLength(1);
    expect(url.startsWith(`${ORIGIN}/secret/`)).toBe(true);

    const early = await call(deps, 'settings.update', {
      ringotelApiToken: ref
    });
    expect(early.isError).toBe(true);
    expect(early.structuredContent).toMatchObject({ status: 409 });

    expect(await enterOnPage(deps, url, 'rt-123')).toBe(
      'Ringotel Admin API token'
    );
    const saved = await call(deps, 'settings.update', {
      ringotelApiToken: ref
    });
    expect(saved.isError).toBe(false);
    expect(JSON.stringify(saved)).not.toContain('rt-123');
    expect(await storedRingotelToken(deps)).toBe('rt-123');

    // Used once: the entry, its value and its page are gone.
    const again = await call(deps, 'settings.update', {
      ringotelApiToken: ref
    });
    expect(again.structuredContent).toMatchObject({ status: 422 });
    expect(await secretPageEntry(deps, new URL(url))).toBeNull();
  });

  it('shows the link through URL elicitation, answering with the reference on accept', async () => {
    const deps = await seededDeps();
    const capabilities = { elicitation: { url: {} } };
    const asked = await call(
      deps,
      'zamfono.secret',
      { label: 'SMTP password' },
      {},
      capabilities
    );
    expect(asked.resultType).toBe('input_required');
    const params = asked.inputRequests?.secret.params ?? {};
    expect(params).toMatchObject({ mode: 'url' });
    expect(String(params.message)).toContain('SMTP password');
    const url = String(params.url);
    expect(url.startsWith(`${ORIGIN}/secret/`)).toBe(true);

    const accepted = await call(
      deps,
      'zamfono.secret',
      { label: 'SMTP password' },
      {
        inputResponses: { secret: { action: 'accept' } },
        requestState: asked.requestState
      },
      capabilities
    );
    // "I'm done" before saving: the model is told the person saw the page, and gets the link back.
    expect(accepted.structuredContent).toMatchObject({ url, entered: false });
    expect(String(accepted.structuredContent?.ref)).toBe(
      `zsr_${new URL(url).pathname.split('/').at(-1)}`
    );
    expect(accepted.content?.[1]).toEqual({
      type: 'text',
      text: SHOWN_UNSAVED_NOTE
    });

    // Saved, then "I'm done": no link to hand on, and the model is told the value is there.
    const saved = await call(
      deps,
      'zamfono.secret',
      { label: 'SMTP password' },
      {},
      capabilities
    );
    const savedUrl = String(saved.inputRequests?.secret.params.url);
    await enterOnPage(deps, savedUrl, 'smtp-pw');
    const done = await call(
      deps,
      'zamfono.secret',
      { label: 'SMTP password' },
      {
        inputResponses: { secret: { action: 'accept' } },
        requestState: saved.requestState
      },
      capabilities
    );
    expect(done.structuredContent).toEqual({
      ref: `zsr_${new URL(savedUrl).pathname.split('/').at(-1)}`,
      entered: true,
      expiresAt: expect.any(String) as string
    });
    expect(done.content?.[1]).toEqual({ type: 'text', text: SHOWN_SAVED_NOTE });

    // A declined request closes its entry.
    const second = await call(
      deps,
      'zamfono.secret',
      { label: 'SMTP password' },
      {},
      capabilities
    );
    const declined = await call(
      deps,
      'zamfono.secret',
      { label: 'SMTP password' },
      {
        inputResponses: { secret: { action: 'decline' } },
        requestState: second.requestState
      },
      capabilities
    );
    expect(declined.isError).toBe(true);
    const secondUrl = String(second.inputRequests?.secret.params.url);
    expect(await secretPageEntry(deps, new URL(secondUrl))).toBeNull();
  });

  it("never acts on another user's request state", async () => {
    const deps = await seededDeps();
    const forged = await call(
      deps,
      'zamfono.secret',
      { label: 'x' },
      {
        inputResponses: { secret: { action: 'accept' } },
        requestState: 'not-an-entry'
      },
      { elicitation: { url: {} } }
    );
    expect(forged.isError).toBe(true);
    expect(forged.structuredContent).toMatchObject({ status: 404 });
  });
});
