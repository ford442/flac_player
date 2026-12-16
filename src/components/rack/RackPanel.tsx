import React, { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { getRackController, type RackController, type RackState } from '../../audio/rack/rackController';
import { formatAutoEq } from '../../audio/rack/autoEq';
import { logFrequencies, peqResponseDb } from '../../audio/rack/rackResponse';
import {
  CONVOLVER_BLOCK_FRAMES, CONVOLVER_MAX_GAIN_DB, CONVOLVER_MIN_GAIN_DB, CROSSFEED_MAX_FEED_DB, CROSSFEED_MAX_HZ, CROSSFEED_MIN_FEED_DB,
  CROSSFEED_MIN_HZ, CROSSFEED_PRESETS, defaultPeqBand, PEQ_BAND_TYPES, PEQ_MAX_BANDS, PEQ_MAX_GAIN_DB, PEQ_MAX_HZ,
  PEQ_MAX_PREAMP_DB, PEQ_MAX_Q, PEQ_MIN_HZ, PEQ_MIN_Q, peqTypeHasGain,
  type PeqBand, type PeqBandType, type RackModuleId, type RackPreset,
} from '../../audio/rack/rackPreset';

// Settings → DSP rack: the parametric EQ, crossfeed and convolver of src/engine/dsp_graph.h,
// their order and bypass, saved presets, the output device the preset is remembered for,
// and loudness-matched A/B. State lives in rackController.ts.

const MODULE_LABELS: Record<RackModuleId, string> = {
  peq: 'Parametric EQ',
  crossfeed: 'Crossfeed',
  convolver: 'Convolver',
};

const BAND_LABELS: Record<PeqBandType, string> = {
  peak: 'Peak',
  lowshelf: 'Low shelf',
  highshelf: 'High shelf',
  lowpass: 'Low-pass',
  highpass: 'High-pass',
  notch: 'Notch',
};

const fieldClass = 'px-2 py-1 bg-white/10 border border-white/20 rounded text-sm text-white disabled:opacity-50';
const buttonBase = 'px-2 py-1 rounded text-xs text-white disabled:opacity-40 disabled:cursor-not-allowed';
const buttonClass = `${buttonBase} bg-white/10 hover:bg-white/20`;
const pressedButtonClass = `${buttonBase} bg-purple-500/50 hover:bg-purple-500/60`;
const sectionLabel = 'text-xs font-semibold uppercase tracking-wider text-gray-400';

function setModuleEnabled(p: RackPreset, module: RackModuleId, enabled: boolean): RackPreset {
  switch (module) {
    case 'peq':
      return { ...p, peq: { ...p.peq, enabled } };
    case 'crossfeed':
      return { ...p, crossfeed: { ...p.crossfeed, enabled } };
    case 'convolver':
      return { ...p, convolver: { ...p.convolver, enabled } };
  }
}

function useRack(controller: RackController): RackState {
  useEffect(() => {
    void controller.start();
  }, [controller]);
  return useSyncExternalStore(controller.subscribe, controller.getState, controller.getState);
}

function formatDb(db: number): string {
  return `${db > 0 ? '+' : ''}${db.toFixed(1)} dB`;
}

/** A number box that commits on blur / Enter (typing "1000" never sends 1, 10, 100). */
const NumberField: React.FC<{
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  digits?: number;
  disabled?: boolean;
  onCommit: (value: number) => void;
  className?: string;
}> = ({ label, value, min, max, step = 0.1, digits = 2, disabled, onCommit, className }) => {
  const shown = Number(value.toFixed(digits)).toString();
  const [text, setText] = useState(shown);
  useEffect(() => setText(shown), [shown]);
  const commit = () => {
    const n = Number(text.replace(',', '.'));
    if (Number.isFinite(n)) onCommit(Math.min(max, Math.max(min, n)));
    else setText(shown);
  };
  return (
    <input
      type="number"
      aria-label={label}
      className={`${fieldClass} ${className ?? 'w-20'}`}
      value={text}
      min={min}
      max={max}
      step={step}
      disabled={disabled}
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') commit();
      }}
    />
  );
};

