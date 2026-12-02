import {
  solvePoissonTileRedBlackSOR,
  type PoissonTileOutput,
} from './poissonHealingSolver';

export interface PoissonWorkerRequest {
  readonly requestId: number;
  readonly targetRgba: Uint8ClampedArray;
  readonly sourceRgba: Uint8ClampedArray;
  readonly mask: Uint8Array;
  readonly width: number;
  readonly height: number;
  readonly maxIterations?: number;
  readonly omega?: number;
  readonly cancelFlagBuffer?: SharedArrayBuffer;
}

export interface PoissonWorkerResponse {
  readonly requestId: number;
  readonly result: PoissonTileOutput;
}

const isCancelled = (
  view: Int32Array | null,
  localCancelled: boolean,
): boolean => localCancelled || (view !== null && Atomics.load(view, 0) !== 0);

let activeRequestId = 0;

self.onmessage = (event: MessageEvent<PoissonWorkerRequest>): void => {
  const payload = event.data;
  activeRequestId = payload.requestId;
  const cancelView = payload.cancelFlagBuffer
    ? new Int32Array(payload.cancelFlagBuffer)
    : null;

  const result = solvePoissonTileRedBlackSOR({
    targetRgba: payload.targetRgba,
    sourceRgba: payload.sourceRgba,
    mask: payload.mask,
    width: payload.width,
    height: payload.height,
    maxIterations: payload.maxIterations,
    omega: payload.omega,
    cancelToken: {
      get cancelled(): boolean {
        return isCancelled(cancelView, activeRequestId !== payload.requestId);
      },
    },
  });

  const response: PoissonWorkerResponse = {
    requestId: payload.requestId,
    result,
  };
  self.postMessage(response);
};
