import {
  normalizeLoopbackEndpoint,
  pairWithKomaLocal,
  sendPagesToKomaWorkspace,
} from './pairing';

interface ExtensionMessage {
  readonly type: 'PAIR' | 'SEND_PAGES';
  readonly port?: number;
  readonly sessionToken?: string;
  readonly imageUrls?: readonly string[];
}

interface ChromeRuntimeApi {
  readonly onMessage: {
    addListener(
      cb: (
        message: ExtensionMessage,
        sender: unknown,
        sendResponse: (resp: unknown) => void,
      ) => boolean | void,
    ): void;
  };
}

const chromeApi = (globalThis as { chrome?: { runtime?: ChromeRuntimeApi } }).chrome;

chromeApi?.runtime?.onMessage.addListener((message, _sender, sendResponse) => {
  const endpoint = normalizeLoopbackEndpoint(message.port ?? 8001);
  const token = message.sessionToken ?? '';

  if (message.type === 'PAIR') {
    void pairWithKomaLocal({ endpoint, sessionToken: token }).then(sendResponse);
    return true;
  }

  if (message.type === 'SEND_PAGES') {
    void sendPagesToKomaWorkspace(
      { endpoint, sessionToken: token },
      message.imageUrls ?? [],
    ).then(sendResponse);
    return true;
  }

  return false;
});
