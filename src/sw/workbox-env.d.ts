/// <reference types="workbox-precaching" />

declare const self: ServiceWorkerGlobalScope;

/** Webpack substitutes `process.env.*` at build time (DefinePlugin); the SW has no Node types. */
declare const process: { readonly env: { readonly REACT_APP_API_URL?: string } };
