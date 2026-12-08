const path = require('path');
const HtmlWebpackPlugin = require('html-webpack-plugin');
const MiniCssExtractPlugin = require('mini-css-extract-plugin');
const CopyPlugin = require('copy-webpack-plugin');
const { InjectManifest } = require('workbox-webpack-plugin');
const webpack = require('webpack');
const fs = require('fs');

// Deployment base path ("/" at a domain root, "/flac-player/" under a subpath).
// Keep normalization in sync with src/utils/publicPath.ts.
function normalizePublicPath(raw) {
  const trimmed = (raw || '').trim();
  if (trimmed === '' || trimmed === '/') return '/';
  const p = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? new URL(trimmed).pathname : trimmed;
  return `/${p.replace(/^\/+|\/+$/g, '')}/`;
}

// ts-loader is the only TypeScript pipeline (no Babel). Worklet processors under
// src/audio/worklets are static JS modules and are not bundled through it.

// `.env.<mode>` then `.env`. dotenv never overrides a variable that is already set, so
// precedence is shell > .env.<mode> > .env.
function loadEnv(mode) {
  const dotenv = require('dotenv');
  dotenv.config({ path: path.resolve(__dirname, `.env.${mode}`) });
  dotenv.config({ path: path.resolve(__dirname, '.env') });
  const publicPath = normalizePublicPath(process.env.PUBLIC_PATH);
  const envVars = { 'process.env.PUBLIC_PATH': JSON.stringify(publicPath) };
  ['REACT_APP_API_URL', 'REACT_APP_PLAYLIST_API_URL', 'REACT_APP_ROOMS_API_URL', 'REACT_APP_WS_URL', 'REACT_APP_GA_ID', 'REACT_APP_MIXPANEL_TOKEN', 'REACT_APP_DEBUG', 'REACT_APP_PROJECTM_PRESET_BASE'].forEach(key => {
    envVars[`process.env.${key}`] = JSON.stringify(process.env[key] || '');
  });
  return { PUBLIC_PATH: publicPath, envVars };
}

const SDL_ARTIFACTS = [
  'sdl-audio.js',
  'sdl-audio.wasm',
];

function wasmArtifactsPresent(publicDir) {
  return SDL_ARTIFACTS.every(name => fs.existsSync(path.join(publicDir, name)));
}

