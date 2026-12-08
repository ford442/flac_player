import React, { Suspense, lazy, useCallback, useEffect, useState } from 'react';
import type { ShaderGUIProps } from './ShaderGUI/ShaderGUI';
import { useBeatDetection } from '../hooks/useBeatDetection';
import { useAnalyser } from '../player/selectors';
import {
  AESTHETIC_LABELS,
  VisualizerAesthetic,
  persistVisualizerAesthetic,
  shouldLimitShaderGpu,
} from '../utils/visualizerMode';
import './VisualizerShell.css';

// The renderers (WebGPU, WebGL2, Canvas2D, gpu-chores) and the projectM host are the
// largest part of the app and only matter once a track is playing: their own chunks.
const ShaderGUI = lazy(() => import(/* webpackChunkName: "shader-gui" */ './ShaderGUI/ShaderGUI').then((m) => ({ default: m.ShaderGUI })));
const ProjectMHost = lazy(() => import(/* webpackChunkName: "projectm-host" */ './ProjectMHost').then((m) => ({ default: m.ProjectMHost })));

export interface VisualizerShellProps extends ShaderGUIProps {
  aesthetic: VisualizerAesthetic;
  onAestheticChange: (mode: VisualizerAesthetic) => void;
}

export const VisualizerShell: React.FC<VisualizerShellProps> = ({
  aesthetic,
  onAestheticChange,
  ...shaderProps
}) => {
  const analyser = useAnalyser();
  const [beatSync, setBeatSync] = useState(false);
  const [projectmFailed, setProjectmFailed] = useState(false);
  const { beatPhaseRef, processFrame } = useBeatDetection();
  const [beatPhase, setBeatPhase] = useState(0);

  useEffect(() => {
    if (aesthetic === 'shadergui') return;
    let raf = 0;
    const tick = () => {
      processFrame(analyser);
      setBeatPhase(beatPhaseRef.current);
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [aesthetic, analyser, beatPhaseRef, processFrame]);

  const effectiveAesthetic: VisualizerAesthetic =
    projectmFailed && aesthetic !== 'shadergui' ? 'shadergui' : aesthetic;

  // Stable: ProjectMHost must not see a new callback on every beat-phase render.
  const handleProjectMFailed = useCallback(() => setProjectmFailed(true), []);

  const setAesthetic = useCallback((mode: VisualizerAesthetic) => {
    persistVisualizerAesthetic(mode);
    onAestheticChange(mode);
  }, [onAestheticChange]);

  const showShader = true;
  const showProjectM = effectiveAesthetic !== 'shadergui';
  const limitGpu = shouldLimitShaderGpu(effectiveAesthetic);
  const controlsOnly = effectiveAesthetic === 'projectm';

  return (
    <div className={`visualizer-shell visualizer-shell--${effectiveAesthetic}`}>
      <div className="visualizer-shell__aesthetic-bar">
        <span className="visualizer-shell__label">Visualizer</span>
        {(Object.keys(AESTHETIC_LABELS) as VisualizerAesthetic[]).map((key) => (
          <button
            key={key}
            type="button"
            className={`visualizer-shell__aesthetic-btn${effectiveAesthetic === key ? ' is-active' : ''}`}
            onClick={() => setAesthetic(key)}
          >
            {AESTHETIC_LABELS[key]}
          </button>
        ))}
        {projectmFailed && aesthetic !== 'shadergui' && (
          <span className="visualizer-shell__fallback-note">projectM unavailable — ShaderGUI fallback</span>
        )}
      </div>

      {effectiveAesthetic === 'projectm' && showProjectM && (
        <div className="visualizer-shell__projectm">
          <Suspense fallback={null}>
            <ProjectMHost
              beatPhase={beatPhase}
              beatSyncPresets={beatSync}
              onFailed={handleProjectMFailed}
            />
          </Suspense>
          <label className="visualizer-shell__beat-toggle">
            <input
              type="checkbox"
              checked={beatSync}
              onChange={(e) => setBeatSync(e.target.checked)}
            />
            Beat-sync presets
          </label>
        </div>
      )}

      {showShader && (
        <div className={`visualizer-shell__shader${limitGpu ? ' visualizer-shell__shader--lite' : ''}`}>
          <Suspense fallback={null}>
            <ShaderGUI
              {...shaderProps}
              controlsOnly={controlsOnly}
            />
          </Suspense>
        </div>
      )}

      {effectiveAesthetic === 'split' && showProjectM && (
        <div className="visualizer-shell__projectm">
          <Suspense fallback={null}>
            <ProjectMHost
              beatPhase={beatPhase}
              beatSyncPresets={beatSync}
              onFailed={handleProjectMFailed}
            />
          </Suspense>
          <label className="visualizer-shell__beat-toggle">
            <input
              type="checkbox"
              checked={beatSync}
              onChange={(e) => setBeatSync(e.target.checked)}
            />
            Beat-sync presets
          </label>
        </div>
      )}
    </div>
  );
};

export default VisualizerShell;
