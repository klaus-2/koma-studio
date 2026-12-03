// @vitest-environment jsdom

import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { I18nProvider } from '@/i18n';
import { setDesktopBridgeProvider } from '@/lib/desktop-bridge';
import { useAioPipelineStore } from '@/pages/dashboard/stores/aio-pipeline-store';
import {
  HARDWARE_OVERRIDES_STORAGE_KEY,
  useHardwareProfileStore,
} from '@/stores/hardware-profile-store';

import { HardwareProfileBarClassic } from './HardwareProfileBarClassic';
import { HardwareProfileBarNoir } from './noir/HardwareProfileBarNoir';

function seedDetectedGpu(): void {
  useAioPipelineStore.setState({
    aioDeviceInfo: {
      name: 'NVIDIA GeForce RTX 4060',
      has_gpu: true,
      provider: 'CUDAExecutionProvider',
      vram_gb: 8,
      system_ram_gb: 16,
    },
  });
}

beforeAll(() => {
  setDesktopBridgeProvider({ desktop: null });
});

beforeEach(() => {
  window.localStorage.clear();
  window.localStorage.setItem('koma-studio.locale.v1', 'en');
  useHardwareProfileStore.setState({
    browserHardware: null,
    browserDetected: true,
    detectingBrowser: false,
    overrides: {},
  });
  seedDetectedGpu();
});

afterEach(() => {
  window.localStorage.clear();
  useHardwareProfileStore.setState({ overrides: {} });
  useAioPipelineStore.setState({ aioDeviceInfo: null });
});

describe('HardwareProfileBar (Classic & Noir)', () => {
  it('renders auto-detected hardware and allows searching and selecting a GPU preset (Classic)', () => {
    render(
      <I18nProvider>
        <HardwareProfileBarClassic />
      </I18nProvider>,
    );

    expect(screen.getByText('Auto-detected')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'GPU / Device' })).toHaveTextContent(
      'NVIDIA GeForce RTX 4060',
    );

    fireEvent.click(screen.getByRole('button', { name: 'GPU / Device' }));
    const search = screen.getByRole('searchbox', { name: 'Search GPUs or chips…' });
    fireEvent.change(search, { target: { value: '4090' } });
    fireEvent.click(screen.getByRole('button', { name: 'RTX 4090 (24 GB)' }));

    expect(screen.getByText('Manual')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'GPU / Device' })).toHaveTextContent('RTX 4090');
    expect(window.localStorage.getItem(HARDWARE_OVERRIDES_STORAGE_KEY)).toContain('gpu:RTX 4090');

    fireEvent.click(screen.getByRole('button', { name: 'Reset' }));
    expect(screen.getByText('Auto-detected')).toBeInTheDocument();
    expect(window.localStorage.getItem(HARDWARE_OVERRIDES_STORAGE_KEY)).toBeNull();
  });

  it('supports custom numeric VRAM input and renders in Noir skin', () => {
    render(
      <I18nProvider>
        <HardwareProfileBarNoir />
      </I18nProvider>,
    );

    const vramSelect = screen.getByRole('combobox', { name: 'VRAM' });
    fireEvent.change(vramSelect, { target: { value: '__custom__' } });

    const input = screen.getByRole('spinbutton', { name: 'VRAM' });
    fireEvent.change(input, { target: { value: '20' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(useHardwareProfileStore.getState().overrides.ramGB).toBe(20);
    expect(screen.getByText('Manual')).toBeInTheDocument();
  });
});
