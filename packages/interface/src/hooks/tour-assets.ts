import type { driver as driverFn } from 'driver.js';

export interface LoadedTourDriver {
  readonly driver: typeof driverFn;
}

export const loadTourDriver = async (): Promise<LoadedTourDriver> => {
  const [{ driver }] = await Promise.all([
    import('driver.js'),
    import('driver.js/dist/driver.css'),
    import('./DashboardTour.css'),
  ]);
  return { driver };
};
