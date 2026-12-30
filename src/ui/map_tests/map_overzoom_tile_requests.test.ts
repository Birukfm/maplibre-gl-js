import {describe, beforeEach, afterEach, test, expect} from 'vitest';
import fs from 'fs';
import path from 'path';
import {fakeServer, type FakeServer} from 'nise';
import {createMap, beforeMapTest, sleep} from '../../util/test/util.ts';

import type {Map} from '../map.ts';
import type {VectorTileSource} from '../../source/vector_tile_source.ts';

function readTileFixture(): ArrayBuffer {
    const data = fs.readFileSync(path.join(__dirname, '../../../test/unit/assets/mbsv5-6-18-23.vector.pbf'));
    const body = new ArrayBuffer(data.byteLength);
    new Uint8Array(body).set(data);
    return body;
}

function countTileRequests(server: FakeServer, tilePath: string): number {
    return server.requests.filter(request => request.url.includes(tilePath)).length;
}

function createOverzoomMap(): Map {
    return createMap({
        zoom: 0,
        center: [0, 0],
        style: {
            version: 8,
            sources: {
                openmaptiles: {
                    type: 'vector',
                    tiles: ['http://localhost:2900/{z}/{x}/{y}.pbf'],
                    minzoom: 0,
                    maxzoom: 0
                }
            },
            layers: [{
                id: 'water',
                type: 'fill',
                source: 'openmaptiles',
                'source-layer': 'water'
            }]
        }
    });
}

describe('overzoomed vector tile requests', () => {
    let server: FakeServer;
    let map: Map;

    beforeEach(() => {
        beforeMapTest();
        global.fetch = null;
        server = fakeServer.create();
        const rawTileData = readTileFixture();
        server.respondWith(request => {
            request.respond(200, {'Content-Type': 'application/pbf', 'Cache-Control': 'max-age=3600'}, rawTileData as any);
        });
        server.respondImmediately = true;
    });

    afterEach(() => {
        map?.remove();
        server.restore();
    });

    test('zooming past a vector source maxzoom does not refetch the same source tile', async () => {
        map = createOverzoomMap();

        await map.once('idle');
        const requestsAfterLoad = countTileRequests(server, '/0/0/0.pbf');
        map.setZoom(8);
        await map.once('idle');
        const requestsAfterZoom = countTileRequests(server, '/0/0/0.pbf');

        expect(requestsAfterLoad).toBeGreaterThan(0);
        expect(requestsAfterZoom).toBe(requestsAfterLoad);
    });

    test('refreshTiles fetches the source tile again', async () => {
        map = createOverzoomMap();
        await map.once('idle');
        const requestsAfterLoad = countTileRequests(server, '/0/0/0.pbf');

        map.refreshTiles('openmaptiles');
        await map.once('idle');

        expect(countTileRequests(server, '/0/0/0.pbf')).toBeGreaterThan(requestsAfterLoad);
    });

    test('setTiles fetches tiles from the new URL template', async () => {
        map = createOverzoomMap();
        await map.once('idle');
        const source = map.getSource<VectorTileSource>('openmaptiles');

        source.setTiles(['http://localhost:2900/v2/{z}/{x}/{y}.pbf']);
        await sleep(0);
        await map.once('idle');

        expect(countTileRequests(server, '/v2/0/0/0.pbf')).toBeGreaterThan(0);
    });
});
