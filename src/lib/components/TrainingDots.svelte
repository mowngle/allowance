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

<!-- The dots are decoration for the text beside them: a plain <div> is
     role=generic, where an aria-label is ignored anyway, and the label read
     "3 of 2 done today" past the target. The visible text is the label. -->
<div class="flex items-center gap-2">
  {#each slots as slot}
    <span
      aria-hidden="true"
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
