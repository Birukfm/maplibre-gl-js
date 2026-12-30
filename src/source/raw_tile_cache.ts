import {parseCacheControl} from '../util/util.ts';
import {AbortError, throwIfAborted} from '../util/abort_error.ts';

import type {ExpiryData} from '../util/ajax.ts';

/** Default number of raw tiles a {@link RawTileCache} keeps before evicting the least recently used. */
export const RAW_TILE_CACHE_MAX_ENTRIES: number = 128;

/** Default byte budget for raw tile bodies held by a {@link RawTileCache}. */
export const RAW_TILE_CACHE_MAX_BYTES: number = 50 * 1024 * 1024;

/**
 * Raw bytes and HTTP validators for one fetched vector tile.
 */
export type RawTileResponse = ExpiryData & {
    data: ArrayBuffer;
};

type CachedRawTile = RawTileResponse & {
    expiresAt?: number;
    byteLength: number;
};

type InFlightRawTile = {
    promise: Promise<RawTileResponse>;
    abortController: AbortController;
    waiterCount: number;
};

/**
 * Returns a copy of a raw tile response so a cached `ArrayBuffer` cannot be detached by a transfer.
 */
export function cloneRawTileResponse(response: RawTileResponse): RawTileResponse {
    const cloned: RawTileResponse = {data: response.data.slice(0)};
    if (response.cacheControl) cloned.cacheControl = response.cacheControl;
    if (response.expires) cloned.expires = response.expires;
    if (response.etag) cloned.etag = response.etag;
    return cloned;
}

/**
 * Computes when a cached tile becomes stale from `Cache-Control` or `Expires`.
 * `no-store` and `no-cache` are treated as already expired so the next load revalidates.
 */
export function getRawTileExpiresAt(cacheControl?: string | null, expires?: Date | string | null, now: number = Date.now()): number | undefined {
    if (cacheControl) {
        const parsed = parseCacheControl(cacheControl);
        if (parsed['no-store'] || parsed['no-cache']) return now;
        if (typeof parsed['max-age'] === 'number') return now + parsed['max-age'] * 1000;
    }
    if (expires) {
        const expiresAt = new Date(expires).getTime();
        if (!Number.isNaN(expiresAt)) return expiresAt;
    }
    return undefined;
}

function isExpired(entry: CachedRawTile, now: number): boolean {
    return entry.expiresAt !== undefined && entry.expiresAt <= now;
}

/**
 * Bounded least-recently-used cache of raw vector tile responses, with in-flight request sharing.
 *
 * Overzoomed tiles reuse the bytes of one source tile, so this cache lets later loads skip the
 * network while the entry is still fresh. Callers still parse at each overzoom level.
 */
export class RawTileCache {
    private readonly maxEntries: number;
    private readonly maxBytes: number;
    private readonly entries: Map<string, CachedRawTile>;
    private readonly inFlight: Map<string, InFlightRawTile>;
    private readonly versions: Map<string, number>;
    private totalBytes: number;

    constructor(maxEntries: number = RAW_TILE_CACHE_MAX_ENTRIES, maxBytes: number = RAW_TILE_CACHE_MAX_BYTES) {
        this.maxEntries = maxEntries;
        this.maxBytes = maxBytes;
        this.entries = new Map();
        this.inFlight = new Map();
        this.versions = new Map();
        this.totalBytes = 0;
    }

    /**
     * Returns a fresh cached response, or `undefined` when the key is missing or stale.
     */
    get(key: string): RawTileResponse | undefined {
        const entry = this.entries.get(key);
        if (!entry) return undefined;
        if (isExpired(entry, Date.now())) {
            this.delete(key);
            return undefined;
        }
        this.entries.delete(key);
        this.entries.set(key, entry);
        return cloneRawTileResponse(entry);
    }

