// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';

import type { ModelInstallState } from '@/models/types';
import type { DesktopMiniBackendRuntimeState } from '@/types';

// jsdom has no storage backend (same as aio-pipeline-store.test.ts) —
// Map-backed stub keeps the store's rehydration paths honest.
const storageMap = new Map<string, string>();
Object.defineProperty(window, 'localStorage', {
  configurable: true,
  value: {
    getItem: (key: string): string | null => storageMap.get(key) ?? null,
    setItem: (key: string, value: string): void => {
      storageMap.set(key, value);
    },
    removeItem: (key: string): void => {
      storageMap.delete(key);
    },
    clear: (): void => {
      storageMap.clear();
    },
    key: (): string | null => null,
    length: 0,
  },
});

const fetchResponse = (body: object): Response =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });

interface CatalogBuildModules {
  I18nProvider: (props: { children: ReactNode }) => ReactNode;
  useAioStageCatalogBuild: (args: {
    customOcrStageOptions: [];
    customTranslationStageOptions: [];
    modelEntries: Record<string, ModelInstallState>;
  }) => void;
  useAioPipelineStore: typeof import('@/pages/dashboard/stores/aio-pipeline-store')['useAioPipelineStore'];
  useUiShellStore: typeof import('@/pages/dashboard/stores/ui-shell-store')['useUiShellStore'];
  isStageOptionSelectable: typeof import('@/models/aioStageCatalog')['isStageOptionSelectable'];
}

// The hydration gate is a module-level once-per-session flag: every test
// re-imports after resetModules so each scenario starts unhydrated.
const importCatalogBuildModules = async (): Promise<CatalogBuildModules> => {
  const { setDesktopBridgeProvider } = await import('@/lib/desktop-bridge');
  setDesktopBridgeProvider({ desktop: null });
  const { I18nProvider } = await import('@/i18n');
  const { useAioStageCatalogBuild } = await import('./aio-pipeline.catalog.build');
  const { useAioPipelineStore } = await import('@/pages/dashboard/stores/aio-pipeline-store');
  const { useUiShellStore } = await import('@/pages/dashboard/stores/ui-shell-store');
  const { isStageOptionSelectable } = await import('@/models/aioStageCatalog');
  return {
    I18nProvider,
    useAioStageCatalogBuild,
    useAioPipelineStore,
    useUiShellStore,
    isStageOptionSelectable,
  };
};

