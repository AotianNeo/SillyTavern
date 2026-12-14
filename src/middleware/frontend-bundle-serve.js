import path from 'node:path';
import { getConfigValue } from '../util.js';

/**
 * Negotiates preferred content encoding (br > gzip > identity) from Accept-Encoding header.
 * @param {string | string[] | undefined} acceptEncoding Request Accept-Encoding header
 * @param {boolean} hasBr Whether a pre-compressed brotli buffer is available
 * @param {boolean} hasGz Whether a pre-compressed gzip buffer is available
 * @returns {'br' | 'gzip' | 'identity'}
 */
function negotiateEncoding(acceptEncoding, hasBr, hasGz) {
    if (!acceptEncoding || (!hasBr && !hasGz)) {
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

/**
 * Sends a pre-compressed in-memory asset with strong ETag, 0-syscall 304, and HEAD support.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {{ contentType: string, cacheControl: string, etagBase: string, raw: Buffer, br: Buffer | null, gz: Buffer | null }} asset
 */
function sendMemoryAsset(req, res, asset) {
    const encoding = negotiateEncoding(req.headers?.['accept-encoding'], Boolean(asset.br), Boolean(asset.gz));
    const etag = `"fb-${asset.etagBase}-${encoding}"`;

    res.setHeader('Content-Type', asset.contentType);
    res.setHeader('Cache-Control', asset.cacheControl);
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
        ? asset.br
        : (encoding === 'gzip' ? asset.gz : asset.raw);

    res.setHeader('Content-Length', payload.length);
    res.statusCode = 200;

    if (req.method === 'HEAD') {
        return res.end();
    }

    return res.end(payload);
}

/**
 * Creates Express middleware for serving bundled frontend JS/CSS assets,
 * live ESM compatibility shims, and pre-compressed transformed index.html.
 * Gracefully falls back to raw public/ files if bundling is disabled or unavailable.
 * @param {object} options
 * @param {string} options.publicDirectory Absolute path to public/
 */
export default function getFrontendBundleServeMiddleware({ publicDirectory }) {
    /** @type {{ cacheVersion: string, assets: Map<string, any>, indexHtml: { etagBase: string, raw: Buffer, br: Buffer | null, gz: Buffer | null } } | null} */
    let activeBundle = null;

    /**
     * Express middleware intercepting bundled /dist/* assets, pre-bundled built-in extensions,
     * and live ESM re-export shims for third-party plugin & dynamic import compatibility.
     * @param {import('express').Request} req
     * @param {import('express').Response} res
     * @param {import('express').NextFunction} next
     */
    function frontendBundleMiddleware(req, res, next) {
        if (!activeBundle || (req.method !== 'GET' && req.method !== 'HEAD')) {
            return next();
        }

        const asset = activeBundle.assets.get(req.path);
        if (!asset) {
            return next();
        }

        return sendMemoryAsset(req, res, asset);
    }

    /**
     * Serves the pre-compressed transformed index.html from memory when bundling is active,
     * falling back to public/index.html otherwise.
     * @param {import('express').Request} req
     * @param {import('express').Response} res
     */
    frontendBundleMiddleware.serveIndexHtml = (req, res) => {
        if (activeBundle?.indexHtml && typeof res.setHeader === 'function' && typeof res.end === 'function') {
            return sendMemoryAsset(req, res, {
                contentType: 'text/html; charset=utf-8',
                cacheControl: 'public, no-cache',
                ...activeBundle.indexHtml,
            });
        }
        return res.sendFile('index.html', { root: publicDirectory });
    };

    /**
     * Compiles or loads the content-addressed frontend bundle cache.
     * @param {object} [params]
     * @param {boolean} [params.forceRebuild=false]
     * @param {boolean} [params.pruneCache=true]
     * @returns {Promise<{ enabled: boolean, skipped?: boolean, cacheVersion?: string, elapsedMs?: number }>}
     */
    frontendBundleMiddleware.runFrontendBundler = async ({ forceRebuild = false, pruneCache = true } = {}) => {
        const enabled = !!getConfigValue('performance.bundleFrontend', true, 'boolean');
        if (!enabled) {
            activeBundle = null;
            return { enabled: false };
        }

        try {
            const { buildFrontendBundles } = await import('../frontend-bundler.js');
            const cacheRoot = path.resolve(globalThis.DATA_ROOT, '_frontend-bundle');
            const result = await buildFrontendBundles({
                publicDir: publicDirectory,
                cacheRoot,
                forceRebuild,
                pruneCache,
            });
            activeBundle = {
                cacheVersion: result.cacheVersion,
                assets: result.assets,
                indexHtml: result.indexHtml,
            };
            if (result.skipped) {
                console.log(`Frontend app bundle is up to date (cache ${result.cacheVersion}, ${result.elapsedMs} ms).`);
            } else {
                console.log(`Compiled frontend app bundles (cache ${result.cacheVersion}, ${result.elapsedMs} ms).`);
            }
            return {
                enabled: true,
                skipped: result.skipped,
                cacheVersion: result.cacheVersion,
                elapsedMs: result.elapsedMs,
            };
        } catch (error) {
            activeBundle = null;
            console.warn('Frontend bundler unavailable; falling back to unbundled static assets:', error?.message || error);
            return { enabled: false };
        }
    };

    return frontendBundleMiddleware;
}
