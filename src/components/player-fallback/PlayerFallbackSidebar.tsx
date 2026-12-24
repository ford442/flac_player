import React, { Suspense, lazy, useId } from 'react';
import { CAMELOT_KEYS } from '../../analysis/musical';
import type { MixFilter } from '../../catalog/libraryQuery';
import type { SortBy, TagInfo } from '../../types/library';
import { FileDropZone } from '../FileDropZone';
import type { StorageSourceFilter } from '../../hooks/useLibraryState';
import { UrlLoader } from '../UrlLoader';
import { FAST_STORAGE_HOST } from '../../utils/audioUtils';
import { useActions } from '../PlayerActionsContext';
import { useQueue } from '../../player/selectors';
import { ViewTab } from './types';

// Folder scanning (Dexie rows, File System Access) is only needed once the panel is used.
const LocalFoldersPanel = lazy(() => import(/* webpackChunkName: "local-folders" */ '../library/LocalFoldersPanel').then((m) => ({ default: m.LocalFoldersPanel })));

export interface PlayerFallbackSidebarProps {
  activeTab: ViewTab;
  setActiveTab: (t: ViewTab) => void;
  libraryCount: number;
  playlistCount: number;
  minRating: number;
  setMinRating: (r: number) => void;
  untaggedOnly: boolean;
  setUntaggedOnly: (v: boolean) => void;
  mixFilter: MixFilter;
  setMixFilter: (patch: Partial<MixFilter>) => void;
  sortBy: SortBy;
  setSortBy: (s: SortBy) => void;
  storageSourceFilter: StorageSourceFilter;
  setStorageSourceFilter: (f: StorageSourceFilter) => void;
  fastMirrorCount: number;
  localCount: number;
  generationModelFilter: string;
  setGenerationModelFilter: (v: string) => void;
  generationModels: string[];
  allTags: TagInfo[];
  selectedTags: string[];
  setSelectedTags: React.Dispatch<React.SetStateAction<string[]>>;
}

/** 0 is "any" and shows as an empty field. */
const BpmInput: React.FC<{ label: string; placeholder: string; value: number; onChange: (bpm: number) => void }> = ({ label, placeholder, value, onChange }) => (
  <input type="number" inputMode="numeric" min={0} max={300} step={1} aria-label={label} placeholder={placeholder}
    value={value || ''} onChange={(e) => onChange(Math.max(0, Number(e.target.value) || 0))}
    className="w-full min-w-0 px-3 py-2 bg-white/10 border border-white/20 rounded-lg text-sm" />
);

