import { afterEach, beforeEach, describe, test, expect, jest } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getWebpackCacheVersion } from '../webpack.config.js';
import getWebpackServeMiddleware from '../src/middleware/webpack-serve.js';

describe('Webpack content-addressed bundle caching', () => {
    /** @type {string} */
    let tempDir;
    /** @type {string} */
    let dataRoot;
    /** @type {string} */
    let projectRoot;
    /** @type {string | undefined} */
    let previousDataRoot;

    beforeEach(() => {
        previousDataRoot = global.DATA_ROOT;
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-webpack-cache-'));
        dataRoot = path.join(tempDir, 'data');
        projectRoot = path.join(tempDir, 'project');
        fs.mkdirSync(dataRoot, { recursive: true });
        fs.mkdirSync(path.join(projectRoot, 'public'), { recursive: true });
        fs.mkdirSync(path.join(projectRoot, 'node_modules', 'dep-direct'), { recursive: true });
        fs.mkdirSync(path.join(projectRoot, 'node_modules', 'dep-transitive'), { recursive: true });

        fs.writeFileSync(
            path.join(projectRoot, 'node_modules', 'dep-transitive', 'package.json'),
            JSON.stringify({ name: 'dep-transitive', version: '1.0.0', main: 'index.js' }),
        );
        fs.writeFileSync(
            path.join(projectRoot, 'node_modules', 'dep-transitive', 'index.js'),
            'export const leaf = "v1";\n',
        );

        fs.writeFileSync(
            path.join(projectRoot, 'node_modules', 'dep-direct', 'package.json'),
            JSON.stringify({
                name: 'dep-direct',
                version: '1.0.0',
                main: 'index.js',
                dependencies: { 'dep-transitive': '^1.0.0' },
            }),
        );
        fs.writeFileSync(
            path.join(projectRoot, 'node_modules', 'dep-direct', 'index.js'),
            'import { leaf } from "dep-transitive";\nexport const direct = () => leaf;\n',
        );

        fs.writeFileSync(
            path.join(projectRoot, 'public', 'helper.js'),
            'export const helperVal = 42;\n',
        );
        fs.writeFileSync(
            path.join(projectRoot, 'public', 'lib.js'),
            'import { direct } from "dep-direct";\nimport { helperVal } from "./helper.js";\nexport { direct, helperVal };\n',
        );

        global.DATA_ROOT = dataRoot;
    });

    afterEach(() => {
        global.DATA_ROOT = previousDataRoot;
        jest.restoreAllMocks();
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    test('cache version stays identical across unrelated repo updates and changes when lib.js, local imports, or transitive deps change', () => {
        const entryPath = path.join(projectRoot, 'public', 'lib.js');

        const v1 = getWebpackCacheVersion({ entryPath, rootDir: projectRoot });
        // Unrelated files outside lib.js must not invalidate the bundle cache key.
        fs.writeFileSync(path.join(projectRoot, 'public', 'style.css'), 'body { color: red; }\n');
        const vAfterUnrelated = getWebpackCacheVersion({ entryPath, rootDir: projectRoot });
        expect(vAfterUnrelated).toBe(v1);

        // Changing a transitive dependency's package.json must invalidate the cache key.
        fs.writeFileSync(
            path.join(projectRoot, 'node_modules', 'dep-transitive', 'package.json'),
            JSON.stringify({ name: 'dep-transitive', version: '1.0.1', main: 'index.js' }),
        );
        const vAfterTransitiveBump = getWebpackCacheVersion({ entryPath, rootDir: projectRoot });
        expect(vAfterTransitiveBump).not.toBe(v1);

        // Changing a relative local helper imported by lib.js must invalidate the cache key.
        fs.writeFileSync(path.join(projectRoot, 'public', 'helper.js'), 'export const helperVal = 99;\n');
        const vAfterLocalEdit = getWebpackCacheVersion({ entryPath, rootDir: projectRoot });
        expect(vAfterLocalEdit).not.toBe(vAfterTransitiveBump);

        // Changing lib.js itself must invalidate the cache key.
        fs.appendFileSync(entryPath, '\nexport const extra = true;\n');
        const vAfterEntryEdit = getWebpackCacheVersion({ entryPath, rootDir: projectRoot });
        expect(vAfterEntryEdit).not.toBe(vAfterLocalEdit);
    });

    test('skips Webpack on matching pre-built output, rebuilds on corrupted/missing sentinel, and prunes stale directories', async () => {
        const entryPath = path.join(projectRoot, 'public', 'lib.js');
        const middleware = getWebpackServeMiddleware();

        // First run must compile and write the bundle + completion sentinel.
        const first = await middleware.runWebpackCompiler({ pruneCache: true, entryPath, rootDir: projectRoot });
        expect(first.skipped).toBe(false);
        expect(fs.existsSync(first.outputFilePath)).toBe(true);
        expect(fs.existsSync(`${first.outputFilePath}.meta.json`)).toBe(true);

        // Second run with unchanged inputs must skip Webpack completely.
        const second = await middleware.runWebpackCompiler({ pruneCache: true, entryPath, rootDir: projectRoot });
        expect(second.skipped).toBe(true);
        expect(second.cacheVersion).toBe(first.cacheVersion);

        // Truncating output/lib.js must fail sentinel size verification and force a clean rebuild.
        fs.truncateSync(first.outputFilePath, 10);
        const afterTruncate = await middleware.runWebpackCompiler({ pruneCache: true, entryPath, rootDir: projectRoot });
        expect(afterTruncate.skipped).toBe(false);
        expect(fs.statSync(afterTruncate.outputFilePath).size).toBeGreaterThan(10);

        // forceRebuild must bypass the cache hit.
        const forced = await middleware.runWebpackCompiler({ pruneCache: true, forceRebuild: true, entryPath, rootDir: projectRoot });
        expect(forced.skipped).toBe(false);

        // Updating lib.js must produce a new cache directory and prune the old directory.
        fs.appendFileSync(entryPath, '\nexport const added = 123;\n');
        const afterUpdate = await middleware.runWebpackCompiler({ pruneCache: true, entryPath, rootDir: projectRoot });
        expect(afterUpdate.skipped).toBe(false);
        expect(afterUpdate.cacheVersion).not.toBe(first.cacheVersion);

        const webpackDirs = fs.readdirSync(path.join(dataRoot, '_webpack'));
        expect(webpackDirs).toEqual([afterUpdate.cacheVersion]);
    });

    test('serves /lib.js from cached output path and passes non-matching requests to next()', async () => {
        const entryPath = path.join(projectRoot, 'public', 'lib.js');
        const middleware = getWebpackServeMiddleware();
        const compiled = await middleware.runWebpackCompiler({ pruneCache: true, entryPath, rootDir: projectRoot });

        const sendFile = jest.fn();
        const next = jest.fn();

        middleware({ method: 'GET', path: '/lib.js' }, { sendFile }, next);
        expect(sendFile).toHaveBeenCalledTimes(1);
        expect(sendFile).toHaveBeenCalledWith('lib.js', { root: path.dirname(compiled.outputFilePath) });
        expect(next).not.toHaveBeenCalled();

        middleware({ method: 'POST', path: '/lib.js' }, { sendFile }, next);
        middleware({ method: 'GET', path: '/script.js' }, { sendFile }, next);
        middleware({ method: 'GET', path: '/nested/lib.js' }, { sendFile }, next);
        expect(sendFile).toHaveBeenCalledTimes(1);
        expect(next).toHaveBeenCalledTimes(3);
    });
});
