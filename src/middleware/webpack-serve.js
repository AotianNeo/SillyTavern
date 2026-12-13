import fs from 'node:fs';
import zlib from 'node:zlib';
import { promisify } from 'node:util';
import writeFileAtomic from 'write-file-atomic';
import getPublicLibConfig, { getPublicLibBuildInfo } from '../../webpack.config.js';

const brotliCompressAsync = promisify(zlib.brotliCompress);
const gzipAsync = promisify(zlib.gzip);

const BROTLI_OPTIONS = {
    params: {
        [zlib.constants.BROTLI_PARAM_QUALITY]: 11,
        [zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_TEXT,
    },
};
const GZIP_OPTIONS = { level: 9 };

/**
 * Reads and verifies the pre-built bundle metadata and main output file size.
 * @param {string} outputFilePath Absolute path to output/lib.js
 * @param {string} metaFilePath Absolute path to output/lib.js.meta.json
 * @param {string} expectedCacheVersion Expected content-addressed cache version
 * @returns {{ cacheVersion: string, size: number, brSize?: number, gzSize?: number } | null} Verified metadata or null
 */
function readValidPrebuiltMeta(outputFilePath, metaFilePath, expectedCacheVersion) {
    try {
        const meta = JSON.parse(fs.readFileSync(metaFilePath, 'utf8'));
        if (meta?.cacheVersion !== expectedCacheVersion || typeof meta?.size !== 'number' || meta.size <= 0) {
            return null;
        }
        const stat = fs.statSync(outputFilePath);
        if (!stat.isFile() || stat.size !== meta.size) {
            return null;
        }
        return meta;
    } catch {
        return null;
    }
}

/**
 * Checks whether a sidecar file exists on disk with the expected exact byte size.
 * @param {string} filePath Absolute path to sidecar file
 * @param {number | undefined} expectedSize Expected byte size
 * @returns {boolean}
 */
function hasMatchingFileSize(filePath, expectedSize) {
    if (typeof expectedSize !== 'number' || expectedSize <= 0) {
        return false;
    }
    try {
        const stat = fs.statSync(filePath);
        return stat.isFile() && stat.size === expectedSize;
    } catch {
        return false;
    }
}

/**
 * Compresses the compiled bundle into .br (Brotli quality 11) and .gz (gzip level 9) sidecars
 * and updates lib.js.meta.json with all verified byte sizes.
 * @param {string} outputFilePath Absolute path to output/lib.js
 * @param {string} metaFilePath Absolute path to output/lib.js.meta.json
 * @param {string} cacheVersion Content-addressed cache version
 * @param {Buffer} [existingRawBuffer] Optional already-loaded raw bundle buffer
 * @returns {Promise<{ cacheVersion: string, raw: Buffer, br: Buffer | null, gz: Buffer | null } | null>}
 */
async function buildAndWritePrecompressedBundle(outputFilePath, metaFilePath, cacheVersion, existingRawBuffer) {
    const raw = existingRawBuffer ?? await fs.promises.readFile(outputFilePath);
    if (!raw || raw.length === 0) {
        return null;
    }

    const [br, gz] = await Promise.all([
        brotliCompressAsync(raw, BROTLI_OPTIONS),
        gzipAsync(raw, GZIP_OPTIONS),
    ]);

    const brPath = `${outputFilePath}.br`;
    const gzPath = `${outputFilePath}.gz`;

    await Promise.all([
        writeFileAtomic(brPath, br),
        writeFileAtomic(gzPath, gz),
    ]);

    const meta = {
        cacheVersion,
        size: raw.length,
        brSize: br.length,
        gzSize: gz.length,
    };
    await writeFileAtomic(metaFilePath, JSON.stringify(meta), 'utf8');

    return { cacheVersion, raw, br, gz };
}

/**
 * Loads an existing pre-built bundle and its pre-compressed sidecars into memory,
 * lazily generating missing .br/.gz sidecars on cache hits.
 * @param {string} outputFilePath Absolute path to output/lib.js
 * @param {string} metaFilePath Absolute path to output/lib.js.meta.json
 * @param {{ cacheVersion: string, size: number, brSize?: number, gzSize?: number }} meta Verified metadata
 * @returns {Promise<{ cacheVersion: string, raw: Buffer, br: Buffer | null, gz: Buffer | null } | null>}
 */
async function loadOrPopulatePrecompressedBundle(outputFilePath, metaFilePath, meta) {
    const brPath = `${outputFilePath}.br`;
    const gzPath = `${outputFilePath}.gz`;

    if (hasMatchingFileSize(brPath, meta.brSize) && hasMatchingFileSize(gzPath, meta.gzSize)) {
        const [raw, br, gz] = await Promise.all([
            fs.promises.readFile(outputFilePath),
            fs.promises.readFile(brPath),
            fs.promises.readFile(gzPath),
        ]);
        return { cacheVersion: meta.cacheVersion, raw, br, gz };
    }

    const raw = await fs.promises.readFile(outputFilePath);
    try {
        return await buildAndWritePrecompressedBundle(outputFilePath, metaFilePath, meta.cacheVersion, raw);
    } catch (error) {
        console.error('Failed to lazily pre-compress cached frontend bundle:', error);
        return { cacheVersion: meta.cacheVersion, raw, br: null, gz: null };
    }
}

/**
 * Negotiates preferred content encoding (br > gzip > identity) from Accept-Encoding header.
 * @param {string | string[] | undefined} acceptEncoding Request Accept-Encoding header
 * @param {boolean} hasBr Whether a pre-compressed brotli buffer is available
 * @param {boolean} hasGz Whether a pre-compressed gzip buffer is available
 * @returns {'br' | 'gzip' | 'identity'}
 */
function negotiateEncoding(acceptEncoding, hasBr, hasGz) {
    if (!acceptEncoding) {
        return 'identity';
    }
    const raw = Array.isArray(acceptEncoding) ? acceptEncoding.join(',') : String(acceptEncoding);
    let acceptsBr = false;
    let acceptsGz = false;

    for (const part of raw.split(',')) {
        const [tokenRaw, ...params] = part.trim().toLowerCase().split(';');
        const token = tokenRaw.trim();
        if (token !== 'br' && token !== 'gzip') {
            continue;
        }
        let q = 1;
        for (const param of params) {
            const trimmed = param.trim();
            if (trimmed.startsWith('q=')) {
                const parsed = Number.parseFloat(trimmed.slice(2));
                if (!Number.isNaN(parsed)) {
                    q = parsed;
                }
            }
        }
        if (q > 0) {
            if (token === 'br') acceptsBr = true;
            if (token === 'gzip') acceptsGz = true;
        }
    }

    if (hasBr && acceptsBr) return 'br';
    if (hasGz && acceptsGz) return 'gzip';
    return 'identity';
}

/**
 * Checks whether an HTTP If-None-Match header matches the given ETag.
 * @param {string | string[] | undefined} ifNoneMatch Request If-None-Match header
 * @param {string} etag Quoted strong ETag value
 * @returns {boolean}
 */
function matchesIfNoneMatch(ifNoneMatch, etag) {
    if (!ifNoneMatch) {
        return false;
    }
    const raw = Array.isArray(ifNoneMatch) ? ifNoneMatch.join(',') : String(ifNoneMatch);
    if (raw.trim() === '*') {
        return true;
    }
    for (const candidate of raw.split(',')) {
        const tag = candidate.trim();
        if (tag === etag || tag === `W/${etag}`) {
            return true;
        }
    }
    return false;
}

export default function getWebpackServeMiddleware() {
    /** @type {{ outputPath: string, outputFile: string, outputFilePath: string, metaFilePath: string, cacheVersion: string } | null} */
    let cachedOutput = null;
    /** @type {{ cacheVersion: string, raw: Buffer, br: Buffer | null, gz: Buffer | null } | null} */
    let cachedBundle = null;

    /**
     * Resolves and caches the compiled output directory and filename for request serving.
     * @returns {{ outputPath: string, outputFile: string, outputFilePath: string, metaFilePath: string, cacheVersion: string }}
     */
    function getServedOutput() {
        if (!cachedOutput) {
            const info = getPublicLibBuildInfo();
            cachedOutput = {
                outputPath: info.outputPath,
                outputFile: info.outputFile,
                outputFilePath: info.outputFilePath,
                metaFilePath: info.metaFilePath,
                cacheVersion: info.cacheVersion,
            };
        }
        return cachedOutput;
    }

    /**
     * Lazily loads pre-compressed buffers from disk if middleware is hit before runWebpackCompiler populates them.
     * @param {{ outputFilePath: string, metaFilePath: string, cacheVersion: string }} output
     * @returns {{ cacheVersion: string, raw: Buffer, br: Buffer | null, gz: Buffer | null } | null}
     */
    function getInMemoryBundle(output) {
        if (cachedBundle && cachedBundle.cacheVersion === output.cacheVersion) {
            return cachedBundle;
        }
        const meta = readValidPrebuiltMeta(output.outputFilePath, output.metaFilePath, output.cacheVersion);
        if (!meta) {
            return null;
        }
        try {
            const raw = fs.readFileSync(output.outputFilePath);
            const brPath = `${output.outputFilePath}.br`;
            const gzPath = `${output.outputFilePath}.gz`;
            const br = hasMatchingFileSize(brPath, meta.brSize) ? fs.readFileSync(brPath) : null;
            const gz = hasMatchingFileSize(gzPath, meta.gzSize) ? fs.readFileSync(gzPath) : null;
            cachedBundle = { cacheVersion: meta.cacheVersion, raw, br, gz };
            return cachedBundle;
        } catch {
            return null;
        }
    }

    /**
     * A very spartan recreation of webpack-dev-middleware with pre-compressed memory serving and 0-syscall 304s.
     * @param {import('express').Request} req Request object.
     * @param {import('express').Response} res Response object.
     * @param {import('express').NextFunction} next Next function.
     * @type {import('express').RequestHandler}
     */
    function devMiddleware(req, res, next) {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
            return next();
        }

        const output = getServedOutput();
        if (req.path !== '/' + output.outputFile) {
            return next();
        }

        // Preserve compatibility with lightweight unit-test response mocks that only implement sendFile()
        if (typeof res.setHeader !== 'function' || typeof res.end !== 'function') {
            return res.sendFile(output.outputFile, { root: output.outputPath });
        }

        const bundle = getInMemoryBundle(output);
        if (!bundle) {
            return res.sendFile(output.outputFile, { root: output.outputPath });
        }

        const encoding = negotiateEncoding(req.headers?.['accept-encoding'], Boolean(bundle.br), Boolean(bundle.gz));
        const etag = `"${bundle.cacheVersion}-${encoding}"`;

        res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
        res.setHeader('Cache-Control', 'public, no-cache');
        res.setHeader('Vary', 'Accept-Encoding');
        res.setHeader('ETag', etag);

        if (encoding !== 'identity') {
            res.setHeader('Content-Encoding', encoding);
        }

        if (matchesIfNoneMatch(req.headers?.['if-none-match'], etag)) {
            res.statusCode = 304;
            return res.end();
        }

        const payload = encoding === 'br'
            ? bundle.br
            : (encoding === 'gzip' ? bundle.gz : bundle.raw);

        res.setHeader('Content-Length', payload.length);
        res.statusCode = 200;

        if (req.method === 'HEAD') {
            return res.end();
        }

        return res.end(payload);
    }

    /**
     * Wait until Webpack is done compiling, or reuse the verified content-addressed output directly.
     * @param {object} [param] Parameters.
     * @param {boolean} [param.forceDist=false] Whether to force the use of the /dist folder.
     * @param {boolean} [param.pruneCache=false] Whether to prune old cache directories before compiling.
     * @param {boolean} [param.forceRebuild=false] Whether to bypass the pre-built bundle check.
     * @param {string} [param.entryPath] Optional entry path override.
     * @param {string} [param.configPath] Optional config path override.
     * @param {string} [param.rootDir] Optional project root override.
     * @returns {Promise<{ skipped: boolean, cacheVersion: string, outputFilePath: string }>}
     */
    devMiddleware.runWebpackCompiler = async ({
        forceDist = false,
        pruneCache = false,
        forceRebuild = false,
        entryPath,
        configPath,
        rootDir,
    } = {}) => {
        const startedAt = performance.now();
        const buildInfo = getPublicLibBuildInfo({
            forceDist,
            pruneCache,
            ...(entryPath ? { entryPath } : {}),
            ...(configPath ? { configPath } : {}),
            ...(rootDir ? { rootDir } : {}),
        });
        cachedOutput = {
            outputPath: buildInfo.outputPath,
            outputFile: buildInfo.outputFile,
            outputFilePath: buildInfo.outputFilePath,
            metaFilePath: buildInfo.metaFilePath,
            cacheVersion: buildInfo.cacheVersion,
        };
        cachedBundle = null;

        const existingMeta = !forceRebuild
            ? readValidPrebuiltMeta(buildInfo.outputFilePath, buildInfo.metaFilePath, buildInfo.cacheVersion)
            : null;

        if (existingMeta) {
            try {
                cachedBundle = await loadOrPopulatePrecompressedBundle(
                    buildInfo.outputFilePath,
                    buildInfo.metaFilePath,
                    existingMeta,
                );
            } catch (loadError) {
                console.error('Failed to load cached frontend bundle into memory:', loadError);
            }

            const elapsedMs = Math.max(1, Math.round(performance.now() - startedAt));
            console.log();
            console.log(`Frontend libraries are up to date (cache ${buildInfo.cacheVersion}, ${elapsedMs} ms).`);
            console.log();
            return {
                skipped: true,
                cacheVersion: buildInfo.cacheVersion,
                outputFilePath: buildInfo.outputFilePath,
            };
        }

        // Remove any previous completion sentinel and compressed sidecars before rebuilding so an interrupted build
        // can never leave a stale valid marker next to a partially written bundle.
        for (const staleFile of [buildInfo.metaFilePath, `${buildInfo.outputFilePath}.br`, `${buildInfo.outputFilePath}.gz`]) {
            try {
                fs.rmSync(staleFile, { force: true });
            } catch {
                // Ignore if directory or file does not exist yet.
            }
        }

        console.log();
        console.log('Compiling frontend libraries...');

        const [{ default: webpack }, publicLibConfig] = await Promise.all([
            import('webpack'),
            Promise.resolve(getPublicLibConfig({
                forceDist,
                pruneCache: false,
                ...(entryPath ? { entryPath } : {}),
                ...(configPath ? { configPath } : {}),
                ...(rootDir ? { rootDir } : {}),
            })),
        ]);
        const compiler = webpack(publicLibConfig);

        return new Promise((resolve) => {
            compiler.run(async (error, stats) => {
                const output = stats?.toString(publicLibConfig.stats);
                if (output) {
                    console.log(output);
                    console.log();
                }

                if (!error && stats && !stats.hasErrors()) {
                    try {
                        cachedBundle = await buildAndWritePrecompressedBundle(
                            buildInfo.outputFilePath,
                            buildInfo.metaFilePath,
                            buildInfo.cacheVersion,
                        );
                    } catch (metaError) {
                        console.error('Failed to pre-compress or write frontend bundle cache metadata:', metaError);
                    }
                }

                compiler.close(() => {
                    resolve({
                        skipped: false,
                        cacheVersion: buildInfo.cacheVersion,
                        outputFilePath: buildInfo.outputFilePath,
                    });
                });
            });
        });
    };

    return devMiddleware;
}
