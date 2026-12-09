// Build-time constants webpack's DefinePlugin substitutes (webpack.config.js loadEnv).
// Page code has no Node types, so `process` is declared here and nowhere else.
declare const process: {
  readonly env: {
    /** Webpack sets this from `--mode`. */
    readonly NODE_ENV?: string;
    readonly PUBLIC_PATH?: string;
    readonly REACT_APP_API_URL?: string;
    readonly REACT_APP_PLAYLIST_API_URL?: string;
    readonly REACT_APP_ROOMS_API_URL?: string;
    readonly REACT_APP_WS_URL?: string;
    readonly REACT_APP_GA_ID?: string;
    readonly REACT_APP_MIXPANEL_TOKEN?: string;
    readonly REACT_APP_DEBUG?: string;
    readonly REACT_APP_PROJECTM_PRESET_BASE?: string;
  };
};
