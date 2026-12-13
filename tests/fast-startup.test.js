import { describe, test, expect, jest } from '@jest/globals';
import express from 'express';
import http from 'node:http';
import path from 'node:path';
import { serverDirectory } from '../src/server-directory.js';
import { getVersion, setConfigFilePath } from '../src/util.js';

setConfigFilePath(path.join(serverDirectory, 'default/config.yaml'));
const { mountLazyRouter } = await import('../src/server-startup.js');

/**
 * Performs a simple GET request against a local HTTP server.
 * @param {string} url Request URL
 * @returns {Promise<{ status: number, body: string }>}
 */
function httpGet(url) {
    return new Promise((resolve, reject) => {
        http.get(url, (res) => {
            let body = '';
            res.on('data', (chunk) => { body += chunk; });
            res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
        }).on('error', reject);
    });
}

describe('Fast startup optimizations', () => {
    test('getVersion() resolves package version and git metadata in parallel', async () => {
        const version = await getVersion();
        expect(version.pkgVersion).toMatch(/^\d+\.\d+\.\d+/);
        expect(version.agent).toContain(`SillyTavern:${version.pkgVersion}`);
        expect(typeof version.isLatest).toBe('boolean');
        expect(version.gitRevision).toBeTruthy();
        expect(version.gitBranch).toBeTruthy();
        expect(version.commitDate).toBeTruthy();
    });

    test('mountLazyRouter loads on first request, caches router, supports same-prefix fallthrough, and recovers from load error', async () => {
        const app = express();
        const firstLoader = jest.fn(async () => {
            const router = express.Router();
            router.get('/first', (_req, res) => res.send('from-first'));
            return { router };
        });
        const secondLoader = jest.fn(async () => {
            const router = express.Router();
            router.get('/second', (_req, res) => res.send('from-second'));
            return { router };
        });

        let shouldFail = true;
        const flakyLoader = jest.fn(async () => {
            if (shouldFail) {
                shouldFail = false;
                throw new Error('transient import failure');
            }
            const router = express.Router();
            router.get('/ok', (_req, res) => res.send('recovered'));
            return { router };
        });

        mountLazyRouter(app, '/api/shared', firstLoader);
        mountLazyRouter(app, '/api/shared', secondLoader);
        mountLazyRouter(app, '/api/flaky', flakyLoader);
        app.use((err, _req, res, _next) => {
            res.status(500).send(err.message);
        });

        // Neither router should be loaded before a request arrives.
        expect(firstLoader).not.toHaveBeenCalled();
        expect(secondLoader).not.toHaveBeenCalled();
        expect(flakyLoader).not.toHaveBeenCalled();

        const server = await new Promise((resolve) => {
            const s = app.listen(0, '127.0.0.1', () => resolve(s));
        });

        try {
            const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
            const base = `http://127.0.0.1:${port}`;

            const r1 = await httpGet(`${base}/api/shared/first`);
            expect(r1).toEqual({ status: 200, body: 'from-first' });
            expect(firstLoader).toHaveBeenCalledTimes(1);
            expect(secondLoader).not.toHaveBeenCalled();

            // Repeated call must use the cached router without re-invoking loader.
            const r1Again = await httpGet(`${base}/api/shared/first`);
            expect(r1Again).toEqual({ status: 200, body: 'from-first' });
            expect(firstLoader).toHaveBeenCalledTimes(1);

            // Unmatched path on first router must fall through cleanly to second lazy router on same prefix.
            const r2 = await httpGet(`${base}/api/shared/second`);
            expect(r2).toEqual({ status: 200, body: 'from-second' });
            expect(secondLoader).toHaveBeenCalledTimes(1);

            // Transient failure must not poison subsequent retries.
            const failRes = await httpGet(`${base}/api/flaky/ok`);
            expect(failRes.status).toBe(500);
            const okRes = await httpGet(`${base}/api/flaky/ok`);
            expect(okRes).toEqual({ status: 200, body: 'recovered' });
            expect(flakyLoader).toHaveBeenCalledTimes(2);
        } finally {
            await new Promise((resolve) => server.close(resolve));
        }
    });
});
