import React, { useRef, useEffect, useState, useCallback } from 'react';
import { WebGPUVisualizer } from '../../visuals/webgpuVisualizer';
import { WebGL2Visualizer } from '../../visuals/webgl2/WebGL2Visualizer';
import { CanvasFallbackVisualizer } from '../../visuals/webglFallback';
import { buildFrameUniforms } from '../../visuals/visualSync';
import {
  getRendererLabel,
  readVisualizerPreference,
  resolveVisualizerBackend,
  subscribeVisualizerPreference,
  type RendererStatus,
} from '../../visuals/rendererSelection';
import { setCurrentVisualizer } from '../../visuals/webgl2/global';
import { cycleDebugMode } from '../../visuals/webgl2/debugModes';
import { debug } from '../../utils/debug';
import type { VisualizerBackend } from '../../visuals/types';
import {
  createVisualizerBootFailure,
  createVisualizerBootReady,
  probeWebGPU,
  type WebGPUProbeBreadcrumb,
} from '../../visuals/webgpuProbe';
import { bootWebGPUWithRecovery } from '../../visuals/webgpu/deviceLostRecovery';
import { buildWebGL2ContextAttributes } from '../../visuals/webgpu/canvasConfig';
import { PlaybackScrubber } from '../PlaybackScrubber';
import { useActions } from '../PlayerActionsContext';
import { UrlLoader } from '../UrlLoader';
import {
  selectIsLoading, selectIsPlaying, useAnalyser, usePlaybackEngine, useQueue, useSettings, useTransport,
} from '../../player/selectors';
import { Chassis } from './Chassis';
import { TopScreen } from './TopScreen';
import { BottomScreen } from './BottomScreen';
import { Knob } from './Knob';
import { Button } from './Button';
import { VolumeSlider } from './VolumeSlider';
import { useBeatDetection } from '../../hooks/useBeatDetection';
import { useLiveGpuSpectrum } from '../../hooks/useLiveGpuSpectrum';
import { ownsFile, useTrackMetadata } from '../../hooks/useTrackMetadata';
import { formatSpecBadges } from '../../utils/trackMetadataFormat';
import { amplitudesToAnalyserBytes, resolveSpectrumSource } from '../../visuals/spectrumSource';
import './ShaderGUI.layout.css';
import './ShaderGUI.overlays.css';

/**
 * The hardware-styled player. Transport, queue and volume come from the player
 * store; playback time is read from the engine clock inside the render loop, so
 * a clock tick never re-renders this component (#258).
 */
export interface ShaderGUIProps {
  onToggleFallback?: () => void;
  showFallbackToggle?: boolean;
  /** Offer the load-from-URL / demo playlist panel. */
  canLoadUrl?: boolean;
  /** Hide GPU visualizer; keep transport/queue controls (projectM-only mode). */
  controlsOnly?: boolean;
}

