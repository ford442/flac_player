import React, { Suspense, lazy } from 'react';

const ShaderGUI = lazy(() => import(/* webpackChunkName: "shader-gui" */ '../ShaderGUI/ShaderGUI').then((m) => ({ default: m.ShaderGUI })));

export const PlayerFallbackNowPlayingTab: React.FC = () => (
  <div className="flex-1 flex items-center justify-center p-6 overflow-auto">
    <Suspense fallback={null}>
      <ShaderGUI />
    </Suspense>
  </div>
);
