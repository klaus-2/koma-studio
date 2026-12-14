export interface ErrorEventHost {
  ErrorEvent?: typeof ErrorEvent;
}

export class NodeErrorEvent extends Event implements ErrorEvent {
  readonly message: string;
  readonly filename: string;
  readonly lineno: number;
  readonly colno: number;
  readonly error: unknown;

  constructor(type: string, eventInitDict: ErrorEventInit = {}) {
    super(type, eventInitDict);
    this.message = eventInitDict.message ?? "";
    this.filename = eventInitDict.filename ?? "";
    this.lineno = eventInitDict.lineno ?? 0;
    this.colno = eventInitDict.colno ?? 0;
    this.error = eventInitDict.error ?? null;
  }
}

export function installErrorEventPolyfill(
  target: ErrorEventHost = globalThis,
): boolean {
  if (typeof target.ErrorEvent === "function") {
    return false;
  }
  Object.defineProperty(target, "ErrorEvent", {
    value: NodeErrorEvent,
    writable: true,
    enumerable: false,
    configurable: true,
  });
  return true;
}
