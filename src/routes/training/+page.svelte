<script lang="ts">
  import { onDestroy } from 'svelte';
  import { browser } from '$app/environment';
  import { enhance } from '$app/forms';
  import TrainingDots from '$lib/components/TrainingDots.svelte';
  import type { ActionData, PageData } from './$types';

  export let data: PageData;
  export let form: ActionData;

  // The server owns the clock that decides staleness and which day a session
  // belongs to, so elapsed time is measured against it: capture the offset once
  // and add it to every local reading. A device whose clock has drifted then
  // still agrees with the server's isStale by construction, instead of showing
  // a wrong duration — or the stale card the instant a session starts.
  const clockOffset = data.serverNow - Date.now();
  const serverNow = () => Date.now() + clockOffset;

  // Elapsed time is derived from startedAt on every tick rather than counted up
  // from zero, so locking the phone and coming back shows the true elapsed time.
  let nowMs = serverNow();

  // Tick only while a session is open: the idle card has no clock to update, and
  // an unconditional interval re-rendered the whole page every second forever.
  // Keyed on the open session's id, and it refuses to start a second interval.
  let tick: ReturnType<typeof setInterval> | null = null;
  function syncTick(openId: string | null): void {
    if (openId === null) {
      if (tick !== null) {
        clearInterval(tick);
        tick = null;
      }
      return;
    }
    if (tick !== null) return;
    nowMs = serverNow();
    tick = setInterval(() => (nowMs = serverNow()), 1000);
  }
  $: if (browser) syncTick(data.open?.id ?? null);
  onDestroy(() => syncTick(null));

  $: capMs = data.config.capMinutes * 60_000;
  $: elapsedMs = data.open ? Math.max(0, nowMs - data.open.startedAt) : 0;
  $: overCap = data.open ? elapsedMs > capMs : false;

  function clock(ms: number): string {
    const total = Math.floor(ms / 1000);
    const m = Math.floor(total / 60);
    const s = total % 60;
    return `${m}:${String(s).padStart(2, '0')}`;
  }

  function human(ms: number): string {
    const mins = Math.floor(ms / 60_000);
    if (mins < 60) return `${mins}m`;
    return `${Math.floor(mins / 60)}h ${mins % 60}m`;
  }

  // The push notification is the primary signal. This only covers the case
  // where the page happens to be open and focused when the cap passes and the
  // phone suppressed the notification — so a synthesized beep is plenty, and
  // it avoids shipping (and 404-ing on) an audio asset.
  function playChime(): void {
    try {
      const Ctx = window.AudioContext ?? (window as any).webkitAudioContext;
      if (!Ctx) return;
      const ctx: AudioContext = new Ctx();
      if (ctx.state === 'suspended') {
        // Autoplay policy: no user gesture yet (always the case on iOS when
        // this fires from a timer). It would never sound, so close it rather
        // than leaking a context per cap crossing.
        void ctx.close();
        return;
      }
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = 880;
      gain.gain.setValueAtTime(0.0001, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.3, ctx.currentTime + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.6);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.6);
      osc.onended = () => void ctx.close();
    } catch {
      // Autoplay blocked until the user has interacted with the page, or no
      // Web Audio support. Harmless — the notification still fires.
    }
  }

  // Which session the beep has already sounded for. Keyed by id so a second
  // session in the same page lifetime re-arms the beep, and so a page that
  // loads a session already past its cap does not beep for a crossing it
  // never witnessed.
  let chimedForSessionId: string | null = null;

  $: if (browser && overCap && data.open && chimedForSessionId !== data.open.id) {
    chimedForSessionId = data.open.id;
    // `data.stale` was computed by the server at load. If it was already true
    // the cap was crossed before this page existed, so latch without sounding.
    if (!data.stale) playChime();
  }

  const dayLabels = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  function dayLabel(iso: string): string {
    const [y, m, d] = iso.split('-').map(Number);
    return dayLabels[new Date(y, m - 1, d).getDay()];
  }
</script>

<svelte:head>
  <title>{data.config.dogName} training</title>
</svelte:head>

