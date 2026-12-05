import { create } from 'zustand';

interface ReducedMotionStore {
  economicHidden: boolean;
  aioRunning: boolean;
  setEconomicHidden: (hidden: boolean) => void;
  setAioRunning: (running: boolean) => void;
}

export const useReducedMotionStore = create<ReducedMotionStore>()((set) => ({
  economicHidden: false,
  aioRunning: false,
  setEconomicHidden: (hidden) => set({ economicHidden: hidden }),
  setAioRunning: (running) => set({ aioRunning: running }),
}));
