<template>
  <view class="voice-orb" :phase="phase" :change:phase="orb.change" />
</template>

<script setup lang="ts">
defineProps<{ phase: string }>();
declare const orb: { change: (phase: string) => void };
</script>

<script module="orb" lang="renderjs">
import { orbRenderer } from './voice-orb';
export default { ...orbRenderer };
</script>

<style scoped>
.voice-orb {
  position: absolute;
  left: 50%;
  top: 40%;
  transform: translate(-50%, -50%);
  width: min(109vw, 52vh);
  height: min(109vw, 52vh);
  pointer-events: none;
}
</style>
