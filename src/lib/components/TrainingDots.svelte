<script lang="ts">
  // targetMax slots in total: the first targetMin are required (solid when
  // earned, hollow when not), the rest are dashed "bonus" slots that fill only
  // when reached. At the default 2–3 that is three slots, the third optional.
  export let count: number;
  export let targetMin: number;
  export let targetMax: number;

  $: slots = Array.from({ length: targetMax }, (_, i) => ({
    earned: count > i,
    required: i < targetMin,
  }));
</script>

<div class="flex items-center gap-2" aria-label={`${count} of ${targetMin} done today`}>
  {#each slots as slot}
    <span
      class="h-4 w-4 rounded-full border-2 {slot.earned
        ? 'bg-brand-700 border-brand-700'
        : slot.required
          ? 'border-slate-300'
          : 'border-dashed border-slate-300'}"
    />
  {/each}
  <span class="ml-1 text-sm text-slate-600">
    {count} of {targetMin} today{count > targetMin ? ' · bonus' : ''}
  </span>
</div>
