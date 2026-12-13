import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import storage from 'node-persist';

import { getConfigValue } from './util.js';
import { getUserDirectoriesList } from './users.js';

/**
 * Checks whether the character disk cache is enabled in configuration.
 * @returns {boolean} True if disk cache is enabled
 */
function isDiskCacheEnabled() {
    return !!getConfigValue('performance.useDiskCache', true, 'boolean');
}

/**
 * Runs an async worker over an array of items with bounded concurrency.
 * @template T
 * @param {T[]} items Items to process
 * @param {number} concurrency Maximum concurrent executions
 * @param {(item: T) => Promise<void>} worker Async worker callback
 * @returns {Promise<void>}
 */
async function runWithConcurrency(items, concurrency, worker) {
    if (items.length === 0) {
        return;
    }

    let nextIndex = 0;
    const workerCount = Math.min(concurrency, items.length);
    const workers = Array.from({ length: workerCount }, async () => {
        while (nextIndex < items.length) {
            const currentIndex = nextIndex++;
            await worker(items[currentIndex]);
        }
    });

    await Promise.all(workers);
}

/**
 * Builds the cache key for the specified image file from an existing fs.Stats object.
 * @param {string} inputFile - Path to the image file
 * @param {fs.Stats} stat - File stats
 * @returns {string} - Cache key
 */
export function getCacheKeyFromStat(inputFile, stat) {
    return `${inputFile}-${stat.mtimeMs}`;
}

/**
 * Gets the cache key for the specified image file.
 * @param {string} inputFile - Path to the image file
 * @returns {string} - Cache key
 */
export function getCacheKey(inputFile) {
    try {
        const stat = fs.statSync(inputFile);
        return getCacheKeyFromStat(inputFile, stat);
    } catch {
        return inputFile;
    }
}

export class DiskCache {
    /**
     * @type {string}
     * @readonly
     */
    static DIRECTORY = 'characters';

    /**
     * @type {number}
     * @readonly
     */
    static SYNC_INTERVAL = 5 * 60 * 1000;

    /**
     * @type {number}
     * @readonly
     */
    static VERIFY_CONCURRENCY = 32;

    /** @type {import('node-persist').LocalStorage | undefined} */
    #instance;

    /** @type {Promise<import('node-persist').LocalStorage> | null} */
    #initPromise = null;

    /** @type {NodeJS.Timeout | undefined} */
    #syncInterval;

    /**
     * Queue of user handles to sync.
     * @type {Set<string>}
     * @readonly
     */
    syncQueue = new Set();

    /**
     * Path to the cache directory.
     * @returns {string}
     */
    get cachePath() {
        return path.join(globalThis.DATA_ROOT, '_cache', DiskCache.DIRECTORY);
    }

    /**
     * Returns the list of hashed keys in the cache.
     * @returns {string[]}
     */
    get hashedKeys() {
        if (!fs.existsSync(this.cachePath)) {
            return [];
        }
        return fs.readdirSync(this.cachePath);
    }

    /**
     * Processes the synchronization queue.
     * @returns {Promise<void>}
     */
    async #syncCacheEntries() {
        try {
            if (!isDiskCacheEnabled() || this.syncQueue.size === 0) {
                return;
            }

            this.syncQueue.clear();
            const directories = await getUserDirectoriesList();

            await this.verify(directories);
        } catch (error) {
            console.error('Error while synchronizing cache entries:', error);
        }
    }

    /**
     * Gets the disk cache instance.
     * @returns {Promise<import('node-persist').LocalStorage>}
     */
    async instance() {
        if (this.#instance) {
            return this.#instance;
        }

        if (!this.#initPromise) {
            this.#initPromise = (async () => {
                const instance = storage.create({
                    dir: this.cachePath,
                    ttl: false,
                    forgiveParseErrors: true,
                    expiredInterval: 0,
                    writeQueue: false,
                    // @ts-ignore
                    maxFileDescriptors: 100,
                });
                await instance.init();
                this.#instance = instance;
                this.#syncInterval = setInterval(this.#syncCacheEntries.bind(this), DiskCache.SYNC_INTERVAL);
                this.#syncInterval.unref?.();
                return instance;
            })().catch((error) => {
                this.#initPromise = null;
                throw error;
            });
        }

        return this.#initPromise;
    }

    /**
     * Verifies disk cache entries and prunes orphaned files.
     * @param {import('./users.js').UserDirectoryList[]} directoriesList List of user directories
     * @returns {Promise<void>}
     */
    async verify(directoriesList) {
        try {
            if (!isDiskCacheEnabled()) {
                return;
            }

            /** @type {string[]} */
            let cachedKeys;
            try {
                cachedKeys = await fs.promises.readdir(this.cachePath);
            } catch (error) {
                if (error?.code === 'ENOENT') {
                    return;
                }
                throw error;
            }

            if (cachedKeys.length === 0) {
                return;
            }

            const filePaths = [];
            await Promise.all(directoriesList.map(async (dir) => {
                try {
                    const files = await fs.promises.readdir(dir.characters, { withFileTypes: true });
                    for (const file of files) {
                        if (file.isFile() && path.extname(file.name) === '.png') {
                            filePaths.push(path.join(dir.characters, file.name));
                        }
                    }
                } catch (error) {
                    if (error?.code !== 'ENOENT') {
                        throw error;
                    }
                }
            }));

            const validKeys = new Set();
            await runWithConcurrency(filePaths, DiskCache.VERIFY_CONCURRENCY, async (filePath) => {
                try {
                    const stat = await fs.promises.stat(filePath);
                    const cacheKey = getCacheKeyFromStat(filePath, stat);
                    const hashedKey = crypto.createHash('sha256').update(cacheKey).digest('hex');
                    validKeys.add(hashedKey);
                } catch (error) {
                    if (error?.code !== 'ENOENT') {
                        throw error;
                    }
                }
            });

            const staleKeys = cachedKeys.filter((key) => (
                !validKeys.has(key)
                && key.length > 0
                && !key.includes('/')
                && !key.includes('\\')
                && key !== '.'
                && key !== '..'
            ));

            await runWithConcurrency(staleKeys, DiskCache.VERIFY_CONCURRENCY, async (key) => {
                try {
                    await fs.promises.unlink(path.join(this.cachePath, key));
                } catch (error) {
                    if (error?.code !== 'ENOENT' && error?.code !== 'EISDIR') {
                        console.warn('Error while deleting stale disk cache entry:', key, error);
                    }
                }
            });
        } catch (error) {
            console.error('Error while verifying disk cache:', error);
        }
    }

    dispose() {
        if (this.#syncInterval) {
            clearInterval(this.#syncInterval);
            this.#syncInterval = undefined;
        }
    }
}

export const diskCache = new DiskCache();
