import process from 'node:process';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import isDocker from 'is-docker';
import { serverDirectory } from './src/server-directory.js';
import { color } from './src/util.js';

const CACHE_SCHEMA_VERSION = 'st-lib-v2';
const DEFAULT_ENTRY_PATH = path.join(serverDirectory, 'public/lib.js');
const DEFAULT_CONFIG_PATH = fileURLToPath(import.meta.url);
const STATIC_IMPORT_RE = /\b(?:import|export)\s+(?:[^"'\n]+\s+from\s+)?["']([^"']+)["']/g;
const DYNAMIC_IMPORT_RE = /\b(?:import\s*\(|require\s*\()/;

const moduleRequire = createRequire(DEFAULT_CONFIG_PATH);

/**
 * Reads a package's version from its package.json path without loading its JS runtime.
 * @param {string} pkgJsonPath Absolute path to package.json
 * @returns {string} Package version or 'unknown'
 */
function readPackageVersion(pkgJsonPath) {
    try {
        const parsed = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
        return typeof parsed.version === 'string' ? parsed.version : 'unknown';
    } catch {
        return 'unknown';
    }
}

/**
 * Resolves metadata for webpack and its bundled terser-webpack-plugin without loading webpack itself.
 * @returns {{ webpackPkgPath: string | null, webpackVersion: string, terserPkgPath: string | null, terserVersion: string }}
 */
function getBundlerToolVersions() {
    let webpackPkgPath = null;
    let webpackVersion = 'unknown';
    let terserPkgPath = null;
    let terserVersion = 'default';

    try {
        webpackPkgPath = moduleRequire.resolve('webpack/package.json');
        webpackVersion = readPackageVersion(webpackPkgPath);
        const webpackRequire = createRequire(webpackPkgPath);
        terserPkgPath = webpackRequire.resolve('terser-webpack-plugin/package.json');
        terserVersion = readPackageVersion(terserPkgPath);
    } catch {
        // Fallback cleanly if terser-webpack-plugin is not directly resolvable.
    }

    return { webpackPkgPath, webpackVersion, terserPkgPath, terserVersion };
}

/**
 * Lazily loads webpack's bundled TerserPlugin only when a cold build is actually needed.
 * @param {string | null} webpackPkgPath Path to webpack/package.json
 * @returns {any | null} TerserPlugin constructor or null on fallback
 */
function loadTerserPlugin(webpackPkgPath) {
    if (!webpackPkgPath) {
        return null;
    }

    try {
        const webpackRequire = createRequire(webpackPkgPath);
        return webpackRequire('terser-webpack-plugin');
    } catch {
        return null;
    }
}

/**
 * Extracts the bare npm package name from an import specifier.
 * @param {string} specifier Module specifier
 * @returns {string | null} Package name, or null for relative/absolute paths
 */
function getPackageName(specifier) {
    if (!specifier || specifier.startsWith('.') || specifier.startsWith('/')) {
        return null;
    }

    const parts = specifier.split('/');
    if (specifier.startsWith('@')) {
        return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : null;
    }
    return parts[0];
}

/**
 * Resolves a local relative import path to an existing file.
 * @param {string} fromFile Importing file path
 * @param {string} specifier Relative module specifier
 * @returns {string | null} Resolved file path or null
 */
function resolveLocalImport(fromFile, specifier) {
    const base = path.resolve(path.dirname(fromFile), specifier);
    const candidates = [base, `${base}.js`, `${base}.mjs`, `${base}.cjs`, path.join(base, 'index.js')];

    for (const candidate of candidates) {
        try {
            if (fs.statSync(candidate).isFile()) {
                return candidate;
            }
        } catch {
            // Try next candidate.
        }
    }
    return null;
}

/**
 * Resolves the package.json path for an npm package from a given issuer file.
 * @param {string} pkgName Bare package name
 * @param {string} specifier Full import specifier
 * @param {string} fromFile Issuer file path
 * @param {string} rootDir Project root directory for node_modules fallback
 * @returns {string | null} Absolute path to package.json or null
 */
function resolvePackageJsonPath(pkgName, specifier, fromFile, rootDir) {
    const req = createRequire(fromFile);
    try {
        return req.resolve(`${pkgName}/package.json`);
    } catch {
        // Some packages restrict ./package.json in their exports map.
    }

    for (const target of [specifier, pkgName]) {
        try {
            let dir = path.dirname(req.resolve(target));
            while (dir !== path.dirname(dir)) {
                const candidate = path.join(dir, 'package.json');
                if (fs.existsSync(candidate)) {
                    const parsed = JSON.parse(fs.readFileSync(candidate, 'utf8'));
                    if (parsed.name === pkgName) {
                        return candidate;
                    }
                }
                dir = path.dirname(dir);
            }
        } catch {
            // Try next resolution strategy.
        }
    }

    const directFallback = path.join(rootDir, 'node_modules', ...pkgName.split('/'), 'package.json');
    if (fs.existsSync(directFallback)) {
        return directFallback;
    }

    return null;
}

/**
 * Walks the entry file, any relative local imports, and all direct + transitive npm package.json
 * files referenced by the frontend library bundle.
 * @param {string} entryPath Absolute path to the bundle entry file
 * @param {string} rootDir Project root directory
 * @returns {{ files: Array<[string, Buffer]>, packages: Array<[string, Buffer]>, complete: boolean }}
 */
function collectBundleInputs(entryPath, rootDir) {
    /** @type {Map<string, Buffer>} */
    const visitedFiles = new Map();
    /** @type {Map<string, Buffer>} */
    const visitedPackages = new Map();
    /** @type {Array<{ pkgName: string, specifier: string, fromFile: string }>} */
    const packageQueue = [];
    const fileQueue = [path.resolve(entryPath)];
    let complete = true;

    while (fileQueue.length > 0) {
        const currentFile = fileQueue.shift();
        if (!currentFile || visitedFiles.has(currentFile)) {
            continue;
        }

        let content;
        try {
            content = fs.readFileSync(currentFile);
        } catch {
            complete = false;
            continue;
        }

        visitedFiles.set(currentFile, content);
        const source = content.toString('utf8');
        if (DYNAMIC_IMPORT_RE.test(source)) {
            complete = false;
        }

        for (const match of source.matchAll(STATIC_IMPORT_RE)) {
            const specifier = match[1];
            const pkgName = getPackageName(specifier);
            if (pkgName) {
                packageQueue.push({ pkgName, specifier, fromFile: currentFile });
            } else if (specifier.startsWith('.')) {
                const localTarget = resolveLocalImport(currentFile, specifier);
                if (localTarget) {
                    fileQueue.push(localTarget);
                } else {
                    complete = false;
                }
            } else {
                complete = false;
            }
        }
    }

    while (packageQueue.length > 0) {
        const item = packageQueue.shift();
        if (!item) {
            continue;
        }

        const pkgJsonPath = resolvePackageJsonPath(item.pkgName, item.specifier, item.fromFile, rootDir);
        if (!pkgJsonPath) {
            complete = false;
            continue;
        }

        if (visitedPackages.has(pkgJsonPath)) {
            continue;
        }

        let rawPkgJson;
        try {
            rawPkgJson = fs.readFileSync(pkgJsonPath);
        } catch {
            complete = false;
            continue;
        }

        visitedPackages.set(pkgJsonPath, rawPkgJson);

        try {
            const parsed = JSON.parse(rawPkgJson.toString('utf8'));
            for (const depName of Object.keys(parsed.dependencies || {})) {
                packageQueue.push({ pkgName: depName, specifier: depName, fromFile: pkgJsonPath });
            }
        } catch {
            complete = false;
        }
    }

    const toSortedEntries = (map) => [...map.entries()]
        .map(([absPath, buf]) => [path.relative(rootDir, absPath).split(path.sep).join('/'), buf])
        .sort(([a], [b]) => a.localeCompare(b));

    return {
        files: toSortedEntries(visitedFiles),
        packages: toSortedEntries(visitedPackages),
        complete,
    };
}

/**
 * Generates a content-addressed cache version string based only on inputs that affect
 * the compiled public/lib.js bundle (entry source, local imports, resolved frontend
 * dependency package.json files, webpack config, and bundler versions).
 * Falls back to hashing package-lock.json / fallbackSeed if any import cannot be resolved.
 * @param {object} [options] Optional overrides (primarily for testing)
 * @param {string} [options.entryPath] Path to the entry file
 * @param {string} [options.configPath] Path to webpack.config.js
 * @param {string} [options.rootDir] Project root directory
 * @param {string} [options.fallbackSeed] Optional extra seed used only when resolution is incomplete
 * @returns {string} 16-char hex cache version string
 */
export function getWebpackCacheVersion({
    entryPath = DEFAULT_ENTRY_PATH,
    configPath = DEFAULT_CONFIG_PATH,
    rootDir = serverDirectory,
    fallbackSeed = '',
} = {}) {
    const { webpackVersion, terserVersion } = getBundlerToolVersions();
    const inputs = collectBundleInputs(entryPath, rootDir);

    const hash = crypto.createHash('shake256', { outputLength: 8 });
    hash.update(JSON.stringify([CACHE_SCHEMA_VERSION, webpackVersion, terserVersion]));

    try {
        hash.update('\0config\0');
        hash.update(fs.readFileSync(configPath));
    } catch {
        hash.update('\0config-missing\0');
    }

    for (const [relPath, buf] of inputs.files) {
        hash.update(`\0file:${relPath}\0`);
        hash.update(buf);
    }

    for (const [relPath, buf] of inputs.packages) {
        hash.update(`\0pkg:${relPath}\0`);
        hash.update(buf);
    }

    if (!inputs.complete) {
        const lockfilePath = path.join(rootDir, 'package-lock.json');
        if (fs.existsSync(lockfilePath)) {
            hash.update('\0lockfile\0');
            hash.update(fs.readFileSync(lockfilePath));
        }
        const rootPkgPath = path.join(rootDir, 'package.json');
        if (fs.existsSync(rootPkgPath)) {
            hash.update('\0rootpkg\0');
            hash.update(fs.readFileSync(rootPkgPath));
        }
        if (fallbackSeed) {
            hash.update(`\0seed:${fallbackSeed}\0`);
        }
    }

    return hash.digest('hex');
}

/**
 * Prune old Webpack cache directories that do not match the current cache version.
 * @param {string} webpackRoot The root directory where Webpack caches are stored.
 * @param {string} currentCacheVersion The current cache version to keep.
 */
function pruneWebpackCache(webpackRoot, currentCacheVersion) {
    try {
        if (!fs.existsSync(webpackRoot)) {
            return;
        }

        const cacheDirectories = fs.readdirSync(webpackRoot, { withFileTypes: true })
            .filter(dirent => dirent.isDirectory())
            .map(dirent => dirent.name);

        for (const dir of cacheDirectories) {
            const dirPath = path.join(webpackRoot, dir);
            if (dir !== currentCacheVersion) {
                try {
                    fs.rmSync(dirPath, { recursive: true, force: true });
                    console.debug(`Removed outdated cache directory: ${color.yellow(dir)}`);
                } catch (error) {
                    console.error(`Failed to remove Webpack cache directory: ${color.red(dir)}`, error);
                }
            }
        }
    } catch (error) {
        console.error('Failed to read Webpack cache directories for pruning.', error);
    }
}

/**
 * Resolves the root directory where Webpack outputs are stored.
 * @param {boolean} forceDist Whether to force the /dist/_webpack directory
 * @returns {string} Absolute path to the _webpack root directory
 */
function resolveWebpackRoot(forceDist) {
    if (forceDist || isDocker()) {
        return path.resolve(process.cwd(), 'dist', '_webpack');
    }

    if (typeof globalThis.DATA_ROOT === 'string') {
        return path.resolve(globalThis.DATA_ROOT, '_webpack');
    }

    throw new Error('DATA_ROOT variable is not set.');
}

/**
 * Computes build metadata and output paths without instantiating Webpack or TerserPlugin.
 * @param {object} [options] Configuration options
 * @param {boolean} [options.forceDist=false] Whether to force the use of the /dist folder
 * @param {boolean} [options.pruneCache=false] Whether to prune old cache directories
 * @param {string} [options.entryPath] Optional entry path override
 * @param {string} [options.configPath] Optional config path override
 * @param {string} [options.rootDir] Optional project root override
 * @returns {{ webpackRoot: string, cacheVersion: string, outputPath: string, outputFile: string, outputFilePath: string, metaFilePath: string }}
 */
export function getPublicLibBuildInfo({
    forceDist = false,
    pruneCache = false,
    entryPath = DEFAULT_ENTRY_PATH,
    configPath = DEFAULT_CONFIG_PATH,
    rootDir = serverDirectory,
} = {}) {
    const webpackRoot = resolveWebpackRoot(forceDist);
    const cacheVersion = getWebpackCacheVersion({ entryPath, configPath, rootDir });
    const outputPath = path.join(webpackRoot, cacheVersion, 'output');
    const outputFile = 'lib.js';
    const outputFilePath = path.join(outputPath, outputFile);
    const metaFilePath = path.join(outputPath, `${outputFile}.meta.json`);

    if (pruneCache) {
        pruneWebpackCache(webpackRoot, cacheVersion);
    }

    return {
        webpackRoot,
        cacheVersion,
        outputPath,
        outputFile,
        outputFilePath,
        metaFilePath,
    };
}

/**
 * Get the Webpack configuration for the public/lib.js file.
 * 1. Docker has got the output file pre-baked in /dist/_webpack.
 * 2. Non-Docker environments use the global DATA_ROOT variable to determine the output directory.
 * @param {object} [options] Configuration options.
 * @param {boolean} [options.forceDist=false] Whether to force the use of the /dist folder.
 * @param {boolean} [options.pruneCache=false] Whether to prune old cache directories.
 * @param {string} [options.entryPath] Optional entry path override.
 * @param {string} [options.configPath] Optional config path override.
 * @param {string} [options.rootDir] Optional project root override.
 * @returns {import('webpack').Configuration}
 * @throws {Error} If the DATA_ROOT variable is not set.
 */
export default function getPublicLibConfig({
    forceDist = false,
    pruneCache = false,
    entryPath = DEFAULT_ENTRY_PATH,
    configPath = DEFAULT_CONFIG_PATH,
    rootDir = serverDirectory,
} = {}) {
    const { outputPath, outputFile } = getPublicLibBuildInfo({
        forceDist,
        pruneCache,
        entryPath,
        configPath,
        rootDir,
    });
    const { webpackPkgPath } = getBundlerToolVersions();
    const TerserPlugin = loadTerserPlugin(webpackPkgPath);

    /** @type {import('webpack').Configuration['optimization']} */
    const optimization = TerserPlugin
        ? {
            minimize: true,
            minimizer: [
                new TerserPlugin({
                    extractComments: false,
                    terserOptions: {
                        // Skip expensive multi-pass AST compression on already-published vendor libs
                        // while preserving mangling, whitespace stripping, and license comments.
                        compress: false,
                        mangle: true,
                        format: {
                            comments: 'some',
                        },
                    },
                }),
            ],
        }
        : undefined;

    return {
        mode: 'production',
        entry: entryPath,
        // Pre-built output is content-addressed and reused directly by webpack-serve,
        // so writing a multi-megabyte gzipped Webpack pack cache on cold builds is redundant.
        cache: false,
        devtool: false,
        watch: false,
        module: {},
        ...(optimization ? { optimization } : {}),
        stats: {
            preset: 'minimal',
            assets: false,
            modules: false,
            colors: true,
            timings: true,
        },
        experiments: {
            outputModule: true,
        },
        performance: {
            hints: false,
        },
        output: {
            path: outputPath,
            filename: outputFile,
            libraryTarget: 'module',
        },
    };
}
