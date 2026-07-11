<script>
  // comms Notifications inbox (Wave 6.3, spec §7.2). Lists inbox messages, filters
  // unread/level, marks read (single + all), and deletes. Polls the unread count so
  // the view stays live without a core WS subscriber. Uses the shared Jewel
  // components via the extension-components bridge — this import MUST stay a
  // single-line named import; ExtensionBundler rewrites it with a literal regex.
  import { onMount, onDestroy } from 'svelte';
  import { Card, Button, Badge, Spinner, toasts } from '$lib/extension-components.js';

  let messages = [];
  let unreadCount = 0;
  let loading = true;
  let error = '';
  let filterUnread = false;
  let filterLevel = '';
  let markingAllRead = false;
  let pendingIds = new Set();
  let poll;

  const base = '/api/extensions/comms';

  async function api(method, path) {
    const res = await fetch(`${base}${path}`, { method });
    let data = {};
    try { data = await res.json(); } catch (_e) { /* empty body */ }
    if (!res.ok || data.success === false) {
      throw new Error(data.error || `${method} ${path} failed (${res.status})`);
    }
    return data;
  }

  function query() {
    const parts = [];
    if (filterUnread) parts.push('unread=1');
    if (filterLevel) parts.push(`level=${filterLevel}`);
    return parts.length ? `?${parts.join('&')}` : '';
  }

  async function refresh() {
    loading = messages.length === 0;
    error = '';
    try {
      const [list, count] = await Promise.all([
        api('GET', `/inbox${query()}`),
        api('GET', '/inbox/unread-count'),
      ]);
      messages = list.messages || [];
      unreadCount = count.count || 0;
    } catch (e) {
      error = e.message;
    } finally {
      loading = false;
    }
  }

  async function markRead(id) {
    pendingIds.add(id);
    pendingIds = pendingIds;
    try {
      await api('POST', `/inbox/${id}/read`);
      await refresh();
    } catch (e) {
      error = e.message;
      toasts.error(`Failed to mark as read: ${e.message}`);
    } finally {
      pendingIds.delete(id);
      pendingIds = pendingIds;
    }
  }

  async function markAllRead() {
    markingAllRead = true;
    try {
      const { updated } = await api('POST', '/inbox/read-all');
      await refresh();
      if (updated) toasts.success(`Marked ${updated} notification${updated === 1 ? '' : 's'} as read`);
    } catch (e) {
      error = e.message;
      toasts.error(`Failed to mark all as read: ${e.message}`);
    } finally {
      markingAllRead = false;
    }
  }

  async function remove(id) {
    pendingIds.add(id);
    pendingIds = pendingIds;
    try {
      await api('DELETE', `/inbox/${id}`);
      await refresh();
    } catch (e) {
      error = e.message;
      toasts.error(`Failed to delete notification: ${e.message}`);
    } finally {
      pendingIds.delete(id);
      pendingIds = pendingIds;
    }
  }

  function levelBadgeVariant(level) {
    if (level === 'error') return 'error';
    if (level === 'warning') return 'warning';
    return 'success'; // info (and any unrecognized level) reads as the "clear" green
  }

  function timeAgo(raw) {
    if (!raw) return '';
    try {
      const iso = (raw.includes('T') || raw.endsWith('Z')) ? raw : `${raw.replace(' ', 'T')}Z`;
      const then = new Date(iso).getTime();
      if (Number.isNaN(then)) return '';
      const sec = Math.max(0, Math.floor((Date.now() - then) / 1000));
      if (sec < 60) return 'just now';
      const min = Math.floor(sec / 60);
      if (min < 60) return `${min}m ago`;
      const hr = Math.floor(min / 60);
      if (hr < 24) return `${hr}h ago`;
      const day = Math.floor(hr / 24);
      if (day < 7) return `${day}d ago`;
      return new Date(then).toLocaleDateString();
    } catch (_e) {
      return '';
    }
  }

  $: isFiltered = filterUnread || !!filterLevel;

  onMount(() => {
    refresh();
    poll = setInterval(refresh, 15000);
  });
  onDestroy(() => { if (poll) clearInterval(poll); });
</script>

