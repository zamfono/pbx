<script lang="ts">
  import { page } from '$app/state';

  import { format } from '#lib/i18n/index.js';

  import type { PageData } from './$types.js';
  import { save } from './secret.remote.js';

  const { data }: { data: PageData } = $props();

  const dict = $derived(data.dictionary.secret);
  const outcome = $derived(save.result ?? null);
  const refusal = $derived(
    outcome !== null && 'refusal' in outcome ? outcome.refusal : null
  );
  const busy = $derived(save.pending > 0);
  // The underscored field name keeps the secret out of the re-rendered page: SvelteKit
  // repopulates a non-enhanced submission's fields from the submitted values, and skips the
  // underscored ones.
  // eslint-disable-next-line no-underscore-dangle -- that prefix is what carries the rule above
  const valueField = $derived(save.fields._value);
  const intro = $derived(
    data.clientName === null
      ? dict.introNoClient
      : format(dict.intro, { client: data.clientName })
  );
  // The link the page was opened at, without the `/remote` action parameter of the form
  // submission a page re-rendered without JavaScript answers.
  const link = $derived.by(() => {
    const search = new URLSearchParams(
      [...page.url.searchParams].filter(([name]) => name !== '/remote')
    ).toString();
    return search === '' ? page.url.pathname : `${page.url.pathname}?${search}`;
  });
</script>

<svelte:head>
  <title>{data.companyName} · {dict.title}</title>
</svelte:head>

<div class="auth-card">
  <h1 class="auth-title">{dict.title}</h1>
  {#if outcome !== null && 'saved' in outcome}
    <p class="auth-note" role="status">{dict.saved}</p>
  {:else if !data.live || refusal !== null}
    <p class="auth-error" role="alert">{refusal ?? dict.expired}</p>
  {:else}
    <p>{intro}</p>
    <p><strong>{data.label}</strong></p>
    <p class="auth-note">{dict.note}</p>
    <form {...save}>
      <input {...save.fields.link.as('hidden', link)} />
      <div class="auth-field">
        <label for="secret-value">{dict.value}</label>
        <input
          id="secret-value"
          autocomplete="off"
          required
          {...valueField.as('password')}
        />
      </div>
      <button
        class="auth-button auth-button--primary"
        type="submit"
        disabled={busy}
      >
        {dict.submit}
      </button>
    </form>
  {/if}
</div>
