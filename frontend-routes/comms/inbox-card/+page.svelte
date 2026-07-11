<script>
  // A compact notification summary contributed into the core home page's `homeCards`
  // slot (spec §6 / D9). Dependency-free — compiles through ExtensionBundler with no
  // external imports. Surfaces the app-wide unread count + the latest few messages,
  // links to the full inbox. Polls so the count stays live without a core WS subscriber.
  import { onMount, onDestroy } from 'svelte';

  let unread = 0;
  let recent = [];
  let loading = true;
  let error = null;
  let poll;

  async function load() {
    try {
      const [c, list] = await Promise.all([
        fetch('/api/extensions/comms/inbox/unread-count').then((r) => r.json()),
        fetch('/api/extensions/comms/inbox?limit=3').then((r) => r.json()),
      ]);
      if (c.success === false) throw new Error(c.error || 'failed');
      unread = c.count || 0;
      recent = (list.messages || []).slice(0, 3);
      error = null;
    } catch (e) {
      error = e.message || 'Failed to load';
    } finally {
      loading = false;
    }
  }

  onMount(() => { load(); poll = setInterval(load, 15000); });
  onDestroy(() => { if (poll) clearInterval(poll); });
</script>

<div class="cc-card">
  {#if loading}
    <div class="cc-placeholder">Loading…</div>
  {:else if error}
    <div class="cc-placeholder">{error}</div>
  {:else}
    <div class="cc-headline">
      <span class="cc-value">{unread}</span>
      <span class="cc-unit">unread</span>
    </div>
    {#if recent.length > 0}
      <ul class="cc-recent">
        {#each recent as m (m.id)}
          <li class="cc-{m.level}">{m.title}{#if m.count > 1} ×{m.count}{/if}</li>
        {/each}
      </ul>
    {:else}
      <p class="cc-sub">No notifications yet.</p>
    {/if}
    <a class="cc-link" href="/ext/comms">Open notifications &rarr;</a>
  {/if}
</div>

<style>
  .cc-card { display: flex; flex-direction: column; gap: 0.5rem; }
  .cc-placeholder, .cc-sub { color: rgb(var(--color-text-secondary)); font-size: 0.9rem; margin: 0; }
  .cc-headline { display: flex; align-items: baseline; gap: 0.4rem; }
  .cc-value { font-size: 2rem; font-weight: 700; line-height: 1; color: rgb(var(--color-text)); }
  .cc-unit { font-size: 0.9rem; color: rgb(var(--color-text-secondary)); }
  .cc-recent { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 0.15rem; }
  .cc-recent li { font-size: 0.82rem; color: rgb(var(--color-text-secondary)); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .cc-recent li.cc-error { color: rgb(var(--color-danger, 224, 30, 90)); }
  .cc-recent li.cc-warning { color: rgb(var(--color-warning, 245, 158, 11)); }
  .cc-link { margin-top: 0.25rem; font-size: 0.85rem; font-weight: 600; color: rgb(var(--color-primary)); }
</style>
