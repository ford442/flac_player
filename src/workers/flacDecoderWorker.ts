// src/workers/flacDecoderWorker.ts
// Web Worker that wraps the WASM FLAC decoder.
// Supports both full-file decode (decodeFile) and chunked/streaming decode.
import { FLACDecoder } from '@wasm-audio-decoders/flac';
import type { FlacWorkerReply, FlacWorkerRequest } from '../audio/flacDecoderProtocol';

let decoder: FLACDecoder | null = null;

function interleave(decoded: {
  sampleRate: number;
  channelData: Float32Array[];
  samplesDecoded: number;
  bitDepth: number;
  errors?: unknown[];
}) {
  const { sampleRate, channelData, samplesDecoded, bitDepth } = decoded;
  const channels = channelData.length;
  const duration = sampleRate > 0 ? samplesDecoded / sampleRate : 0;

  const interleaved = new Float32Array(samplesDecoded * channels);
  for (let ch = 0; ch < channels; ch++) {
    const channelSamples = channelData[ch]!;
    for (let i = 0; i < samplesDecoded; i++) {
      interleaved[i * channels + ch] = channelSamples[i]!;
    }
  }

  return {
    sampleRate,
    channels,
    interleavedBuffer: interleaved,
    duration,
    bitDepth,
    samplesDecoded,
    // libFLAC frame errors (LOST_SYNC, BAD_HEADER, ...). Non-zero means the
    // output is missing frames; audioDecoder.ts falls back to native decode.
    errors: decoded.errors?.length ?? 0,
  };
}

function reply(message: FlacWorkerReply, transfer: Transferable[] = []): void {
  self.postMessage(message, transfer);
}

self.onmessage = async (e: MessageEvent<FlacWorkerRequest>) => {
  const { id, type, data } = e.data;

  try {
    if (type === 'init') {
      decoder = new FLACDecoder();
      await decoder.ready;
      reply({ id, type: 'ready' });
      return;
    }

    if (type === 'reset') {
      if (decoder) {
        decoder.free();
      }
      decoder = new FLACDecoder();
      await decoder.ready;
      reply({ id, type: 'ready' });
      return;
    }

    if (type === 'decode' && data?.arrayBuffer) {
      if (!decoder) throw new Error('Decoder not initialized');

      const uint8Data = new Uint8Array(data.arrayBuffer);
      const decoded = await decoder.decodeFile(uint8Data);
      const result = interleave(decoded);

      reply({ id, type: 'decoded', result }, [result.interleavedBuffer.buffer]);
      return;
    }

    if (type === 'decodeChunk' && data?.arrayBuffer) {
      if (!decoder) throw new Error('Decoder not initialized');

      const uint8Data = new Uint8Array(data.arrayBuffer);
      const decoded = await decoder.decode(uint8Data);

      if (decoded.samplesDecoded === 0 && !decoded.errors?.length) {
        // No frames decoded yet (e.g. still parsing headers). Errored chunks
        // are reported even with 0 samples so the caller can fall back.
        reply({ id, type: 'chunkDecoded', result: null });
        return;
      }

      const result = interleave(decoded);
      reply({ id, type: 'chunkDecoded', result }, [result.interleavedBuffer.buffer]);
      return;
    }

    if (type === 'flush') {
      if (!decoder) throw new Error('Decoder not initialized');

      const decoded = await decoder.flush();

      if (decoded.samplesDecoded === 0 && !decoded.errors?.length) {
        reply({ id, type: 'flushed', result: null });
        return;
      }

      const result = interleave(decoded);
      reply({ id, type: 'flushed', result }, [result.interleavedBuffer.buffer]);
      return;
    }
  } catch (err) {
    reply({ id, type: 'error', error: err instanceof Error ? err.message : String(err) });
  }
};

export {};
