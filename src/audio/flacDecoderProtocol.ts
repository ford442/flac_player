// Messages between FlacDecoder (page) and src/workers/flacDecoderWorker.ts.
// Shared by both sides so neither reads `MessageEvent.data` as `any`.

/** Request ids come from the page; the worker echoes them back. */
export type FlacWorkerRequest =
  | { id: number; type: 'init' | 'reset' | 'flush'; data?: undefined }
  | { id: number; type: 'decode' | 'decodeChunk'; data?: { arrayBuffer?: ArrayBuffer } };

export type FlacWorkerReply =
  | { id: number; type: 'ready' }
  | { id: number; type: 'decoded' | 'chunkDecoded' | 'flushed'; result: unknown }
  | { id: number; type: 'error'; error?: string };
