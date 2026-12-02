import { useCallback, useState } from 'react';

const MCP_ENABLED_STORAGE_KEY = 'koma.mcpServer.enabled';

const readStoredMcpEnabled = (): boolean => {
  if (typeof window === 'undefined') return false;
  try {
    return window.localStorage.getItem(MCP_ENABLED_STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
};

export interface UseSettingsMcpServerReturn {
  readonly mcpEnabled: boolean;
  readonly mcpEndpoint: string;
  readonly toggleMcpEnabled: (enabled: boolean) => void;
}

export const useSettingsMcpServer = (): UseSettingsMcpServerReturn => {
  const [mcpEnabled, setMcpEnabled] = useState<boolean>(readStoredMcpEnabled);

  const toggleMcpEnabled = useCallback((nextEnabled: boolean) => {
    setMcpEnabled(nextEnabled);
    if (typeof window !== 'undefined') {
      try {
        window.localStorage.setItem(MCP_ENABLED_STORAGE_KEY, String(nextEnabled));
      } catch {
        return;
      }
    }
  }, []);

  return {
    mcpEnabled,
    mcpEndpoint: 'http://127.0.0.1:8001/mcp',
    toggleMcpEnabled,
  };
};
