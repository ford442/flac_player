import React, { useEffect, useRef, useState } from 'react';
import { addTap, formatBpm, MIN_TAPS, TAP_RESET_MS, tappedTempo } from '../../analysis/musical';

interface TapTempoProps {
  /** The tempo in use, if there is one. */
  bpm?: number;
  /** It was tapped (offers to go back to the measured one). */
  tapped?: boolean;
  /** Playback speed the listener hears while tapping. */
  playbackRate: () => number;
  /** A run of taps ended with a tempo; null: forget the tapped one. */
  onTempo: (bpm: number | null) => void;
}

/** Tap along to correct a track's tempo. Give it a `key` per track: a run belongs to one. */
export const TapTempo: React.FC<TapTempoProps> = ({ bpm, tapped, playbackRate, onTempo }) => {
  const [taps, setTaps] = useState<readonly number[]>([]);
  const tempo = tappedTempo(taps);
  const save = useRef(onTempo);
  save.current = onTempo;
  const rate = useRef(playbackRate);
  rate.current = playbackRate;

  // The run is over once the next tap would start a new one.
  useEffect(() => {
    if (taps.length === 0) return;
    const timer = setTimeout(() => {
      const measured = tappedTempo(taps);
      if (measured !== null) save.current(measured / rate.current());
      setTaps([]);
    }, TAP_RESET_MS);
    return () => clearTimeout(timer);
  }, [taps]);

  const status = taps.length === 0
    ? ''
    : tempo === null ? `Keep tapping (${taps.length} of ${MIN_TAPS})` : `Tapped ${formatBpm(tempo / playbackRate())} BPM`;

  return (
    <span className="inline-flex items-center gap-2">
      <button
        type="button"
        onClick={() => setTaps((prev) => addTap(prev, performance.now()))}
        className="px-2 py-1 text-xs bg-white/10 text-gray-300 rounded hover:bg-white/20 active:bg-purple-600 transition-colors"
        title="Tap along with the beat to set the tempo (kept on this device)"
      >
        Tap tempo
      </button>
      {tapped && taps.length === 0 && (
        <button
          type="button"
          onClick={() => onTempo(null)}
          className="text-xs text-gray-400 hover:text-white underline"
          title="Forget the tapped tempo and use the measured one"
        >
          Reset
        </button>
      )}
      <span role="status" className="text-xs text-purple-300">
        {status || (tapped && bpm ? 'tapped' : '')}
      </span>
    </span>
  );
};
