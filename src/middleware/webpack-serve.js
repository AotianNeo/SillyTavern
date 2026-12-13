import fs from 'node:fs';
import path from 'node:path';
import writeFileAtomic from 'write-file-atomic';
import getPublicLibConfig, { getPublicLibBuildInfo } from '../../webpack.config.js';

/**
 * Verifies that a previously built bundle and its completion sentinel exist and match
 * the expected content-addressed cache version and exact byte size.
 * @param {string} outputFilePath Absolute path to output/lib.js
 * @param {string} metaFilePath Absolute path to output/lib.js.meta.json
 * @param {string} expectedCacheVersion Expected content-addressed cache version
 * @returns {boolean} True if the pre-built output can be reused safely
 */
function hasValidPrebuiltBundle(outputFilePath, metaFilePath, expectedCacheVersion) {
    try {
        const meta = JSON.parse(fs.readFileSync(metaFilePath, 'utf8'));
        if (meta?.cacheVersion !== expectedCacheVersion || typeof meta?.size !== 'number' || meta.size <= 0) {
            return false;
        }
        const stat = fs.statSync(outputFilePath);
        return stat.isFile() && stat.size === meta.size;
    } catch {
        return false;
    }
}

export default function getWebpackServeMiddleware() {
    /** @type {{ outputPath: string, outputFile: string } | null} */
    let cachedOutput = null;

    /**
     * Resolves and caches the compiled output directory and filename for request serving.
     * @returns {{ outputPath: string, outputFile: string }}
     */
    function getServedOutput() {
        if (!cachedOutput) {
            const info = getPublicLibBuildInfo();
            cachedOutput = { outputPath: info.outputPath, outputFile: info.outputFile };
        }
        return cachedOutput;
    }

    /**
     * A very spartan recreation of webpack-dev-middleware.
     * @param {import('express').Request} req Request object.
     * @param {import('express').Response} res Response object.
     * @param {import('express').NextFunction} next Next function.
     * @type {import('express').RequestHandler}
     */
    function devMiddleware(req, res, next) {
        if (req.method !== 'GET') {
            return next();
        }

        const parsedPath = path.parse(req.path);
        if (parsedPath.dir !== '/') {
            return next();
        }

        const { outputPath, outputFile } = getServedOutput();
        if (parsedPath.base === outputFile) {
            return res.sendFile(outputFile, { root: outputPath });
        }

        next();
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
        cachedOutput = { outputPath: buildInfo.outputPath, outputFile: buildInfo.outputFile };

        if (!forceRebuild && hasValidPrebuiltBundle(buildInfo.outputFilePath, buildInfo.metaFilePath, buildInfo.cacheVersion)) {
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

        // Remove any previous completion sentinel before rebuilding so an interrupted build
        // can never leave a stale valid marker next to a partially written bundle.
        try {
            fs.rmSync(buildInfo.metaFilePath, { force: true });
        } catch {
            // Ignore if directory or sentinel does not exist yet.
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
            compiler.run((error, stats) => {
                const output = stats?.toString(publicLibConfig.stats);
                if (output) {
                    console.log(output);
                    console.log();
                }

                if (!error && stats && !stats.hasErrors()) {
                    try {
                        const stat = fs.statSync(buildInfo.outputFilePath);
                        if (stat.isFile() && stat.size > 0) {
                            writeFileAtomic.sync(
                                buildInfo.metaFilePath,
                                JSON.stringify({ cacheVersion: buildInfo.cacheVersion, size: stat.size }),
                                'utf8',
                            );
                        }
                    } catch (metaError) {
                        console.error('Failed to write frontend bundle cache metadata:', metaError);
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