export const PlayerFallbackSidebar: React.FC<PlayerFallbackSidebarProps> = ({
  activeTab, setActiveTab, libraryCount, playlistCount,
  minRating, setMinRating, untaggedOnly, setUntaggedOnly, mixFilter, setMixFilter,
  sortBy, setSortBy, storageSourceFilter, setStorageSourceFilter, fastMirrorCount, localCount,
  generationModelFilter, setGenerationModelFilter, generationModels,
  allTags, selectedTags, setSelectedTags,
}) => {
  const id = useId();
  const queueCount = useQueue((q) => q.tracks.length);
  const { addFiles, loadUrl, loadDemo } = useActions();
  return (
    <aside className="w-64 shrink-0 border-r border-white/10 bg-surface-sunken flex flex-col overflow-y-auto">
      <nav className="p-4 space-y-1">
        {[
          { id: 'library',     label: '📚 Library',    count: libraryCount },
          { id: 'now-playing', label: '▶️ Now Playing' },
          { id: 'queue',       label: '📋 Queue',      count: queueCount },
          { id: 'playlists',   label: '💾 Playlists',  count: playlistCount },
          { id: 'generate',    label: '✨ Generate' },
          { id: 'convert',     label: '🔄 Convert' },
          { id: 'settings',    label: '⚙️ Settings' },
        ].map(tab => (
          <button key={tab.id} onClick={() => setActiveTab(tab.id as ViewTab)}
            className={`w-full flex items-center justify-between px-4 py-2 rounded-lg text-left transition-colors ${
              activeTab === tab.id ? 'bg-purple-500/20 text-purple-300' : 'text-gray-400 hover:bg-white/5 hover:text-white'
            }`}>
            <span>{tab.label}</span>
            {tab.count !== undefined && <span className="text-xs bg-white/10 px-2 py-0.5 rounded-full">{tab.count}</span>}
          </button>
        ))}
      </nav>

      <div className="p-4 border-t border-white/10 space-y-4">
        <div>
          <label htmlFor={`${id}-min-rating`} className="text-xs text-gray-400 uppercase">Min Rating</label>
          <input id={`${id}-min-rating`} type="range" min="0" max="5" step="1" value={minRating}
            onChange={(e) => setMinRating(parseInt(e.target.value))} className="w-full mt-1" />
          <div className="flex justify-between text-xs text-gray-400 mt-1"><span>Any</span><span>{minRating}+ stars</span></div>
        </div>
        <label className="flex items-center gap-2 text-sm text-gray-400 cursor-pointer">
          <input type="checkbox" checked={untaggedOnly} onChange={(e) => setUntaggedOnly(e.target.checked)} className="rounded border-white/20 bg-white/10" />
          Untagged only
        </label>
        <div role="group" aria-labelledby={`${id}-bpm`}>
          <span id={`${id}-bpm`} className="text-xs text-gray-400 uppercase">BPM</span>
          <div className="flex items-center gap-2 mt-1">
            <BpmInput label="Slowest BPM" placeholder="from" value={mixFilter.bpmMin} onChange={(bpmMin) => setMixFilter({ bpmMin })} />
            <span className="text-gray-400" aria-hidden="true">–</span>
            <BpmInput label="Fastest BPM" placeholder="to" value={mixFilter.bpmMax} onChange={(bpmMax) => setMixFilter({ bpmMax })} />
          </div>
        </div>
        <div>
          <label htmlFor={`${id}-key`} className="text-xs text-gray-400 uppercase">Key</label>
          <select id={`${id}-key`} value={mixFilter.camelot} onChange={(e) => setMixFilter({ camelot: e.target.value })}
            className="w-full mt-1 px-3 py-2 bg-white/10 border border-white/20 rounded-lg text-sm">
            <option value="">Any key</option>
            {CAMELOT_KEYS.map(({ camelot, key }) => <option key={camelot} value={camelot}>{camelot} · {key}</option>)}
          </select>
          {mixFilter.camelot && (
            <label className="flex items-center gap-2 mt-2 text-sm text-gray-400 cursor-pointer">
              <input type="checkbox" checked={mixFilter.compatibleKeys} onChange={(e) => setMixFilter({ compatibleKeys: e.target.checked })}
                className="rounded border-white/20 bg-white/10" />
              And keys that mix with it
            </label>
          )}
        </div>
        <div>
          <label htmlFor={`${id}-sort`} className="text-xs text-gray-400 uppercase">Sort By</label>
          <select id={`${id}-sort`} value={sortBy} onChange={(e) => setSortBy(e.target.value as SortBy)}
            className="w-full mt-1 px-3 py-2 bg-white/10 border border-white/20 rounded-lg text-sm">
            <option value="date">Date Added</option>
            <option value="rating">Rating</option>
            <option value="name">Name</option>
            <option value="play_count">Play Count</option>
            <option value="last_played">Last Played</option>
            <option value="bpm">BPM</option>
            <option value="key">Key</option>
            <option value="random">Random</option>
          </select>
        </div>
        <div>
          <label htmlFor={`${id}-source`} className="text-xs text-gray-400 uppercase">Storage Source</label>
          <select id={`${id}-source`} value={storageSourceFilter} onChange={(e) => setStorageSourceFilter(e.target.value as StorageSourceFilter)}
            className="w-full mt-1 px-3 py-2 bg-white/10 border border-white/20 rounded-lg text-sm">
            <option value="all">All tracks</option>
            <option value="fast">Fast mirror only</option>
            <option value="local">Local folders ({localCount})</option>
          </select>
          <p className="text-xs text-gray-400 mt-2">{fastMirrorCount}/{libraryCount} tracks available on fast mirror ({FAST_STORAGE_HOST})</p>
        </div>
        <div>
          <label htmlFor={`${id}-model`} className="text-xs text-gray-400 uppercase">Generation Model</label>
          <select id={`${id}-model`} value={generationModelFilter} onChange={(event) => setGenerationModelFilter(event.target.value)}
            className="w-full mt-1 px-3 py-2 bg-white/10 border border-white/20 rounded-lg text-sm">
            <option value="all">All models</option>
            {generationModels.map(model => <option key={model} value={model}>{model}</option>)}
          </select>
        </div>
      </div>

      <div className="flex-1 p-4 border-t border-white/10 overflow-auto">
        <h3 id={`${id}-tags`} className="text-xs text-gray-400 uppercase">Filter Tags</h3>
        <div role="group" aria-labelledby={`${id}-tags`} className="flex flex-wrap gap-1 mt-2">
          {allTags.slice(0, 15).map(tag => (
            <button key={tag.name} aria-pressed={selectedTags.includes(tag.name)}
              onClick={() => setSelectedTags(prev => prev.includes(tag.name) ? prev.filter(t => t !== tag.name) : [...prev, tag.name])}
              className={`px-2 py-1 text-xs rounded-full transition-colors ${
                selectedTags.includes(tag.name) ? 'bg-purple-600 text-white' : 'bg-white/10 text-gray-400 hover:bg-white/20'
              }`}>{tag.name} ({tag.count})</button>
          ))}
        </div>
      </div>

      <div className="p-4 border-t border-white/10">
        <Suspense fallback={null}>
          <LocalFoldersPanel />
        </Suspense>
      </div>

      <div className="p-4 border-t border-white/10">
        <h3 className="text-xs text-gray-400 uppercase mb-2">Local Files</h3>
        <FileDropZone onFiles={addFiles} />
      </div>

      <div className="p-4 border-t border-white/10">
        <h3 className="text-xs text-gray-400 uppercase mb-2">From URL</h3>
        <UrlLoader onLoadUrl={loadUrl} onLoadDemo={loadDemo} />
      </div>
    </aside>
  );
};