/** The parametric EQ's magnitude response (bands + pre-amp), 20 Hz – 20 kHz, ±15 dB. */
const PeqCurve: React.FC<{ preset: RackPreset; sampleRate: number }> = ({ preset, sampleRate }) => {
  const width = 320;
  const height = 96;
  const range = 15;
  const path = useMemo(() => {
    const freqs = logFrequencies(96);
    const db = peqResponseDb(preset.peq.bands, freqs, sampleRate);
    let d = '';
    freqs.forEach((_, i) => {
      const v = Math.max(-range, Math.min(range, db[i]! + preset.peq.preampDb));
      const x = (i / (freqs.length - 1)) * width;
      const y = height / 2 - (v / range) * (height / 2);
      d += `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`;
    });
    return d;
  }, [preset.peq.bands, preset.peq.preampDb, sampleRate]);
  const enabled = preset.peq.bands.filter((b) => b.enabled).length;
  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      className="w-full h-24 bg-black/30 rounded"
      role="img"
      aria-label={`Parametric EQ response, ${enabled} active band${enabled === 1 ? '' : 's'}, pre-amp ${formatDb(preset.peq.preampDb)}`}
    >
      {[-10, -5, 0, 5, 10].map((g) => {
        const y = height / 2 - (g / range) * (height / 2);
        return <line key={g} x1={0} x2={width} y1={y} y2={y} stroke="white" strokeOpacity={g === 0 ? 0.3 : 0.08} />;
      })}
      {[100, 1000, 10000].map((f) => {
        const x = (Math.log(f / 20) / Math.log(1000)) * width;
        return <line key={f} x1={x} x2={x} y1={0} y2={height} stroke="white" strokeOpacity={0.08} />;
      })}
      <path d={path} fill="none" stroke="currentColor" strokeWidth={2} className="text-purple-300" />
    </svg>
  );
};

const BandRow: React.FC<{
  band: PeqBand;
  index: number;
  disabled: boolean;
  onChange: (band: PeqBand) => void;
  onRemove: () => void;
}> = ({ band, index, disabled, onChange, onRemove }) => {
  const n = index + 1;
  return (
    <li className="flex flex-wrap items-center gap-2">
      <input
        type="checkbox"
        aria-label={`Band ${n} on`}
        checked={band.enabled}
        disabled={disabled}
        onChange={(e) => onChange({ ...band, enabled: e.target.checked })}
      />
      <select
        aria-label={`Band ${n} type`}
        className={fieldClass}
        value={band.type}
        disabled={disabled}
        onChange={(e) => onChange({ ...band, type: e.target.value as PeqBandType })}
      >
        {PEQ_BAND_TYPES.map((t) => <option key={t} value={t}>{BAND_LABELS[t]}</option>)}
      </select>
      <NumberField label={`Band ${n} frequency (Hz)`} value={band.frequency} min={PEQ_MIN_HZ} max={PEQ_MAX_HZ} step={1} digits={0}
        disabled={disabled} onCommit={(frequency) => onChange({ ...band, frequency })} />
      <span className="text-xs text-gray-500">Hz</span>
      <NumberField label={`Band ${n} Q`} value={band.q} min={PEQ_MIN_Q} max={PEQ_MAX_Q} step={0.01} className="w-16"
        disabled={disabled} onCommit={(q) => onChange({ ...band, q })} />
      <span className="text-xs text-gray-500">Q</span>
      {peqTypeHasGain(band.type) && (
        <>
          <NumberField label={`Band ${n} gain (dB)`} value={band.gainDb} min={-PEQ_MAX_GAIN_DB} max={PEQ_MAX_GAIN_DB} digits={1}
            className="w-16" disabled={disabled} onCommit={(gainDb) => onChange({ ...band, gainDb })} />
          <span className="text-xs text-gray-500">dB</span>
        </>
      )}
      <button type="button" className={buttonClass} aria-label={`Remove band ${n}`} disabled={disabled} onClick={onRemove}>
        ✕
      </button>
    </li>
  );
};

function describeAb(state: RackState): string {
  if (state.matching) return 'Measuring loudness…';
  if (!state.ab) return 'Rack on';
  const trim = state.trim?.trimDb ?? 0;
  return `Bypassed at ${formatDb(trim)} (loudness matched)`;
}

function describeIr(state: RackState): string | null {
  const { ir, status } = state;
  if (!ir.id) return null;
  switch (ir.status) {
    case 'waiting':
      return 'Loads when playback starts.';
    case 'preparing':
      return 'Preparing…';
    case 'failed':
      return ir.message ?? 'Could not load.';
    case 'loaded': {
      const rate = status.sampleRate ? `${(status.sampleRate / 1000).toFixed(1)} kHz` : '';
      const length = ir.seconds !== null ? `${ir.seconds.toFixed(2)} s` : '';
      return `Loaded: ${length} at ${rate}${ir.truncated ? ' — cut to the convolver’s length' : ''}.`;
    }
    default:
      return null;
  }
}

