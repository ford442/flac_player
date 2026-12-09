// Minimal AudioWorkletGlobalScope declarations for the processor modules in this
// folder (checked via // @ts-check). Neither lib.dom nor lib.webworker ships them.
// Included by tsconfig.worklet.json and tsconfig.test.json (tests import the
// processors); the page project excludes it.

// Already in lib.dom; the worklet project has WebWorker only. Interface merging keeps
// the two identical where both exist.
interface AudioWorkletNodeOptions {
  processorOptions?: any;
  numberOfInputs?: number;
  numberOfOutputs?: number;
  outputChannelCount?: number[];
}

declare class AudioWorkletProcessor {
  readonly port: MessagePort;
  constructor(options?: AudioWorkletNodeOptions);
}

declare function registerProcessor(
  name: string,
  processorCtor: new (options: AudioWorkletNodeOptions) => AudioWorkletProcessor
): void;

/** Global in AudioWorkletGlobalScope only — do not use from main-thread code. */
declare const sampleRate: number;

/** AudioContext time of the current render quantum (AudioWorkletGlobalScope only). */
declare const currentTime: number;