<div class="comms-page">
  <header class="page-header">
    <div class="page-header-icon" aria-hidden="true">
      <svg fill="none" viewBox="0 0 24 24" stroke="currentColor">
        <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15 17h5l-1.405-1.405A2.032 2.032 0 0118 14.158V11a6.002 6.002 0 00-4-5.659V5a2 2 0 10-4 0v.341C7.67 6.165 6 8.388 6 11v3.159c0 .538-.214 1.055-.595 1.436L4 17h5m6 0v1a3 3 0 11-6 0v-1m6 0H9" />
      </svg>
    </div>
    <div class="page-header-text">
      <div class="page-title-row">
        <h1>Notifications</h1>
        {#if unreadCount > 0}
          <Badge variant="primary" size="md">{unreadCount} unread</Badge>
        {/if}
      </div>
      <p class="page-subtitle">Alerts and events from your extensions, channels, and automations.</p>
    </div>
  </header>

  <Card padding="md" hover={false} className="comms-toolbar-card">
    <div class="toolbar">
      <label class="toolbar-toggle">
        <input type="checkbox" bind:checked={filterUnread} on:change={refresh} />
        <span class="toggle-track" aria-hidden="true"></span>
        <span>Unread only</span>
      </label>

      <select class="toolbar-select" bind:value={filterLevel} on:change={refresh} aria-label="Filter by level">
        <option value="">All levels</option>
        <option value="info">Info</option>
        <option value="warning">Warning</option>
        <option value="error">Error</option>
      </select>

      <div class="toolbar-spacer"></div>

      <Button variant="secondary" size="sm" disabled={unreadCount === 0} loading={markingAllRead} on:click={markAllRead}>
        <svg class="btn-icon" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
          <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M5 13l4 4L19 7" />
        </svg>
        Mark all read
      </Button>
    </div>
  </Card>

  {#if error}
    <div class="comms-error-banner" role="alert">
      <svg fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
        <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
      </svg>
      <span>{error}</span>
    </div>
  {/if}

  {#if loading && messages.length === 0}
    <Card padding="xl" hover={false} className="comms-state-card">
      <div class="comms-loading">
        <Spinner size="lg" />
        <p>Loading notifications&hellip;</p>
      </div>
    </Card>
  {:else if messages.length === 0}
    <Card padding="xl" hover={false} className="comms-state-card">
      <div class="comms-empty">
        <div class="comms-empty-icon" aria-hidden="true">
          <svg fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15 17h5l-1.405-1.405A2.032 2.032 0 0118 14.158V11a6.002 6.002 0 00-4-5.659V5a2 2 0 10-4 0v.341C7.67 6.165 6 8.388 6 11v3.159c0 .538-.214 1.055-.595 1.436L4 17h5m6 0v1a3 3 0 11-6 0v-1m6 0H9" />
          </svg>
        </div>
        {#if isFiltered}
          <h3>No matching notifications</h3>
          <p>Try a different filter, or turn off "Unread only" to see everything.</p>
        {:else}
          <h3>No notifications</h3>
          <p>You're all caught up — new alerts from your extensions will show up here.</p>
        {/if}
      </div>
    </Card>
  {:else}
    <ul class="comms-list">
      {#each messages as m (m.id)}
        <li class="comms-item" class:is-read={!!m.read} class:is-busy={pendingIds.has(m.id)}>
          <div class="comms-level-bar" class:comms-level-info={m.level === 'info'} class:comms-level-warning={m.level === 'warning'} class:comms-level-error={m.level === 'error'} aria-hidden="true"></div>

          <div class="comms-item-body">
            <div class="comms-item-top">
              {#if !m.read}<span class="comms-unread-dot" title="Unread" aria-hidden="true"></span>{/if}
              <span class="comms-item-title">{m.title}</span>
              {#if m.count > 1}<span class="comms-item-count">&times;{m.count}</span>{/if}
            </div>

            {#if m.body}<p class="comms-item-text">{m.body}</p>{/if}

            <div class="comms-item-meta">
              <Badge variant={levelBadgeVariant(m.level)} size="sm">{m.level}</Badge>
              <span class="comms-meta-source">{m.source}</span>
              {#if m.created_at}
                <span class="comms-meta-dot" aria-hidden="true">&middot;</span>
                <span class="comms-meta-time">{timeAgo(m.created_at)}</span>
              {/if}
            </div>
          </div>

          <div class="comms-item-actions">
            {#if !m.read}
              <Button variant="ghost" size="sm" disabled={pendingIds.has(m.id)} on:click={() => markRead(m.id)}>
                <svg class="btn-icon" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
                  <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M5 13l4 4L19 7" />
                </svg>
                Read
              </Button>
            {/if}
            <Button variant="ghost" size="sm" class="comms-delete-btn" disabled={pendingIds.has(m.id)} on:click={() => remove(m.id)}>
              <svg class="btn-icon" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
              </svg>
              Delete
            </Button>
          </div>
        </li>
      {/each}
    </ul>
  {/if}
</div>

<style>
  /* Core theme tokens are RGB TRIPLETS (e.g. --color-surface: 30 41 59) and must be
     consumed as rgb(var(--token)) — a bare var(--token) is an invalid color and the
     declaration is silently dropped. Keep every color rule below in that form. */

  .comms-page {
    display: flex;
    flex-direction: column;
    gap: var(--spacing-lg);
  }

  /* ---- Header ---- */
  .page-header {
    display: flex;
    align-items: flex-start;
    gap: 1rem;
  }

  .page-header-icon {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 48px;
    height: 48px;
    flex-shrink: 0;
    border-radius: var(--radius-xl);
    background: rgb(var(--color-primary) / 0.12);
    color: rgb(var(--color-primary));
  }

  .page-header-icon svg {
    width: 26px;
    height: 26px;
  }

  .page-title-row {
    display: flex;
    align-items: center;
    gap: 0.65rem;
    flex-wrap: wrap;
  }

  .page-title-row h1 {
    margin: 0;
    font-size: 1.5rem;
    font-weight: 700;
    color: rgb(var(--color-text));
  }

  .page-subtitle {
    margin: 0.3rem 0 0;
    font-size: 0.9rem;
    color: rgb(var(--color-text-secondary));
  }

  /* ---- Toolbar ---- */
  :global(.comms-toolbar-card) {
    padding-top: 0.85rem !important;
    padding-bottom: 0.85rem !important;
  }

  .toolbar {
    display: flex;
    align-items: center;
    gap: 1.25rem;
    flex-wrap: wrap;
  }

  .toolbar-toggle {
    display: inline-flex;
    align-items: center;
    gap: 0.55rem;
    font-size: 0.85rem;
    color: rgb(var(--color-text-secondary));
    cursor: pointer;
    user-select: none;
  }

  .toolbar-toggle input {
    position: absolute;
    width: 1px;
    height: 1px;
    opacity: 0;
    pointer-events: none;
  }

  .toggle-track {
    position: relative;
    width: 34px;
    height: 20px;
    flex-shrink: 0;
    border-radius: var(--radius-full);
    background: rgb(var(--color-border));
    transition: background var(--transition-fast);
  }

  .toggle-track::after {
    content: '';
    position: absolute;
    top: 2px;
    left: 2px;
    width: 16px;
    height: 16px;
    border-radius: 50%;
    background: #fff;
    box-shadow: var(--shadow-sm);
    transition: transform var(--transition-fast);
  }

  .toolbar-toggle input:checked + .toggle-track {
    background: rgb(var(--color-primary));
  }

  .toolbar-toggle input:checked + .toggle-track::after {
    transform: translateX(14px);
  }

  .toolbar-toggle input:focus-visible + .toggle-track {
    outline: 2px solid rgb(var(--color-focus));
    outline-offset: 2px;
  }

  .toolbar-select {
    padding: 0.45rem 0.7rem;
    border: 1px solid rgb(var(--color-border));
    border-radius: var(--radius-md);
    background: rgb(var(--color-surface));
    color: rgb(var(--color-text));
    font-size: 0.85rem;
    cursor: pointer;
    transition: border-color var(--transition-fast);
  }

  .toolbar-select:hover {
    border-color: rgb(var(--color-border-hover));
  }

  .toolbar-spacer {
    flex: 1;
  }

  .btn-icon {
    width: 15px;
    height: 15px;
    flex-shrink: 0;
  }

  /* ---- Error banner ---- */
  .comms-error-banner {
    display: flex;
    align-items: center;
    gap: 0.6rem;
    padding: 0.75rem 1rem;
    border-radius: var(--radius-md);
    background: rgb(var(--color-error) / 0.08);
    border: 1px solid rgb(var(--color-error) / 0.3);
    color: rgb(var(--color-error));
    font-size: 0.875rem;
  }

  .comms-error-banner svg {
    width: 18px;
    height: 18px;
    flex-shrink: 0;
  }

  /* ---- Loading / empty states ---- */
  :global(.comms-state-card) {
    display: flex;
  }

  .comms-loading,
  .comms-empty {
    display: flex;
    flex-direction: column;
    align-items: center;
    text-align: center;
    gap: 0.5rem;
    padding: 1.25rem 0;
    width: 100%;
    color: rgb(var(--color-text-secondary));
  }

  .comms-loading p {
    margin: 0;
    font-size: 0.9rem;
  }

  .comms-empty-icon {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 56px;
    height: 56px;
    margin-bottom: 0.25rem;
    border-radius: 50%;
    background: rgb(var(--color-surface-hover));
    color: rgb(var(--color-text-tertiary));
  }

  .comms-empty-icon svg {
    width: 28px;
    height: 28px;
  }

  .comms-empty h3 {
    margin: 0;
    font-size: 1.05rem;
    color: rgb(var(--color-text));
  }

  .comms-empty p {
    margin: 0;
    max-width: 340px;
    font-size: 0.875rem;
  }

  /* ---- Message list ---- */
  .comms-list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 0.55rem;
  }

  .comms-item {
    display: flex;
    align-items: stretch;
    background: rgb(var(--color-surface));
    border: 1px solid rgb(var(--color-border));
    border-radius: var(--radius-lg);
    overflow: hidden;
    transition: border-color var(--transition-fast), box-shadow var(--transition-fast), opacity var(--transition-fast);
  }

  .comms-item:hover {
    border-color: rgb(var(--color-border-hover));
    box-shadow: var(--shadow-sm);
  }

  .comms-item.is-read {
    opacity: 0.68;
  }

  .comms-item.is-read:hover {
    opacity: 0.92;
  }

  .comms-item.is-busy {
    opacity: 0.5;
    pointer-events: none;
  }

  .comms-level-bar {
    width: 4px;
    flex-shrink: 0;
    background: rgb(var(--color-border));
  }

  .comms-level-bar.comms-level-info {
    background: rgb(var(--color-success));
  }

  .comms-level-bar.comms-level-warning {
    background: rgb(var(--color-warning));
  }

  .comms-level-bar.comms-level-error {
    background: rgb(var(--color-error));
  }

  .comms-item-body {
    flex: 1;
    min-width: 0;
    padding: 0.85rem 1rem;
  }

  .comms-item-top {
    display: flex;
    align-items: center;
    gap: 0.45rem;
  }

  .comms-unread-dot {
    width: 7px;
    height: 7px;
    flex-shrink: 0;
    border-radius: 50%;
    background: rgb(var(--color-primary));
  }

  .comms-item-title {
    font-weight: 600;
    font-size: 0.95rem;
    color: rgb(var(--color-text));
  }

  .comms-item-count {
    font-size: 0.82rem;
    font-weight: 500;
    color: rgb(var(--color-text-secondary));
  }

  .comms-item-text {
    margin: 0.3rem 0 0;
    font-size: 0.85rem;
    line-height: 1.45;
    color: rgb(var(--color-text-secondary));
  }

  .comms-item-meta {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    margin-top: 0.55rem;
    font-size: 0.78rem;
    color: rgb(var(--color-text-tertiary));
  }

  .comms-meta-source {
    text-transform: capitalize;
  }

  .comms-meta-dot {
    color: rgb(var(--color-text-tertiary));
  }

  .comms-item-actions {
    display: flex;
    align-items: center;
    gap: 0.3rem;
    flex-shrink: 0;
    padding: 0.6rem;
    border-left: 1px solid rgb(var(--color-border));
    background: rgb(var(--color-surface-hover) / 0.4);
  }

  :global(.comms-delete-btn:hover:not(:disabled)) {
    color: rgb(var(--color-error)) !important;
    background: rgb(var(--color-error) / 0.1) !important;
  }

  @media (max-width: 640px) {
    .comms-item {
      flex-direction: column;
    }

    .comms-level-bar {
      width: 100%;
      height: 4px;
    }

    .comms-item-actions {
      border-left: none;
      border-top: 1px solid rgb(var(--color-border));
      justify-content: flex-end;
    }
  }
</style>