export const ShaderGUI: React.FC<ShaderGUIProps> = ({
  onToggleFallback,
  showFallbackToggle = false,
  canLoadUrl = false,
  controlsOnly = false,
}) => {
  const engine = usePlaybackEngine();
  const actions = useActions();
  const analyser = useAnalyser();
  const currentTrack = useTransport((t) => t.currentTrack);
  const currentFile = currentTrack?.file;
  const isPlaying = useTransport(selectIsPlaying);
  const isLoading = useTransport(selectIsLoading);
  const duration = useTransport((t) => t.duration);
  const queue = useQueue((q) => q.tracks);
  const queueCurrentIndex = useQueue((q) => q.currentIndex);
  const volume = useSettings((st) => st.volume);
  const muted = useSettings((st) => st.muted);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const trackMeta = useTrackMetadata(
    !controlsOnly && currentTrack
      ? {
          cacheKey: currentTrack.id || currentTrack.url,
          url: currentTrack.url,
          size: currentTrack.size,
          file: ownsFile(currentTrack.url, currentFile) ? currentFile : undefined,
        }
      : null
  );
  const trackAlbum = trackMeta.metadata?.tags.album;
  const trackYear = trackMeta.metadata?.tags.year;
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [showUrlLoader, setShowUrlLoader] = useState(false);
  const webgpuRef = useRef<WebGPUVisualizer | null>(null);
  const webgl2Ref = useRef<WebGL2Visualizer | null>(null);
  const canvas2dRef = useRef<CanvasFallbackVisualizer | null>(null);
  const animFrameRef = useRef<number>(0);
  const [probeFailure, setProbeFailure] = useState<WebGPUProbeBreadcrumb | null>(null);
  const [showDebugPanel, setShowDebugPanel] = useState(false);
  const [gpuStats, setGpuStats] = useState<ReturnType<WebGPUVisualizer['getRenderInfo']> & {
    gpuTimeMs: number | null;
  } | null>(null);
  // Start from the selected backend (not a hardcoded 'webgpu') so an opted-in renderer is
  // labeled before the first track creates an analyser.
  const [activeBackend, setActiveBackend] = useState<VisualizerBackend>(
    () => resolveVisualizerBackend(readVisualizerPreference()),
  );
  // True only while a visualizer of `activeBackend` is actually running.
  const [rendererReady, setRendererReady] = useState(false);
  const [preferenceEpoch, setPreferenceEpoch] = useState(0);
  const [canvasSessionKey, setCanvasSessionKey] = useState(
    () => resolveVisualizerBackend(readVisualizerPreference()),
  );

  const rsycrbRef = useRef(0.0);
  const fractalRef = useRef(0.0);
  const pulseRef = useRef(0.0);
  // prefers-reduced-motion: zero the pulse uniform (read per frame; media query listener keeps it fresh).
  const reducedMotionRef = useRef(false);
  useEffect(() => {
    const mq = typeof window !== 'undefined' && window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
    if (!mq) return;
    reducedMotionRef.current = mq.matches;
    const onChange = (e: MediaQueryListEvent) => { reducedMotionRef.current = e.matches; };
    mq.addEventListener?.('change', onChange);
    return () => mq.removeEventListener?.('change', onChange);
  }, []);

  const [modeNone, setModeNone] = useState(1);
  const [modeIR, setModeIR] = useState(0);
  const [stopFlash, setStopFlash] = useState(0);
  const [visualizerMode, setVisualizerMode] = useState<'gui' | '3D'>('gui');

  // GPU fft_spectrum drives spectrum uniforms + beat only once its golden is trusted;
  // analyser otherwise (and always under ?no_gpu_compute / ?analyser_fft=1).
  const [spectrumChoice] = useState(() => resolveSpectrumSource());
  const { stats: liveSpectrum, frameRef: gpuFrameRef } = useLiveGpuSpectrum(
    analyser,
    spectrumChoice.source === 'gpu' && !controlsOnly,
    analyser?.frequencyBinCount ?? 64,
  );
  const gpuSpectrumRef = useRef({
    seq: -1,
    smoothed: new Float32Array(0),
    bytes: new Uint8Array(0) as Uint8Array<ArrayBuffer>,
  });

  // 🎛 HUD: poll GPU pass timings while the panel is open (timestamp-query).
  useEffect(() => {
    if (!showDebugPanel) return undefined;
    const tick = () => {
      const vis = webgpuRef.current;
      setGpuStats(vis ? { ...vis.getRenderInfo(), gpuTimeMs: vis.getGpuTimeMs() } : null);
    };
    tick();
    const id = window.setInterval(tick, 500);
    return () => window.clearInterval(id);
  }, [showDebugPanel]);

  const { beatPhaseRef, spectrumRef, processFrame, processBytes } = useBeatDetection();
  const timeRef = useRef(0);

  // The init effect keys on whether an analyser exists, not on which one: a graph
  // rebuilt for another sample rate hands its new analyser to the live visualizer
  // (setAnalyser) and keeps the GPUDevice, pipelines and canvas (#259 W1).
  const analyserRef = useRef(analyser);
  analyserRef.current = analyser;
  const hasAnalyser = analyser !== null;
  useEffect(() => {
    webgpuRef.current?.setAnalyser(analyser);
    webgl2Ref.current?.setAnalyser(analyser);
    canvas2dRef.current?.setAnalyser(analyser);
  }, [analyser]);

  const destroyAllVisualizers = useCallback(() => {
    webgpuRef.current?.destroy();
    webgpuRef.current = null;
    webgl2Ref.current?.destroy();
    webgl2Ref.current = null;
    canvas2dRef.current?.destroy();
    canvas2dRef.current = null;
    setCurrentVisualizer(null);
    setRendererReady(false);
  }, []);

  const initVisualizer = useCallback(async (
    node: HTMLCanvasElement,
    audioAnalyser: AnalyserNode,
    cancelled: () => boolean,
  ) => {
    setProbeFailure(null);
    const requestedVisualizer = readVisualizerPreference();
    const requiredBackend = resolveVisualizerBackend(requestedVisualizer);
    setActiveBackend(requiredBackend);

    if (requiredBackend === 'webgl2') {
      const visualizer = new WebGL2Visualizer(node);
      if (!visualizer.initialize(audioAnalyser)) {
        visualizer.destroy();
        if (cancelled()) return;
        setCurrentVisualizer(null);
        setProbeFailure(createVisualizerBootFailure(
          'webgl2-context-failed',
          'canvas.getContext("webgl2") returned null or shader compile failed',
          'webgl2',
          buildWebGL2ContextAttributes(),
        ));
        return;
      }
      if (cancelled()) {
        visualizer.destroy();
        return;
      }
      webgl2Ref.current = visualizer;
      createVisualizerBootReady('webgl2', visualizer.getContextAttributes());
      setProbeFailure(null);
      setRendererReady(true);
      setCurrentVisualizer({
        backend: 'webgl2',
        readPixels: () => visualizer.readPixels(),
        getCanvas: () => node,
        setDebugMode: (mode) => visualizer.setDebugMode(mode),
        getDebugMode: () => visualizer.getDebugMode(),
        resize: () => visualizer.resize(),
      });
      return;
    }

    if (requiredBackend === 'canvas2d') {
      try {
        const visualizer = new CanvasFallbackVisualizer(node);
        visualizer.initialize(audioAnalyser);
        if (cancelled()) {
          visualizer.destroy();
          return;
        }
        canvas2dRef.current = visualizer;
        setProbeFailure(null);
        setRendererReady(true);
        setCurrentVisualizer({
          backend: 'canvas2d',
          readPixels: () => null,
          getCanvas: () => node,
          setDebugMode: (mode) => visualizer.setDebugMode(mode),
          getDebugMode: () => visualizer.getDebugMode(),
          resize: () => visualizer.resize(),
        });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        if (cancelled()) return;
        setCurrentVisualizer(null);
        setProbeFailure(createVisualizerBootFailure('canvas2d-context-failed', msg, 'canvas2d'));
      }
      return;
    }

    await bootWebGPUWithRecovery({
      probe: () => probeWebGPU(node, { requestedVisualizer }),
      createVisualizer: () => new WebGPUVisualizer(node),
      getAnalyser: () => analyserRef.current,
      cancelled,
      onReady: (visualizer) => {
        webgpuRef.current = visualizer;
        // The analyser may have been replaced while the pipelines compiled.
        visualizer.setAnalyser(analyserRef.current);
        setProbeFailure(null);
        setRendererReady(true);
        setCurrentVisualizer({
          backend: requiredBackend,
          readPixels: () => null,
          getCanvas: () => node,
          setDebugMode: (mode) => visualizer.setDebugMode(mode),
          getDebugMode: () => visualizer.getDebugMode(),
          resize: () => visualizer.resize(),
          getGpuDevice: () => visualizer.getDevice(),
        });
      },
      onLost: (visualizer) => {
        if (webgpuRef.current === visualizer) webgpuRef.current = null;
        setCurrentVisualizer(null);
        setRendererReady(false);
      },
      onFatal: (breadcrumb) => {
        webgpuRef.current = null;
        setCurrentVisualizer(null);
        setProbeFailure(breadcrumb);
      },
    });
  }, []);

  useEffect(() => subscribeVisualizerPreference(() => {
    const selected = resolveVisualizerBackend(readVisualizerPreference());
    setCanvasSessionKey(selected);
    setActiveBackend(selected);
    setPreferenceEpoch((n) => n + 1);
  }), []);

  // Title and badge describe the renderer actually in use, never an assumed WebGPU.
  const rendererStatus: RendererStatus = probeFailure ? 'failed' : rendererReady ? 'ready' : 'pending';
  const rendererLabel = getRendererLabel(activeBackend, rendererStatus);
  useEffect(() => {
    if (controlsOnly) return undefined;
    const original = document.title;
    return () => { document.title = original; };
  }, [controlsOnly]);
  useEffect(() => {
    if (!controlsOnly) document.title = rendererLabel.title;
  }, [controlsOnly, rendererLabel.title]);

  // Default is fail-closed WebGPU. WebGL2 / Canvas2D only when the user opted in.
  useEffect(() => {
    let cancelled = false;
    const isCancelled = () => cancelled;

    const init = async () => {
      const audioAnalyser = analyserRef.current;
      if (!canvasRef.current || !hasAnalyser || !audioAnalyser || controlsOnly) return;

      destroyAllVisualizers();
      await initVisualizer(canvasRef.current, audioAnalyser, isCancelled);
    };

    init().catch((err: unknown) => console.error('[ShaderGUI] visualizer init failed', err));

    return () => {
      cancelled = true;
      destroyAllVisualizers();
    };
  }, [hasAnalyser, controlsOnly, destroyAllVisualizers, initVisualizer, preferenceEpoch]);

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (!e.altKey || e.key.toLowerCase() !== 'd') return;
      const handle = webgpuRef.current ?? webgl2Ref.current;
      if (!handle) return;

      e.preventDefault();
      const next = cycleDebugMode(handle.getDebugMode());
      handle.setDebugMode(next);
      debug.log(`${activeBackend}:debug`, `mode: ${next}`);
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [activeBackend]);

  // Animation loop — shared uniform/audio path for GPU backends
  // Everything the loop reads that React owns, refreshed each render. The loop is
  // started once and never restarted by a prop or clock change (#258 bug 9).
  const frameInputsRef = useRef({ analyser, isPlaying, duration, volume, modeNone, modeIR, visualizerMode });
  frameInputsRef.current = { analyser, isPlaying, duration, volume, modeNone, modeIR, visualizerMode };
  const analyserBytesRef = useRef<Uint8Array<ArrayBuffer>>(new Uint8Array(0));

  useEffect(() => {
    let last: number | null = null;
    const loop = (now: number) => {
      const { analyser, isPlaying, duration, volume, modeNone, modeIR, visualizerMode } = frameInputsRef.current;
      // Real frame time, clamped so a background tab does not jump the animation.
      timeRef.current += last === null ? 0 : Math.min(Math.max((now - last) / 1000, 0), 0.1);
      last = now;
      // One spectrum read per frame feeds both beat detection and the audio bars.
      let freqData: Uint8Array<ArrayBuffer> | null = null;
      const gpuFrame = gpuFrameRef.current;
      if (analyser && gpuFrame?.trusted && gpuFrame.spectrum.length > 0) {
        const gpu = gpuSpectrumRef.current;
        if (gpu.bytes.length !== gpuFrame.spectrum.length) {
          gpu.smoothed = new Float32Array(gpuFrame.spectrum.length);
          gpu.bytes = new Uint8Array(gpuFrame.spectrum.length);
        }
        if (gpu.seq !== gpuFrame.seq) {
          gpu.seq = gpuFrame.seq;
          amplitudesToAnalyserBytes(gpuFrame.spectrum, analyser, gpu.smoothed, gpu.bytes);
          processBytes(gpu.bytes, analyser.context.sampleRate);
        } else {
          processBytes(null); // GPU runs at METER_HZ: hold bands between results
        }
        freqData = gpu.bytes;
      } else if (analyser) {
        if (analyserBytesRef.current.length !== analyser.frequencyBinCount) {
          analyserBytesRef.current = new Uint8Array(analyser.frequencyBinCount);
        }
        freqData = analyserBytesRef.current;
        analyser.getByteFrequencyData(freqData);
        processBytes(freqData, analyser.context.sampleRate);
      } else {
        processFrame(null);
      }

      const canvas = canvasRef.current;
      const frameUniforms = buildFrameUniforms({
        canvasWidth: canvas?.width || 640,
        canvasHeight: canvas?.height || 160,
        time: timeRef.current,
        beatPhase: beatPhaseRef.current,
        rsycrb: rsycrbRef.current,
        fractal: fractalRef.current,
        pulse: reducedMotionRef.current ? 0 : pulseRef.current,
        spectrum: spectrumRef.current,
        modeNone,
        modeIR,
        isPlaying,
        currentTime: engine.clock.now(),
        duration,
        volume,
      });

      if (freqData) {
        const webgpu = webgpuRef.current;
        const webgl2 = webgl2Ref.current;
        const canvas2d = canvas2dRef.current;
        if (webgpu) {
          webgpu.setAudioData(freqData);
          if (visualizerMode === '3D') {
            webgpu.render();
          } else {
            webgpu.setUniforms(frameUniforms);
            webgpu.renderGUI();
          }
        } else if (webgl2) {
          webgl2.setAudioData(freqData);
          if (visualizerMode === '3D') {
            webgl2.setMode('3D');
            webgl2.render();
          } else {
            webgl2.setMode('flat');
            webgl2.setUniforms(frameUniforms);
            webgl2.renderGUI();
          }
        } else if (canvas2d) {
          canvas2d.setAudioData(freqData);
          canvas2d.render();
        }
      }

      animFrameRef.current = requestAnimationFrame(loop);
    };

    animFrameRef.current = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(animFrameRef.current);
  }, [engine, processFrame, processBytes, gpuFrameRef, beatPhaseRef, spectrumRef]);

  const { togglePlay, stop, previous, next, playQueueIndex, setVolume, toggleMute, addFiles, loadUrl, loadDemo } = actions;

  const handleStop = useCallback(() => {
    setStopFlash(1);
    setTimeout(() => setStopFlash(0), 300);
    stop();
  }, [stop]);

  const handleNone = useCallback(() => {
    setModeNone(prev => {
      const next = prev ? 0 : 1;
      if (next) setModeIR(0);
      return next;
    });
  }, []);

  const handleIR = useCallback(() => {
    setModeIR(prev => {
      const next = prev ? 0 : 1;
      if (next) setModeNone(0);
      return next;
    });
  }, []);

  const handleToggle3D = useCallback(() => {
    setVisualizerMode(prev => {
      const next = prev === 'gui' ? '3D' : 'gui';
      const mode = next === '3D' ? '3D' : 'flat';
      webgpuRef.current?.setMode(mode);
      webgl2Ref.current?.setMode(mode);
      return next;
    });
  }, []);

  const handleFileInput = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []).filter(
      f => f.name.endsWith('.flac') || f.name.endsWith('.wav') || f.name.endsWith('.mp3') || f.type.includes('audio')
    );
    if (files.length > 0) addFiles(files);
    e.target.value = '';
  }, [addFiles]);

  // Stable so TopScreen's ResizeObserver is not rebuilt on every render (#259 W6).
  const handleCanvasResize = useCallback(() => {
    webgpuRef.current?.resize();
    webgl2Ref.current?.resize();
    canvas2dRef.current?.resize();
  }, []);

  const handleOpenFiles = useCallback(() => {
    fileInputRef.current?.click();
  }, []);

  return (
    <div className="relative flex w-full flex-col items-center justify-center pt-14">
      {showFallbackToggle && onToggleFallback && (
        <button
          onClick={onToggleFallback}
          className="absolute top-4 right-4 px-4 py-2 bg-white/10 text-white rounded hover:bg-white/20 text-xs tracking-widest uppercase z-50"
        >
          Open Advanced Library
        </button>
      )}

      <button
        onClick={() => setShowDebugPanel((v) => !v)}
        className="absolute top-4 left-4 z-50 rounded-full border border-purple-500/40 bg-black/80 px-2 py-1 text-xs text-purple-300 hover:bg-black"
        title="Visualizer debug panel"
        aria-label="Toggle visualizer debug panel"
      >
        🎛
      </button>

      {showDebugPanel && (
        <div className="absolute top-12 left-4 z-50 max-w-xs rounded border border-purple-500/40 bg-black/90 p-3 font-mono text-xs text-purple-200">
          <div className="mb-2 font-bold text-purple-400">Visualizer Debug</div>
          <div className="text-[10px] text-gray-400">
            Required backend: <strong className="text-purple-200">{activeBackend}</strong>
            <br />
            DEBUG_VISUALIZER: <code>{window.DEBUG_VISUALIZER ?? 'unset'}</code>
            <br />
            {/* COOP/COEP precondition for SAB rings, the WASM engine and analysis tap (docs/DEPLOYMENT.md). */}
            crossOriginIsolated:{' '}
            <strong
              className={window.crossOriginIsolated ? 'text-green-300' : 'text-red-400'}
              data-testid="cross-origin-isolated"
            >
              {window.crossOriginIsolated ? 'yes' : 'no — SAB off, WASM engine unavailable'}
            </strong>
          </div>
          {gpuStats && (
            <div className="mt-2 text-[10px] text-gray-300" data-testid="gpu-pass-time">
              GPU pass:{' '}
              <strong className="text-green-300">
                {gpuStats.timestampQuery
                  ? (gpuStats.gpuTimeMs === null ? 'measuring…' : `${gpuStats.gpuTimeMs.toFixed(3)} ms`)
                  : 'n/a (no timestamp-query)'}
              </strong>
              <br />
              Shader: {gpuStats.f16 ? 'f16 glow' : 'f32'}
              {' · '}Color: {gpuStats.display.colorSpace}
              {gpuStats.display.toneMapping ? ` · HDR ${gpuStats.display.toneMapping}` : ''}
            </div>
          )}
          <div className="mt-1 text-[10px] text-gray-300" data-testid="spectrum-source">
            Spectrum:{' '}
            <strong className="text-green-300">
              {liveSpectrum?.trusted ? 'GPU fft_spectrum' : 'AnalyserNode'}
            </strong>
            {' '}({spectrumChoice.reason}
            {spectrumChoice.source === 'gpu' && !liveSpectrum?.trusted ? ', golden warming up' : ''})
          </div>
          {liveSpectrum && (
            <div className="mt-1 text-[10px] text-gray-300">
              Live FFT: {liveSpectrum.backend} · N={liveSpectrum.fftSize}
              {' · '}{liveSpectrum.elapsedMs.toFixed(2)} ms
              <br />
              PCM: {liveSpectrum.source === 'analyser' ? 'analyser' : `${liveSpectrum.source} ring`}
              {' · '}Δ{liveSpectrum.golden ?? ''}golden{' '}
              {liveSpectrum.goldenMaxDiff === null ? '—' : liveSpectrum.goldenMaxDiff.toExponential(1)}
            </div>
          )}
          <div className="mt-2 text-[10px] text-gray-400">
            Handle: <code>window.currentVisualizer</code>
            {' · '}Chores: <code>window.__gpuChores</code>
          </div>
          <pre className="mt-2 max-h-52 overflow-auto whitespace-pre-wrap text-[9px] text-cyan-200">
            {JSON.stringify({
              probe: probeFailure ?? window.webgpuProbe ?? null,
              chores: window.__gpuChores?.last ?? null,
            }, null, 2)}
          </pre>
        </div>
      )}

      <Chassis>
      <div className={`shader-gui-layout${controlsOnly ? ' shader-gui-layout--controls-only' : ''}`}>
        {!controlsOnly && (
        <>
        <div className="shader-gui-top-left">
          <TopScreen
            canvasRef={canvasRef}
            canvasSessionKey={canvasSessionKey}
            artist={currentTrack?.author}
            title={currentTrack?.title || currentTrack?.name}
            album={trackAlbum ? (trackYear ? `${trackAlbum} (${trackYear})` : trackAlbum) : undefined}
            artworkUrl={trackMeta.artworkUrl ?? currentTrack?.cover_url ?? null}
            specs={formatSpecBadges(trackMeta.metadata?.specs)}
            activeBackend={activeBackend}
            rendererBadge={rendererLabel.badge}
            probeFailure={probeFailure}
            onCanvasResize={handleCanvasResize}
            onCanvasDoubleClick={handleToggle3D}
            isLoading={isLoading}
          />
          <PlaybackScrubber />
        </div>

        <div className="shader-gui-top-right">
          <div className="shader-gui-knobs">
            <Knob
              label="RSYCRB"
              initialValue={0}
              onChange={(v) => { rsycrbRef.current = v; }}
            />
            <Knob
              label="FRACTAL"
              initialValue={0}
              onChange={(v) => { fractalRef.current = v; }}
            />
            <Knob
              label="PULSE"
              initialValue={0}
              onChange={(v) => { pulseRef.current = v; }}
            />
          </div>

          <div className="shader-gui-buttons">
            <Button type="prev" active={false} onClick={previous} />
            <Button type="none" active={modeNone === 1} onClick={handleNone} />
            <Button type="ir" active={modeIR === 1} onClick={handleIR} />
            <Button type="stop" active={stopFlash > 0} onClick={handleStop} />
            <Button type="play" active={isPlaying} onClick={togglePlay} />
            <Button type="next" active={false} onClick={next} />
          </div>

          {canLoadUrl && (
            <div className="shader-url-wrap">
              <button
                onClick={() => setShowUrlLoader(v => !v)}
                className="shader-button"
                title="Load from URL / demo playlist"
                aria-label="Load from URL"
                aria-expanded={showUrlLoader}
              >
                <span className="button-icon">🔗</span>
              </button>
              {showUrlLoader && (
                <div className="shader-url-panel">
                  <UrlLoader
                    onLoadUrl={(url) => {
                      const err = loadUrl(url);
                      if (!err) setShowUrlLoader(false);
                      return err;
                    }}
                    onLoadDemo={() => { loadDemo(); setShowUrlLoader(false); }}
                  />
                </div>
              )}
            </div>
          )}

          <button
            onClick={handleOpenFiles}
            className="shader-button"
            title="Open local audio files"
            aria-label="Open Files"
          >
            <span className="button-icon">📂</span>
          </button>
        </div>
        </>
        )}

        <div className="shader-gui-bottom-left">
          <BottomScreen
            tracks={queue}
            currentIndex={queueCurrentIndex}
            onTrackClick={playQueueIndex}
            isLoading={isLoading}
          />
        </div>

        <div className="shader-gui-volume-col">
          <VolumeSlider value={muted ? 0 : volume} onChange={setVolume} />
          <button
            onClick={toggleMute}
            className="shader-mute-btn"
            title={muted ? 'Unmute (M)' : 'Mute (M)'}
            aria-label={muted ? 'Unmute' : 'Mute'}
          >
            {muted ? '🔇' : '🔊'}
          </button>
        </div>
      </div>
    </Chassis>
    <input
      ref={fileInputRef}
      type="file"
      multiple
      accept=".flac,.wav,.mp3,audio/flac,audio/wav,audio/x-wav,audio/mpeg"
      onChange={handleFileInput}
      hidden
      aria-hidden="true"
    />
    </div>
  );
};

export default ShaderGUI;