<header class="flex items-center justify-between">
  <h1 class="text-2xl font-semibold">{data.config.dogName}</h1>
  <a href="/" class="text-sm text-slate-500 hover:text-slate-800 underline">Home</a>
</header>

{#if !data.open}
  <!-- Idle -->
  <div class="mt-6 rounded-2xl bg-white p-6 text-center shadow-sm">
    <form method="POST" action="?/start" use:enhance>
      <button
        class="w-full rounded-2xl bg-brand-700 px-6 py-8 text-2xl font-semibold text-white hover:bg-brand-800"
      >
        Start training
      </button>
    </form>
    <div class="mt-5 flex justify-center">
      <TrainingDots
        count={data.todayCount}
        targetMin={data.config.targetMin}
        targetMax={data.config.targetMax}
      />
    </div>
    <!-- A session under the counting threshold leaves the dots unchanged, which
         on its own looks like the app lost it. Say which it was. -->
    {#if form?.elapsedMs !== undefined && form.elapsedMs < data.minCountedMs}
      <p class="mt-4 text-sm text-slate-500">
        That was only {clock(form.elapsedMs)} — too short to count.
      </p>
    {/if}
  </div>
{:else if data.stale || overCap}
  <!-- Stale: past the cap and nobody stopped it -->
  <div class="mt-6 rounded-2xl bg-amber-100 p-6 text-center text-amber-900">
    <div class="text-xl font-semibold">Still training?</div>
    <div class="mt-1 text-sm opacity-80">
      {data.open?.personName} started {human(elapsedMs)} ago.
    </div>
    <!-- Stop keeps the running card's size and position: this card appears the
         moment the chime arrives, when a tap is already in flight, so the
         controls must not move under the thumb. Discard destroys the real
         duration irreversibly, so it sits below as a small secondary control
         rather than as a 50% target next to Stop. -->
    <form method="POST" action="?/stop" use:enhance class="mt-5">
      <button
        class="w-full rounded-2xl bg-brand-700 px-6 py-8 text-2xl font-semibold text-white hover:bg-brand-800"
      >
        Stop
      </button>
    </form>
    <form method="POST" action="?/discard" use:enhance class="mt-4">
      <button
        class="rounded-lg border border-amber-700/40 px-3 py-1.5 text-sm font-medium text-amber-900/70 hover:bg-amber-200 hover:text-amber-900"
      >
        Discard
      </button>
    </form>
    <p class="mt-2 text-xs opacity-70">
      Discard if nobody actually trained — it stays in the log but doesn't count.
    </p>
  </div>
{:else}
  <!-- Running -->
  <div class="mt-6 rounded-2xl bg-white p-6 text-center shadow-sm">
    <div class="text-sm text-slate-600">{data.open?.personName} is training</div>
    <div class="mt-2 text-5xl font-bold tabular-nums">{clock(elapsedMs)}</div>
    <div class="mt-1 text-xs text-slate-500">
      chime at {data.config.capMinutes}:00
    </div>
    <form method="POST" action="?/stop" use:enhance class="mt-6">
      <button
        class="w-full rounded-2xl bg-brand-700 px-6 py-8 text-2xl font-semibold text-white hover:bg-brand-800"
      >
        Stop
      </button>
    </form>
  </div>
{/if}

<!-- Seven-day strip: the question this whole thing exists to answer. -->
<div class="mt-6 rounded-2xl bg-white p-4 shadow-sm">
  <div class="text-sm font-medium text-slate-700">Last 7 days</div>
  <div class="mt-3 grid grid-cols-7 gap-1 text-center">
    {#each data.week as day}
      <div>
        <div
          class="mx-auto flex h-10 w-10 items-center justify-center rounded-xl text-sm font-semibold {day.count >=
          data.config.targetMin
            ? 'bg-green-100 text-green-900'
            : day.count > 0
              ? 'bg-amber-100 text-amber-900'
              : 'bg-slate-100 text-slate-400'}"
        >
          {day.count}
        </div>
        <div class="mt-1 text-xs text-slate-500">{dayLabel(day.date)}</div>
      </div>
    {/each}
  </div>
</div>
