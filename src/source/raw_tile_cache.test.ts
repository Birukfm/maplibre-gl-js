import {describe, afterEach, test, expect, vi} from 'vitest';
import {RawTileCache, getRawTileExpiresAt} from './raw_tile_cache.ts';
import {AbortError} from '../util/abort_error.ts';
import {sleep} from '../util/test/util.ts';

function createBuffer(bytes: number[]): ArrayBuffer {
    return new Uint8Array(bytes).buffer;
}

describe('RawTileCache', () => {
    afterEach(() => {
        vi.useRealTimers();
    });

    test('returns a stored response while it is still fresh', () => {
        const cache = new RawTileCache(4, 1024);
        const data = createBuffer([1, 2, 3]);

        cache.set('tile', {data, cacheControl: 'max-age=60', etag: '"v1"'});
        const cached = cache.get('tile');

        expect(cached.data).toEqual(data);
        expect(cached.etag).toBe('"v1"');
        expect(cached.cacheControl).toBe('max-age=60');
    });

    test('drops a response after Cache-Control max-age elapses', () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
        const cache = new RawTileCache(4, 1024);

        cache.set('tile', {data: createBuffer([1]), cacheControl: 'max-age=1'});
        vi.setSystemTime(new Date('2026-01-01T00:00:02Z'));

        expect(cache.get('tile')).toBeUndefined();
    });

    test('drops a response after the Expires header time', () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
        const cache = new RawTileCache(4, 1024);

        cache.set('tile', {data: createBuffer([1]), expires: 'Thu, 01 Jan 2026 00:00:01 GMT'});
        vi.setSystemTime(new Date('2026-01-01T00:00:02Z'));

        expect(cache.get('tile')).toBeUndefined();
    });

    test('does not keep a response marked no-store', () => {
        const cache = new RawTileCache(4, 1024);

        cache.set('tile', {data: createBuffer([1]), cacheControl: 'no-store'});

        expect(cache.get('tile')).toBeUndefined();
    });

    test('evicts the least recently used entry when the entry limit is exceeded', () => {
        const cache = new RawTileCache(2, 1024);

        cache.set('a', {data: createBuffer([1])});
        cache.set('b', {data: createBuffer([2])});
        cache.get('a');
        cache.set('c', {data: createBuffer([3])});

        expect(cache.get('b')).toBeUndefined();
        expect(cache.get('a').data).toEqual(createBuffer([1]));
        expect(cache.get('c').data).toEqual(createBuffer([3]));
    });

    test('evicts older entries when the byte budget is exceeded', () => {
        const cache = new RawTileCache(8, 4);

        cache.set('a', {data: createBuffer([1, 1, 1])});
        cache.set('b', {data: createBuffer([2, 2, 2])});

        expect(cache.get('a')).toBeUndefined();
        expect(cache.get('b').data).toEqual(createBuffer([2, 2, 2]));
    });

    test('load shares one fetch across concurrent waiters for the same key', async () => {
        const cache = new RawTileCache(4, 1024);
        const fetch = vi.fn().mockImplementation(async () => {
            await sleep(10);
            return {data: createBuffer([9])};
        });

        const first = cache.load('tile', new AbortController(), fetch);
        const second = cache.load('tile', new AbortController(), fetch);
        const [firstResult, secondResult] = await Promise.all([first, second]);

        expect(fetch).toHaveBeenCalledTimes(1);
        expect(firstResult.data).toEqual(createBuffer([9]));
        expect(secondResult.data).toEqual(createBuffer([9]));
    });

    test('load serves a later request from the cache without fetching again', async () => {
        const cache = new RawTileCache(4, 1024);
        const fetch = vi.fn().mockResolvedValue({data: createBuffer([4])});

        await cache.load('tile', new AbortController(), fetch);
        const cached = await cache.load('tile', new AbortController(), fetch);

        expect(fetch).toHaveBeenCalledTimes(1);
        expect(cached.data).toEqual(createBuffer([4]));
    });

    test('aborting one waiter leaves the shared fetch running for the other waiter', async () => {
        const cache = new RawTileCache(4, 1024);
        let resolveFetch: (value: {data: ArrayBuffer}) => void;
        const fetch = vi.fn().mockImplementation((abortController: AbortController) => {
            return new Promise<{data: ArrayBuffer}>((resolve, reject) => {
                resolveFetch = resolve;
                abortController.signal.addEventListener('abort', () => {
                    reject(new AbortError());
                });
            });
        });
        const firstAbort = new AbortController();
        const secondAbort = new AbortController();

        const first = cache.load('tile', firstAbort, fetch);
        const second = cache.load('tile', secondAbort, fetch);
        firstAbort.abort();
        resolveFetch({data: createBuffer([7])});

        await expect(first).rejects.toThrow(expect.objectContaining({name: 'AbortError'}));
        await expect(second).resolves.toEqual(expect.objectContaining({data: createBuffer([7])}));
        expect(fetch).toHaveBeenCalledTimes(1);
    });

    test('aborting the last waiter aborts the shared fetch', async () => {
        const cache = new RawTileCache(4, 1024);
        const fetch = vi.fn().mockImplementation((abortController: AbortController) => {
            return new Promise<{data: ArrayBuffer}>((_resolve, reject) => {
                abortController.signal.addEventListener('abort', () => {
                    reject(new AbortError());
                });
            });
        });
        const abortController = new AbortController();

        const pending = cache.load('tile', abortController, fetch);
        abortController.abort();

        await expect(pending).rejects.toThrow(expect.objectContaining({name: 'AbortError'}));
        expect(fetch.mock.calls[0][0].signal.aborted).toBe(true);
    });

    test('forceRefresh fetches again and replaces the cached bytes', async () => {
        const cache = new RawTileCache(4, 1024);
        const fetch = vi.fn()
            .mockResolvedValueOnce({data: createBuffer([1])})
            .mockResolvedValueOnce({data: createBuffer([2])});

        await cache.load('tile', new AbortController(), fetch);
        const refreshed = await cache.load('tile', new AbortController(), fetch, true);

        expect(fetch).toHaveBeenCalledTimes(2);
        expect(refreshed.data).toEqual(createBuffer([2]));
        expect(cache.get('tile').data).toEqual(createBuffer([2]));
    });

    test('does not cache a failed fetch', async () => {
        const cache = new RawTileCache(4, 1024);
        const fetch = vi.fn()
            .mockRejectedValueOnce(new Error('network'))
            .mockResolvedValueOnce({data: createBuffer([5])});

        await expect(cache.load('tile', new AbortController(), fetch)).rejects.toThrow('network');
        const loaded = await cache.load('tile', new AbortController(), fetch);

        expect(fetch).toHaveBeenCalledTimes(2);
        expect(loaded.data).toEqual(createBuffer([5]));
    });
});

describe('getRawTileExpiresAt', () => {
    test('prefers Cache-Control max-age over Expires', () => {
        const now = Date.parse('2026-01-01T00:00:00Z');

        expect(getRawTileExpiresAt('max-age=10', 'Thu, 01 Jan 2026 00:01:00 GMT', now)).toBe(now + 10000);
    });
});