    /**
     * Stores a response unless its cache headers forbid reuse.
     */
    set(key: string, response: RawTileResponse): void {
        const expiresAt = getRawTileExpiresAt(response.cacheControl, response.expires);
        if (expiresAt !== undefined && expiresAt <= Date.now()) {
            this.delete(key);
            return;
        }
        this.delete(key);
        const cached = cloneRawTileResponse(response) as CachedRawTile;
        cached.expiresAt = expiresAt;
        cached.byteLength = cached.data.byteLength;
        this.entries.set(key, cached);
        this.totalBytes += cached.byteLength;
        this.evict();
    }

    /**
     * Removes one cached response.
     */
    delete(key: string): void {
        const entry = this.entries.get(key);
        if (!entry) return;
        this.entries.delete(key);
        this.totalBytes -= entry.byteLength;
    }

    /**
     * Drops every cached response. In-flight requests are left running for their current waiters.
     */
    clear(): void {
        this.entries.clear();
        this.versions.clear();
        this.totalBytes = 0;
    }

    /**
     * Returns a cached response, joins an identical in-flight request, or starts `fetch`.
     * Aborting `abortController` rejects only that waiter and cancels the network request when no
     * waiter still needs it. `forceRefresh` skips the cache and always starts a new request.
     */
    async load(
        key: string,
        abortController: AbortController,
        fetch: (abortController: AbortController) => Promise<RawTileResponse>,
        forceRefresh: boolean = false
    ): Promise<RawTileResponse> {
        throwIfAborted(abortController.signal);
        if (forceRefresh) {
            this.delete(key);
            this.versions.set(key, (this.versions.get(key) ?? 0) + 1);
        } else {
            const cached = this.get(key);
            if (cached) return cached;
            const existing = this.inFlight.get(key);
            if (existing) return this.waitFor(existing, abortController);
        }

        const version = this.versions.get(key) ?? 0;
        const sharedAbort = new AbortController();
        const inFlight: InFlightRawTile = {
            abortController: sharedAbort,
            waiterCount: 0,
            promise: fetch(sharedAbort).then(response => {
                if ((this.versions.get(key) ?? 0) === version) this.set(key, response);
                return cloneRawTileResponse(response);
            })
        };
        if (!forceRefresh) this.inFlight.set(key, inFlight);
        const clearInFlight = (): void => {
            if (this.inFlight.get(key) === inFlight) this.inFlight.delete(key);
        };
        inFlight.promise.then(clearInFlight, clearInFlight);
        return this.waitFor(inFlight, abortController);
    }

    private waitFor(inFlight: InFlightRawTile, abortController: AbortController): Promise<RawTileResponse> {
        inFlight.waiterCount++;
        return new Promise((resolve, reject) => {
            let released = false;
            const releaseWaiter = (): void => {
                if (released) return;
                released = true;
                inFlight.waiterCount--;
            };
            const onAbort = (): void => {
                releaseWaiter();
                if (inFlight.waiterCount === 0) inFlight.abortController.abort();
                reject(new AbortError(abortController.signal.reason));
            };
            if (abortController.signal.aborted) {
                onAbort();
                return;
            }
            abortController.signal.addEventListener('abort', onAbort, {once: true});
            inFlight.promise.then(
                response => {
                    abortController.signal.removeEventListener('abort', onAbort);
                    releaseWaiter();
                    if (abortController.signal.aborted) {
                        reject(new AbortError(abortController.signal.reason));
                        return;
                    }
                    resolve(cloneRawTileResponse(response));
                },
                error => {
                    abortController.signal.removeEventListener('abort', onAbort);
                    releaseWaiter();
                    reject(error);
                }
            );
        });
    }

    private evict(): void {
        while (this.entries.size > this.maxEntries || (this.totalBytes > this.maxBytes && this.entries.size > 1)) {
            const oldestKey = this.entries.keys().next().value;
            if (oldestKey === undefined) return;
            this.delete(oldestKey);
        }
    }
}