describe('useAioStageCatalogBuild translation service hydration', () => {
  beforeAll(async () => {
    await importCatalogBuildModules();
  }, 60_000);

  beforeEach(() => {
    storageMap.clear();
    vi.resetModules();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    ['pt-br', 'id'], ['yue', 'zh-tw'], ['ja', 'pt-br'], ['id', 'pt-br'], ['zh-tw', 'yue'],
  ])('restores %s → %s and submits the transport codes', async (source, target) => {
    const initial = await importCatalogBuildModules();
    const store = initial.useAioPipelineStore.getState();
    store.setAioSrcLang(source.toUpperCase());
    store.setAioTgtLang(() => target.toUpperCase());
    vi.resetModules();
    const { I18nProvider, useAioStageCatalogBuild, useAioPipelineStore } = await importCatalogBuildModules();
    const { runGetTranslationsStage } = await import('@/aio-stages/getTranslations');
    const { runRecognizeTextStage } = await import('@/aio-stages/recognizeText');
    const forms = new Map<string, FormData>();
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (init?.body instanceof FormData) forms.set(url, init.body);
      return fetchResponse({ regions: [], models: [] });
    });
    const hook = renderHook(() => useAioStageCatalogBuild({
      customOcrStageOptions: [], customTranslationStageOptions: [], modelEntries: {},
    }), { wrapper: I18nProvider });
    const { aioSrcLang, aioTgtLang, aioLanguageOptions } = useAioPipelineStore.getState();
    expect([aioSrcLang, aioTgtLang]).toEqual([source, target]);
    expect(aioLanguageOptions.source).toContainEqual(expect.objectContaining({ value: source }));
    expect(aioLanguageOptions.target).toContainEqual(expect.objectContaining({ value: target }));
    const image = { file: new File(['page'], 'page.png'), width: 20, height: 20 };
    const runtime = { localApiUrl: 'http://localhost' };
    const options = { stageLabel: 'test', failurePrefix: 'test', parseApiError: async () => 'error' };
    await runRecognizeTextStage({
      image, modelKey: 'ocr', sourceLanguage: aioSrcLang, regions: [],
    }, runtime, options);
    await runGetTranslationsStage({
      image, modelKey: 'translator', sourceLanguage: aioSrcLang, targetLanguage: aioTgtLang,
      fallbackOcrModelKey: 'ocr', regions: [],
    }, runtime, options);
    expect(forms.get('http://localhost/ocr')?.get('language')).toBe(source);
    expect(forms.get('http://localhost/translate')?.get('source_language')).toBe(source);
    expect(forms.get('http://localhost/translate')?.get('target_language')).toBe(target);
    hook.unmount();
  });

  it('loads the same preset sources in settings without a sidecar', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const { useAioPipelineStore } = await importCatalogBuildModules();
    const { useAioStageCatalog } = await import('@/pages/settings/hooks/use-aio-stage-catalog');
    const args: Parameters<typeof useAioStageCatalog>[0] = {
      t: (key) => key, customLlmProfiles: [], modelEntries: {}, setPresetError: vi.fn(),
    };
    const hook = renderHook(() => useAioStageCatalog(args));
    await act(async () => {
      await hook.result.current.loadPresetCatalogForLanguage('pt-BR');
      await hook.result.current.loadPresetCatalogForLanguage('yue');
    });
    expect(hook.result.current.presetLanguageOptions).toEqual(useAioPipelineStore.getState().aioLanguageOptions.source);
    expect(args.setPresetError).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    hook.unmount();
  });

  it('rejects invalid storage, workspace updates and automatic targets', async () => {
    const { AIO_SRC_LANG_STORAGE_KEY, AIO_TGT_LANG_STORAGE_KEY } = await import('../stores/aio-pipeline-storage');
    storageMap.set(AIO_SRC_LANG_STORAGE_KEY, 'xx');
    storageMap.set(AIO_TGT_LANG_STORAGE_KEY, 'auto');
    vi.stubGlobal('fetch', async () => fetchResponse({ models: [] }));
    const { I18nProvider, useAioStageCatalogBuild, useAioPipelineStore } = await importCatalogBuildModules();
    const defaults = { aioSrcLang: 'ja', aioTgtLang: 'pt-br' };
    expect(useAioPipelineStore.getState()).toMatchObject(defaults);
    useAioPipelineStore.setState({ aioSrcLang: '*', aioTgtLang: 'auto' });
    const hook = renderHook(() => useAioStageCatalogBuild({
      customOcrStageOptions: [], customTranslationStageOptions: [], modelEntries: {},
    }), { wrapper: I18nProvider });
    expect(useAioPipelineStore.getState()).toMatchObject(defaults);
    hook.unmount();
    const state = useAioPipelineStore.getState();
    state.setAioTgtLang('id');
    state.setAioTgtLang('auto');
    expect(storageMap.get(AIO_TGT_LANG_STORAGE_KEY)).toBe('pt-br');
    const { useTranslatorStore, TRANSLATOR_TGT_LANG_STORAGE_KEY } = await import('../stores/translator-store');
    useTranslatorStore.getState().setTgtLang('auto');
    expect(storageMap.get(TRANSLATOR_TGT_LANG_STORAGE_KEY)).toBe('pt-br');
  });

  it('marks configured DeepL and LibreTranslate selectable after the backend answers', async () => {
    const fetchMock = vi.fn(async () =>
      fetchResponse({
        models: [
          { key: 'deepl', implemented: true, available: true },
          { key: 'libretranslate', implemented: true, available: true },
          { key: 'microsoft_translator', implemented: true, available: false },
        ],
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const { I18nProvider, useAioStageCatalogBuild, useAioPipelineStore, isStageOptionSelectable } =
      await importCatalogBuildModules();
    const wrapper = ({ children }: { children: ReactNode }): ReactNode => (
      <I18nProvider>{children}</I18nProvider>
    );
    renderHook(
      () =>
        useAioStageCatalogBuild({
          customOcrStageOptions: [],
          customTranslationStageOptions: [],
          modelEntries: {},
        }),
      { wrapper },
    );

    // The full suite runs 170+ files in parallel; a 5s waitFor default has
    // already flaked under that load — the mock chain is fast, the scheduler
    // is not. 15s keeps the assertion honest without punishing slow workers.
    await waitFor(
      () => {
        expect(fetchMock).toHaveBeenCalledWith(
          expect.stringContaining('/translate/models'),
        );
        expect(
          Object.keys(
            useAioPipelineStore.getState().aioTranslationServiceAvailability,
          ).length,
        ).toBeGreaterThan(0);
      },
      { timeout: 15_000 },
    );

    const options = useAioPipelineStore.getState().aioStageOptions.getTranslations;
    const deepl = options.find((option) => option.key === 'deepl_translate');
    const libre = options.find((option) => option.key === 'libretranslate');
    expect(deepl?.available).toBe(true);
    expect(isStageOptionSelectable(deepl, {})).toBe(true);
    expect(libre?.available).toBe(true);
    expect(isStageOptionSelectable(libre, {})).toBe(true);
  }, 15000);

  it('keeps unconfigured engines listed and selectable when the backend reports them unavailable', async () => {
    const fetchMock = vi.fn(async () =>
      fetchResponse({
        models: [
          { key: 'deepl', implemented: true, available: false },
          { key: 'libretranslate', implemented: true, available: false },
        ],
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const { I18nProvider, useAioStageCatalogBuild, useAioPipelineStore, isStageOptionSelectable } =
      await importCatalogBuildModules();
    const wrapper = ({ children }: { children: ReactNode }): ReactNode => (
      <I18nProvider>{children}</I18nProvider>
    );
    renderHook(
      () =>
        useAioStageCatalogBuild({
          customOcrStageOptions: [],
          customTranslationStageOptions: [],
          modelEntries: {},
        }),
      { wrapper },
    );

    await waitFor(() => {
      expect(
        useAioPipelineStore.getState().aioTranslationServiceAvailability,
      ).toEqual({ deepl_translate: false, libretranslate: false });
    });

    const options = useAioPipelineStore.getState().aioStageOptions.getTranslations;
    for (const key of ['deepl_translate', 'libretranslate']) {
      const option = options.find((candidate) => candidate.key === key);
      expect(option?.available).toBe(false);
      expect(isStageOptionSelectable(option, {})).toBe(true);
    }
  });

  it('preserves the static defaults when the fetch fails', async () => {
    const fetchMock = vi.fn(async () => {
      throw new Error('backend offline');
    });
    vi.stubGlobal('fetch', fetchMock);

    const { I18nProvider, useAioStageCatalogBuild, useAioPipelineStore, isStageOptionSelectable } =
      await importCatalogBuildModules();
    const wrapper = ({ children }: { children: ReactNode }): ReactNode => (
      <I18nProvider>{children}</I18nProvider>
    );
    renderHook(
      () =>
        useAioStageCatalogBuild({
          customOcrStageOptions: [],
          customTranslationStageOptions: [],
          modelEntries: {},
        }),
      { wrapper },
    );

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalled();
    });

    await expect(
      waitFor(() => {
        expect(
          useAioPipelineStore.getState().aioTranslationServiceAvailability,
        ).toEqual({});
      }),
    ).resolves.toBeUndefined();

    const options = useAioPipelineStore.getState().aioStageOptions.getTranslations;
    for (const key of ['deepl_translate', 'libretranslate']) {
      const option = options.find((candidate) => candidate.key === key);
      expect(option?.available).toBe(false);
      expect(isStageOptionSelectable(option, {})).toBe(true);
    }
  });

  it('never fetches translate models outside the aio mode', async () => {
    const fetchMock = vi.fn(async () =>
      fetchResponse({
        models: [{ key: 'deepl', implemented: true, available: true }],
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const {
      I18nProvider,
      useAioStageCatalogBuild,
      useAioPipelineStore,
      useUiShellStore,
    } = await importCatalogBuildModules();
    useUiShellStore.setState({ mode: 'cleaner' });
    const wrapper = ({ children }: { children: ReactNode }): ReactNode => (
      <I18nProvider>{children}</I18nProvider>
    );
    renderHook(
      () =>
        useAioStageCatalogBuild({
          customOcrStageOptions: [],
          customTranslationStageOptions: [],
          modelEntries: {},
        }),
      { wrapper },
    );

    await expect(
      waitFor(() => {
        expect(fetchMock).toHaveBeenCalled();
      }, { timeout: 250 }),
    ).rejects.toThrow();

    expect(
      useAioPipelineStore.getState().aioTranslationServiceAvailability,
    ).toEqual({});
  });

  it('retries hydration on a later mount when the first fetch fails', async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new Error('backend offline'))
      .mockResolvedValueOnce(
        fetchResponse({
          models: [{ key: 'deepl', implemented: true, available: true }],
        }),
      );
    vi.stubGlobal('fetch', fetchMock);

    const { I18nProvider, useAioStageCatalogBuild, useAioPipelineStore } =
      await importCatalogBuildModules();
    const wrapper = ({ children }: { children: ReactNode }): ReactNode => (
      <I18nProvider>{children}</I18nProvider>
    );
    const args: Parameters<typeof useAioStageCatalogBuild>[0] = {
      customOcrStageOptions: [],
      customTranslationStageOptions: [],
      modelEntries: {},
    };
    const first = renderHook(() => useAioStageCatalogBuild(args), { wrapper });
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
    first.unmount();

    renderHook(() => useAioStageCatalogBuild(args), { wrapper });
    await waitFor(() => {
      expect(
        useAioPipelineStore.getState().aioTranslationServiceAvailability.deepl_translate,
      ).toBe(true);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not latch hydration when the fetch is cancelled before it resolves', async () => {
    let resolveFetch: (response: Response) => void = () => undefined;
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const { I18nProvider, useAioStageCatalogBuild, useAioPipelineStore } =
      await importCatalogBuildModules();
    const wrapper = ({ children }: { children: ReactNode }): ReactNode => (
      <I18nProvider>{children}</I18nProvider>
    );
    const args: Parameters<typeof useAioStageCatalogBuild>[0] = {
      customOcrStageOptions: [],
      customTranslationStageOptions: [],
      modelEntries: {},
    };
    const first = renderHook(() => useAioStageCatalogBuild(args), { wrapper });
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
    first.unmount();
    resolveFetch(
      fetchResponse({
        models: [{ key: 'deepl', implemented: true, available: true }],
      }),
    );
    await Promise.resolve();

    renderHook(() => useAioStageCatalogBuild(args), { wrapper });
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
    expect(
      useAioPipelineStore.getState().aioTranslationServiceAvailability,
    ).toEqual({});
  });

  it('re-fetches on the same mount once the mini-backend runtime becomes ready', async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new Error('sidecar still booting'))
      .mockResolvedValueOnce(
        fetchResponse({
          models: [{ key: 'deepl', implemented: true, available: true }],
        }),
      );
    vi.stubGlobal('fetch', fetchMock);

    const makeRuntime = (
      status: DesktopMiniBackendRuntimeState['status'],
    ): DesktopMiniBackendRuntimeState => ({
      status,
      statusMessage: null,
      requestedProfile: 'cpu',
      activeProfile: 'cpu',
      source: 'downloaded-runtime',
      runtimeArtifactsUrl: null,
      runtimeManifestUrl: null,
      runtimeArchiveUrl: null,
      installDir: null,
      downloadCacheDir: null,
      version: '1.0.0',
      lastError: null,
      attempt: 1,
      maxAttempts: 3,
      exitCode: null,
      lastStderr: null,
      crashLogPath: null,
      progress: null,
      updatedAt: null,
      gpuName: null,
      vramGb: null,
    });

    const { I18nProvider, useAioStageCatalogBuild, useAioPipelineStore } =
      await importCatalogBuildModules();
    useAioPipelineStore.setState({
      aioMiniBackendRuntimeState: makeRuntime('starting'),
    });

    const wrapper = ({ children }: { children: ReactNode }): ReactNode => (
      <I18nProvider>{children}</I18nProvider>
    );
    const args: Parameters<typeof useAioStageCatalogBuild>[0] = {
      customOcrStageOptions: [],
      customTranslationStageOptions: [],
      modelEntries: {},
    };
    renderHook(() => useAioStageCatalogBuild(args), { wrapper });

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
    expect(
      useAioPipelineStore.getState().aioTranslationServiceAvailability,
    ).toEqual({});

    act(() => {
      useAioPipelineStore.setState({
        aioMiniBackendRuntimeState: makeRuntime('ready'),
      });
    });

    await waitFor(() => {
      expect(
        useAioPipelineStore.getState().aioTranslationServiceAvailability.deepl_translate,
      ).toBe(true);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Once hydrated, subsequent runtime state churn must not re-fetch.
    act(() => {
      useAioPipelineStore.setState({
        aioMiniBackendRuntimeState: makeRuntime('starting'),
      });
    });
    act(() => {
      useAioPipelineStore.setState({
        aioMiniBackendRuntimeState: makeRuntime('ready'),
      });
    });
    await Promise.resolve();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