export interface RackPanelProps {
  /** The output device the preset is remembered for (from the output picker). */
  deviceLabel: string;
  controller?: RackController;
}

export const RackPanel: React.FC<RackPanelProps> = ({ deviceLabel, controller: given }) => {
  const controller = given ?? getRackController();
  const state = useRack(controller);
  const id = useId();
  const [presetName, setPresetName] = useState('');
  const [message, setMessage] = useState<string | null>(null);
  const autoEqInput = useRef<HTMLInputElement>(null);
  const irInput = useRef<HTMLInputElement>(null);
  const { preset, status } = state;
  const unavailable = status.state === 'unavailable';
  const sampleRate = status.sampleRate ?? 48000;

  const edit = (fn: (p: RackPreset) => RackPreset) => controller.update(fn);
  const setBand = (index: number, band: PeqBand) =>
    edit((p) => ({ ...p, peq: { ...p.peq, bands: p.peq.bands.map((b, i) => (i === index ? band : b)) } }));
  const move = (index: number, delta: number) =>
    edit((p) => {
      const order = [...p.order];
      const [m] = order.splice(index, 1);
      order.splice(index + delta, 0, m!);
      return { ...p, order };
    });
  const crossfeedPreset = CROSSFEED_PRESETS.find(
    (c) => c.cutHz === preset.crossfeed.cutHz && c.feedDb === preset.crossfeed.feedDb,
  )?.id ?? 'custom';

  const onAutoEq = async (file: File | undefined) => {
    if (!file) return;
    try {
      const skipped = controller.importAutoEq(await file.text());
      setMessage(skipped.length ? `Imported ${file.name}; skipped: ${skipped.join('; ')}` : `Imported ${file.name}.`);
    } catch (err) {
      setMessage(err instanceof Error ? err.message : String(err));
    }
  };
  const onIr = async (file: File | undefined) => {
    if (!file) return;
    setMessage(`Importing ${file.name}…`);
    try {
      const entry = await controller.importIr(file, file.name);
      setMessage(entry.truncatedFrames > 0 ? `Imported ${entry.name} (shortened: it was very long).` : `Imported ${entry.name}.`);
    } catch (err) {
      setMessage(`Could not import ${file.name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  const copyAutoEq = () => {
    void navigator.clipboard?.writeText(formatAutoEq(preset.peq.preampDb, preset.peq.bands))
      .then(() => setMessage('Parametric EQ copied as text.'), () => setMessage('Clipboard unavailable.'));
  };

  return (
    <section aria-labelledby={`${id}-title`} className="space-y-4" data-testid="rack-panel">
      <div className="flex items-baseline justify-between gap-2">
        <h3 id={`${id}-title`} className={sectionLabel}>DSP rack</h3>
        <span className="text-xs text-gray-400" data-testid="rack-device">
          Remembered for: {deviceLabel || 'System default output'}
        </span>
      </div>

      {unavailable && (
        <p role="status" className="text-xs text-amber-200 bg-amber-950/30 border border-amber-500/30 rounded-lg px-3 py-2" data-testid="rack-unavailable">
          Rack disabled: {status.reason}
        </p>
      )}
      {status.state === 'pending' && (
        <p className="text-xs text-gray-400">Changes apply when playback starts.</p>
      )}

      <fieldset disabled={unavailable} className="space-y-4">
        <legend className="sr-only">DSP rack settings</legend>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            className={state.ab ? pressedButtonClass : buttonClass}
            aria-pressed={state.ab}
            disabled={state.matching || status.state !== 'ready'}
            onClick={() => void controller.setAb(!state.ab)}
          >
            A/B bypass
          </button>
          <span className="text-xs text-gray-300" role="status" data-testid="rack-ab">{describeAb(state)}</span>
        </div>
        {state.error && <p role="alert" className="text-xs text-red-300">{state.error}</p>}

        <div className="space-y-2">
          <span className={sectionLabel}>Presets</span>
          <div className="flex flex-wrap items-center gap-2">
            <select
              aria-label="Saved preset"
              className={fieldClass}
              value={state.presetId ?? ''}
              onChange={(e) => {
                if (e.target.value) void controller.loadPreset(e.target.value);
              }}
            >
              <option value="">{state.presetId ? '—' : 'Unsaved'}</option>
              {state.presets.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
            <button type="button" className={buttonClass} disabled={!state.presetId}
              onClick={() => state.presetId && void controller.deletePreset(state.presetId)}>
              Delete
            </button>
            <button type="button" className={buttonClass} onClick={() => controller.reset()}>All off</button>
          </div>
          <form
            className="flex flex-wrap items-center gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              if (!presetName.trim()) return;
              void controller.savePreset(presetName).then(() => setPresetName(''));
            }}
          >
            <input
              aria-label="Preset name"
              className={`${fieldClass} flex-1 min-w-0`}
              placeholder="Preset name"
              value={presetName}
              onChange={(e) => setPresetName(e.target.value)}
            />
            <button type="submit" className={buttonClass} disabled={!presetName.trim()}>Save</button>
          </form>
        </div>

        <div className="space-y-2">
          <span className={sectionLabel}>Order</span>
          <ol className="space-y-1" aria-label="Module order">
            {preset.order.map((m, i) => {
              const enabled = m === 'peq' ? preset.peq.enabled : m === 'crossfeed' ? preset.crossfeed.enabled : preset.convolver.enabled;
              return (
                <li key={m} className="flex items-center gap-2 text-sm text-white">
                  <label className="flex items-center gap-2 flex-1">
                    <input
                      type="checkbox"
                      checked={enabled}
                      onChange={(e) => edit((p) => setModuleEnabled(p, m, e.target.checked))}
                    />
                    <span>{i + 1}. {MODULE_LABELS[m]}</span>
                  </label>
                  <button type="button" className={buttonClass} aria-label={`Move ${MODULE_LABELS[m]} earlier`}
                    disabled={i === 0} onClick={() => move(i, -1)}>↑</button>
                  <button type="button" className={buttonClass} aria-label={`Move ${MODULE_LABELS[m]} later`}
                    disabled={i === preset.order.length - 1} onClick={() => move(i, 1)}>↓</button>
                </li>
              );
            })}
          </ol>
          <p className="text-xs text-gray-500">The true-peak limiter always comes after the rack.</p>
        </div>

        <div className="space-y-2">
          <span className={sectionLabel}>Parametric EQ</span>
          <PeqCurve preset={preset} sampleRate={sampleRate} />
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs text-gray-400">Pre-amp</span>
            <NumberField label="Parametric EQ pre-amp (dB)" value={preset.peq.preampDb} min={-PEQ_MAX_PREAMP_DB} max={PEQ_MAX_PREAMP_DB}
              digits={1} onCommit={(preampDb) => edit((p) => ({ ...p, peq: { ...p.peq, preampDb } }))} />
            <span className="text-xs text-gray-500">dB</span>
          </div>
          <ol className="space-y-1" aria-label="Parametric EQ bands">
            {preset.peq.bands.map((band, i) => (
              <BandRow key={i} band={band} index={i} disabled={false}
                onChange={(b) => setBand(i, b)}
                onRemove={() => edit((p) => ({ ...p, peq: { ...p.peq, bands: p.peq.bands.filter((_, k) => k !== i) } }))} />
            ))}
          </ol>
          <div className="flex flex-wrap gap-2">
            <button type="button" className={buttonClass} disabled={preset.peq.bands.length >= PEQ_MAX_BANDS}
              onClick={() => edit((p) => ({ ...p, peq: { ...p.peq, enabled: true, bands: [...p.peq.bands, defaultPeqBand()] } }))}>
              Add band ({preset.peq.bands.length}/{PEQ_MAX_BANDS})
            </button>
            <button type="button" className={buttonClass} onClick={() => autoEqInput.current?.click()}>
              Import AutoEQ…
            </button>
            <input ref={autoEqInput} type="file" accept=".txt,text/plain" className="hidden" aria-label="AutoEQ ParametricEQ.txt file"
              onChange={(e) => {
                void onAutoEq(e.target.files?.[0]);
                e.target.value = '';
              }} />
            <button type="button" className={buttonClass} disabled={preset.peq.bands.length === 0} onClick={copyAutoEq}>
              Copy as text
            </button>
          </div>
        </div>

        <div className="space-y-2">
          <span className={sectionLabel}>Crossfeed (headphones)</span>
          <div className="flex flex-wrap items-center gap-2">
            <label htmlFor={`${id}-xf`} className="text-xs text-gray-400">Preset</label>
            <select
              id={`${id}-xf`}
              className={fieldClass}
              value={crossfeedPreset}
              onChange={(e) => {
                const c = CROSSFEED_PRESETS.find((x) => x.id === e.target.value);
                if (c) edit((p) => ({ ...p, crossfeed: { ...p.crossfeed, cutHz: c.cutHz, feedDb: c.feedDb } }));
              }}
            >
              {CROSSFEED_PRESETS.map((c) => <option key={c.id} value={c.id}>{c.label} ({c.cutHz} Hz, {c.feedDb} dB)</option>)}
              {crossfeedPreset === 'custom' && <option value="custom">Custom</option>}
            </select>
          </div>
          <label className="block text-xs text-gray-400">
            Cut frequency: {Math.round(preset.crossfeed.cutHz)} Hz
            <input type="range" className="w-full" min={CROSSFEED_MIN_HZ} max={CROSSFEED_MAX_HZ} step={10}
              value={preset.crossfeed.cutHz}
              onChange={(e) => edit((p) => ({ ...p, crossfeed: { ...p.crossfeed, cutHz: Number(e.target.value) } }))} />
          </label>
          <label className="block text-xs text-gray-400">
            Feed level: {preset.crossfeed.feedDb.toFixed(1)} dB
            <input type="range" className="w-full" min={CROSSFEED_MIN_FEED_DB} max={CROSSFEED_MAX_FEED_DB} step={0.5}
              value={preset.crossfeed.feedDb}
              onChange={(e) => edit((p) => ({ ...p, crossfeed: { ...p.crossfeed, feedDb: Number(e.target.value) } }))} />
          </label>
        </div>

        <div className="space-y-2">
          <span className={sectionLabel}>Convolver</span>
          <div className="flex flex-wrap items-center gap-2">
            <select
              aria-label="Impulse response"
              className={`${fieldClass} flex-1 min-w-0`}
              value={preset.convolver.irId ?? ''}
              onChange={(e) => edit((p) => ({ ...p, convolver: { ...p.convolver, irId: e.target.value || null } }))}
            >
              <option value="">No impulse response</option>
              {state.irs.map((ir) => (
                <option key={ir.id} value={ir.id}>
                  {ir.name} ({ir.channels} ch, {(ir.frames / ir.sampleRate).toFixed(2)} s, {(ir.sampleRate / 1000).toFixed(1)} kHz)
                </option>
              ))}
            </select>
            <button type="button" className={buttonClass} onClick={() => irInput.current?.click()}>Import WAV…</button>
            <input ref={irInput} type="file" accept=".wav,audio/wav,audio/x-wav,audio/wave" className="hidden" aria-label="Impulse response WAV file"
              onChange={(e) => {
                void onIr(e.target.files?.[0]);
                e.target.value = '';
              }} />
            <button type="button" className={buttonClass} disabled={!preset.convolver.irId}
              onClick={() => preset.convolver.irId && void controller.deleteIr(preset.convolver.irId)}>
              Delete IR
            </button>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs text-gray-400">Gain</span>
            <NumberField label="Convolver gain (dB)" value={preset.convolver.gainDb} min={CONVOLVER_MIN_GAIN_DB} max={CONVOLVER_MAX_GAIN_DB}
              digits={1} onCommit={(gainDb) => edit((p) => ({ ...p, convolver: { ...p.convolver, gainDb } }))} />
            <span className="text-xs text-gray-500">dB</span>
          </div>
          {describeIr(state) && <p className="text-xs text-gray-400" data-testid="rack-ir">{describeIr(state)}</p>}
          <p className="text-xs text-gray-500">
            {status.maxIrFrames > 0
              ? `Holds ${(status.maxIrFrames / sampleRate).toFixed(2)} s per channel at this rate; adds ${((CONVOLVER_BLOCK_FRAMES / sampleRate) * 1000).toFixed(1)} ms of latency while it runs.`
              : 'Mono or one channel per output channel; WAV (PCM or float).'}
          </p>
        </div>
      </fieldset>
      {message && <p role="status" className="text-xs text-gray-300">{message}</p>}
    </section>
  );
};
