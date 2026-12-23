import { onUnmounted } from '@dineug/r-html';

import { Unsubscribe } from '@/internal-types';

export function useUnmounted() {
  const unsubscribeSet = new Set<Unsubscribe>();

  const addUnsubscribe = (...args: Array<Unsubscribe>) => {
    args.forEach(unsubscribe => unsubscribeSet.add(unsubscribe));
  };

  onUnmounted(() => {
    Array.from(unsubscribeSet).forEach(unsubscribe => unsubscribe());
    unsubscribeSet.clear();
  });

  return {
    addUnsubscribe,
  };
}
