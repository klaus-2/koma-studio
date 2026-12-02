import { normalizeLoopbackEndpoint, pairWithKomaLocal } from './pairing';

const portInput = document.getElementById('port') as HTMLInputElement | null;
const tokenInput = document.getElementById('token') as HTMLInputElement | null;
const pairBtn = document.getElementById('pairBtn') as HTMLButtonElement | null;
const statusEl = document.getElementById('status');

pairBtn?.addEventListener('click', () => {
  const port = Number(portInput?.value ?? '8001');
  const sessionToken = tokenInput?.value ?? '';
  const endpoint = normalizeLoopbackEndpoint(port);
  void pairWithKomaLocal({ endpoint, sessionToken }).then((res) => {
    if (!statusEl) return;
    statusEl.textContent = res.ok
      ? `Paired (MCP: ${res.mcpEnabled ? 'ON' : 'OFF'})`
      : `Failed: ${res.error ?? 'error'}`;
  });
});
