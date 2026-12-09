export interface WorkerMessageTarget<TRequest, TResponse> {
  onmessage: ((event: MessageEvent<TRequest>) => void) | null;
  postMessage: (response: TResponse) => void;
}

export const resolveWorkerMessageTarget = <TRequest, TResponse>(
  scope: unknown,
): WorkerMessageTarget<TRequest, TResponse> => {
  if (typeof scope !== "object" || scope === null || !("postMessage" in scope) || !("onmessage" in scope)) {
    throw new Error("worker scope is unavailable");
  }
  if (typeof scope.postMessage !== "function") {
    throw new Error("worker scope has no postMessage");
  }
  return scope as WorkerMessageTarget<TRequest, TResponse>;
};