module.exports = (env = {}, argv = {}) => {
  const { PUBLIC_PATH, envVars } = loadEnv(argv.mode === 'production' ? 'production' : 'development');
  const skipWasm = env.skipWasm === true || env.skipWasm === 'true';
  const isProd = argv.mode === 'production';
  const publicDir = path.resolve(__dirname, 'public');
  const hasWasm = wasmArtifactsPresent(publicDir);

  if (!skipWasm && !hasWasm) {
    console.warn(
      '[webpack] SDL WASM artifacts missing in public/. ' +
      'Run `npm run build:wasm` or build with `--env skipWasm=true` (CI uses pre-committed binaries).'
    );
  }

  const copyPatterns = [
    { from: 'public/manifest.json', to: 'manifest.json' },
    { from: 'public/icons', to: 'icons' },
    // Small UMD wrapper + worker for client-side convert (core WASM loaded from CDN).
    { from: 'public/ffmpeg', to: 'ffmpeg' },
    // HQ resampler (src/audio/resampler.ts); linear fallback when absent.
    { from: 'public/speex-resampler.*', to: '[name][ext]', noErrorOnMissing: true },
    { from: 'public/dsp-chain.*', to: '[name][ext]', noErrorOnMissing: true },
  ];

  if (hasWasm) {
    copyPatterns.push(
      { from: 'public/sdl-audio.*', to: '[name][ext]' },
    );
  } else if (!skipWasm) {
    throw new Error(
      'SDL WASM artifacts missing. Run `npm run build:wasm` or pass --env skipWasm=true.'
    );
  }

  const projectmDir = path.join(publicDir, 'projectm');
  if (fs.existsSync(path.join(projectmDir, 'projectm-host.js'))) {
    copyPatterns.push({ from: 'public/projectm', to: 'projectm' });
  }

  return {
    entry: './src/index.tsx',
    // Persistent cache for repeat builds (node_modules/.cache/webpack). DefinePlugin values come
    // from .env files and --env / --devtool come from the CLI; webpack tracks neither, so they
    // are part of the cache version.
    cache: {
      type: 'filesystem',
      name: `${argv.mode || 'development'}-${hasWasm ? 'wasm' : 'nowasm'}`,
      version: require('crypto').createHash('sha1').update(JSON.stringify({ envVars, env, argv })).digest('hex'),
      buildDependencies: { config: [__filename] },
    },
    output: {
      path: path.resolve(__dirname, 'dist'),
      filename: 'bundle.[contenthash].js',
      // Split chunks carry readable names (webpackChunkName in the import() or a
      // cacheGroup `name`), e.g. shader-gui.<hash>.js, not bundle.<hash>.js.
      chunkFilename: '[name].[contenthash].js',
      // Fixed (not 'auto'): the flac-processor worklet chunk has no document or
      // importScripts to detect it from. Set PUBLIC_PATH for subpath deployments.
      publicPath: PUBLIC_PATH,
      // AudioWorkletGlobalScope has no `self` (dev HMR runtime in the worklet chunk).
      globalObject: 'globalThis',
      clean: true,
    },
    resolve: {
      extensions: ['.tsx', '.ts', '.js', '.jsx'],
    },
    module: {
      parser: {
        javascript: {
          // `context.audioWorklet.addModule(new URL('…flacProcessor.ts', import.meta.url))`
          // becomes its own bundled entry, so the processor can import shared modules.
          worker: ['*context.audioWorklet.addModule()', '...'],
        },
      },
      rules: [
        {
          test: /\.tsx?$/,
          use: {
            loader: 'ts-loader',
            options: {
              // Types are checked by `npm run typecheck` (tsc -b, one project per runtime);
              // webpack only transpiles, so workers, the service worker and the worklet
              // bundle with the page's tsconfig without false DOM/WebWorker errors.
              transpileOnly: true,
              configFile: path.resolve(__dirname, 'tsconfig.app.json'),
              compilerOptions: {
                composite: false, declaration: false, emitDeclarationOnly: false, noEmit: false,
              },
            },
          },
          exclude: /node_modules|src\/sdl\/build/,
        },
        {
          // Tailwind v4 via postcss.config.mjs; src/index.css is the entry. Production
          // extracts a real stylesheet (about 140 KiB that would otherwise sit in the entry
          // chunk and apply only after it runs); development keeps style-loader for HMR.
          test: /\.css$/,
          use: [
            isProd ? MiniCssExtractPlugin.loader : 'style-loader',
            { loader: 'css-loader', options: { importLoaders: 1 } },
            'postcss-loader',
          ],
        },
        {
          // WGSL modules (src/shaders/*.wgsl) imported as `?raw` strings.
          resourceQuery: /raw/,
          type: 'asset/source',
        },
      ],
    },
    plugins: [
      new HtmlWebpackPlugin({
        template: './public/index.html',
        filename: 'index.html',
        templateParameters: { publicPath: PUBLIC_PATH },
      }),
      new webpack.DefinePlugin(envVars),
      ...(isProd
        ? [new MiniCssExtractPlugin({ filename: 'styles.[contenthash].css', chunkFilename: '[name].[contenthash].css' })]
        : []),
      new CopyPlugin({ patterns: copyPatterns }),
      ...(argv.mode === 'production'
        ? [
          new InjectManifest({
            swSrc: './src/sw/service-worker.ts',
            swDest: 'service-worker.js',
            maximumFileSizeToCacheInBytes: 5 * 1024 * 1024,
            // icons/ and manifest.json are copied in by CopyPlugin, which makes them
            // webpack compilation assets that InjectManifest would otherwise also
            // auto-add to the precache manifest — on top of the fixed-revision
            // entries below, producing duplicate URLs and an
            // add-to-cache-list-conflicting-entries throw on SW install.
            exclude: [/^icons\//, /^manifest\.json$/],
            additionalManifestEntries: [
              { url: `${PUBLIC_PATH}manifest.json`, revision: null },
              { url: `${PUBLIC_PATH}icons/icon-192.png`, revision: null },
              { url: `${PUBLIC_PATH}icons/icon-512.png`, revision: null },
            ],
          }),
        ]
        : []),
    ],
    // @ffmpeg/ffmpeg uses dynamic require paths; harmless under webpack 5.
    ignoreWarnings: [
      {
        module: /@ffmpeg\/ffmpeg/,
        message: /Critical dependency: the request of a dependency is an expression/,
      },
    ],
    devServer: {
      static: {
        directory: path.join(__dirname, 'public'),
      },
      compress: true,
      port: 3000,
      hot: true,
      client: {
        overlay: {
          errors: true,
          warnings: false,
          // Chrome delivers this as window.onerror when a ResizeObserver
          // callback mutates layout in the same frame. Harmless; the overlay
          // would otherwise intercept Playwright clicks in e2e.
          runtimeErrors: (error) =>
            !/ResizeObserver loop/.test(error?.message || String(error)),
        },
      },
      proxy: {
        '/api': {
          target: 'http://localhost:7860',
          changeOrigin: true,
          secure: false,
        },
      },
      headers: {
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'require-corp',
      },
    },
    // SDL player modules are dynamically imported when the user selects SDL backends.
    optimization: {
      // Unnamed chunks (music-metadata's per-format parsers, the FLAC decoder, workers) are named
      // after their modules, not 398.<hash>.js, so the network panel and bundle reports read.
      chunkIds: 'named',
      splitChunks: {
        cacheGroups: {
          sdl3: {
            test: /[\\/]Sdl3AudioPlayer\.ts$/,
            name: 'sdl3-player',
            chunks: 'async',
          },
          projectm: {
            test: /[\\/]projectm[\\/]ProjectMEngine\.ts$/,
            name: 'projectm-engine',
            chunks: 'async',
          },
        },
      },
    },
  };
};
