import React, { useState, useEffect, useCallback } from 'react';
import {
  getCacheSizeBytes,
  onCacheEviction,
  MAX_CACHE_BYTES,
  type EvictionEvent,
} from '../storage/trackCache';
import { canUseBackgroundDownloads } from '../sw/serviceWorkerClient';
import { readStorageStatus, requestPersistentStorage, type StorageStatus } from '../catalog/storagePersistence';

// Settings-tab panels; split from OfflineCache.tsx so library rows (OfflineBadge) do not
// pull them into the entry chunk.

// ─── Cache stats panel ───────────────────────────────────────────────────────

interface CacheStatsPanelProps {
  onClearAll: () => void;
  /** Optional toast when LRU eviction frees space. */
  onEviction?: (event: EvictionEvent) => void;
}

function formatBytes(bytes: number): string {
  if (bytes === 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(1024));
  return `${(bytes / Math.pow(1024, i)).toFixed(1)} ${units[i]}`;
}

export const CacheStatsPanel: React.FC<CacheStatsPanelProps> = ({ onClearAll, onEviction }) => {
  const [sizeBytes, setSizeBytes] = useState(0);
  const [evictionNote, setEvictionNote] = useState<string | null>(null);

  const refresh = useCallback(() => setSizeBytes(getCacheSizeBytes()), []);

  useEffect(() => {
    refresh();
    const id = setInterval(refresh, 10_000);
    return () => clearInterval(id);
  }, [refresh]);

  useEffect(() => {
    return onCacheEviction((event) => {
      refresh();
      onEviction?.(event);
      const count = event.evictedUrls.length;
      setEvictionNote(
        `Freed ${formatBytes(event.freedBytes)} — removed ${count} oldest track${count === 1 ? '' : 's'} to stay under ${formatBytes(MAX_CACHE_BYTES)}`
      );
    });
  }, [refresh, onEviction]);

  const usagePct = Math.min(100, Math.round((sizeBytes / MAX_CACHE_BYTES) * 100));

  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between text-xs text-gray-400">
        <span>Offline cache: {formatBytes(sizeBytes)} / {formatBytes(MAX_CACHE_BYTES)}</span>
        {sizeBytes > 0 && (
          <button
            onClick={() => { onClearAll(); setSizeBytes(0); setEvictionNote(null); }}
            className="text-red-400 hover:text-red-300 transition-colors"
          >
            Clear all
          </button>
        )}
      </div>
      <div
        className="h-1 rounded-full bg-white/10 overflow-hidden"
        role="progressbar"
        aria-valuenow={usagePct}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-label="Offline cache usage"
      >
        <div
          className={`h-full transition-all ${usagePct >= 90 ? 'bg-amber-400' : 'bg-cyan-400'}`}
          style={{ width: `${usagePct}%` }}
        />
      </div>
      {evictionNote && (
        <p className="text-xs text-amber-300/90" role="status">
          {evictionNote}
        </p>
      )}
      {canUseBackgroundDownloads() && (
        <p className="text-xs text-gray-400">Background downloads enabled via service worker</p>
      )}
    </div>
  );
};

// ─── Browser storage (catalog + audio) ──────────────────────────────────────

/** Origin-wide usage and quota, and whether the browser may evict it under pressure. */
export const StorageStatusPanel: React.FC = () => {
  const [status, setStatus] = useState<StorageStatus | null>(null);
  const [asking, setAsking] = useState(false);

  const refresh = useCallback(() => {
    readStorageStatus().then(setStatus).catch(() => setStatus({}));
  }, []);
  useEffect(refresh, [refresh]);

  const keep = useCallback(async () => {
    setAsking(true);
    await requestPersistentStorage();
    setAsking(false);
    refresh();
  }, [refresh]);

  if (!status) return null;
  const { usage, quota, persisted } = status;
  return (
    <div className="space-y-1 text-xs text-gray-400" data-testid="storage-status">
      {usage !== undefined && quota !== undefined && (
        <p>Browser storage: {formatBytes(usage)} used of {formatBytes(quota)} available</p>
      )}
      {persisted === true && <p className="text-green-400">Library and downloads are kept when storage runs low</p>}
      {persisted === false && (
        <div className="flex items-center justify-between gap-2">
          <span>The browser may clear the library and downloads when storage runs low</span>
          <button
            type="button"
            onClick={() => void keep()}
            disabled={asking}
            className="shrink-0 rounded-md bg-white/10 px-2 py-1 text-gray-200 hover:bg-white/20 disabled:opacity-50"
          >
            Keep offline data
          </button>
        </div>
      )}
    </div>
  );
};
