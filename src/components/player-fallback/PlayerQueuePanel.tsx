import React, { Suspense, lazy } from 'react';
import { useActions } from '../PlayerActionsContext';
import { useQueue, useTransport } from '../../player/selectors';

// Closed it renders nothing, so its code loads on first open.
const QueuePanel = lazy(() => import(/* webpackChunkName: "queue-panel" */ '../QueuePanel').then((m) => ({ default: m.QueuePanel })));
const HarmonicNext = lazy(() => import(/* webpackChunkName: "queue-panel" */ '../queue/HarmonicNext').then((m) => ({ default: m.HarmonicNext })));

/** QueuePanel bound to the player store; used by the queue drawer and the queue tab. */
export const PlayerQueuePanel: React.FC<{ isOpen: boolean; onClose: () => void }> = ({ isOpen, onClose }) => {
  const queue = useQueue((q) => q.tracks);
  const currentIndex = useQueue((q) => q.currentIndex);
  const shuffle = useQueue((q) => q.shuffle);
  const repeatMode = useQueue((q) => q.repeatMode);
  const loadingTrackId = useTransport((t) => t.loadingTrackId);
  const prebufferingNext = useTransport((t) => t.prebufferingNext);
  const actions = useActions();
  if (!isOpen) return null;
  return (
    <Suspense fallback={null}>
    <QueuePanel
      queue={queue} currentIndex={currentIndex} loadingTrackId={loadingTrackId} prebufferingNext={prebufferingNext}
      isOpen={isOpen} onClose={onClose}
      onTrackClick={actions.playQueueIndex} onRemoveTrack={actions.removeFromQueue} onClearQueue={actions.clearQueue}
      onShuffle={actions.toggleShuffle} onSmartMix={() => void actions.smartMix()} onShareQueue={() => void actions.shareQueue()}
      onListenTogether={actions.listenTogether ? () => void actions.listenTogether?.() : undefined}
      onDownloadQueue={actions.downloadQueue ? () => void actions.downloadQueue?.() : undefined}
      onReorderQueue={actions.reorderQueue}
      shuffle={shuffle} repeatMode={repeatMode} onToggleRepeat={actions.cycleRepeat}
      suggestions={<HarmonicNext />}
    />
    </Suspense>
  );
};
