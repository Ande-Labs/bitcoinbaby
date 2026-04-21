import { defaultCache } from "@serwist/next/worker";
import type { PrecacheEntry, SerwistGlobalConfig } from "serwist";
import { Serwist, NetworkOnly, NetworkFirst } from "serwist";

declare global {
  interface WorkerGlobalScope extends SerwistGlobalConfig {
    __SW_MANIFEST: (PrecacheEntry | string)[] | undefined;
  }
}

declare const self: ServiceWorkerGlobalScope;

// Custom runtime caching that explicitly excludes mining-related requests
// Mining should ALWAYS work online only - never cached
const customRuntimeCaching = [
  // Mining API calls - NEVER cache (must be online)
  {
    matcher: ({ url }: { url: URL }) => url.pathname.startsWith("/api/mining"),
    handler: new NetworkOnly(),
  },
  // Blockchain/Bitcoin API calls - NEVER cache (must be online)
  {
    matcher: ({ url }: { url: URL }) =>
      url.pathname.startsWith("/api/blockchain") ||
      url.pathname.startsWith("/api/bitcoin"),
    handler: new NetworkOnly(),
  },
  // Worker scripts - network first with short cache
  {
    matcher: ({ url }: { url: URL }) => /worker.*\.js$/i.test(url.pathname),
    handler: new NetworkFirst({
      cacheName: "worker-scripts",
    }),
  },
  // Use default caching for everything else
  ...defaultCache,
];

// Filter out entries that frequently 404 in dev (WASM, fonts, build manifests)
const filteredPrecache = (self.__SW_MANIFEST || []).filter((entry) => {
  if (typeof entry === "string") {
    return !entry.match(/\.(wasm|woff2?)$/) &&
      !entry.includes("_ssgManifest") &&
      !entry.includes("_buildManifest");
  }
  const url = (entry as PrecacheEntry).url || "";
  return !url.match(/\.(wasm|woff2?)$/) &&
    !url.includes("_ssgManifest") &&
    !url.includes("_buildManifest");
});

const serwist = new Serwist({
  precacheEntries: filteredPrecache,
  skipWaiting: true,
  clientsClaim: true,
  navigationPreload: true,
  runtimeCaching: customRuntimeCaching,
  fallbacks: {
    entries: [
      {
        url: "/~offline",
        matcher({ request }) {
          return request.destination === "document";
        },
      },
    ],
  },
});

serwist.addEventListeners();
