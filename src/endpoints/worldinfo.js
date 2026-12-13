import fs from 'node:fs';
import path from 'node:path';

import express from 'express';
import sanitize from 'sanitize-filename';
import _ from 'lodash';
import writeFileAtomic from 'write-file-atomic';
import { tryParse } from '../util.js';
import { readWorldInfoFile, readWorldInfoFileAsync } from '../worldinfo-utils.js';

export { readWorldInfoFile };

const WI_LIST_CACHE_MAX = 2000;
const WI_LIST_CONCURRENCY = 16;

/** @type {Map<string, { mtimeMs: number, size: number, summary: { file_id: string, name: string, extensions: object } }>} */
const worldInfoListCache = new Map();

/**
 * Stores a compact World Info list summary in a bounded LRU map.
 * @param {string} key File path key
 * @param {number} mtimeMs File mtimeMs
 * @param {number} size File size
 * @param {{ file_id: string, name: string, extensions: object }} summary Compact WI summary
 */
function setWorldInfoListCache(key, mtimeMs, size, summary) {
    if (worldInfoListCache.has(key)) {
        worldInfoListCache.delete(key);
    } else if (worldInfoListCache.size >= WI_LIST_CACHE_MAX) {
        const oldestKey = worldInfoListCache.keys().next().value;
        if (oldestKey !== undefined) {
            worldInfoListCache.delete(oldestKey);
        }
    }
    worldInfoListCache.set(key, { mtimeMs, size, summary });
}

/**
 * Maps items with bounded async concurrency.
 * @template T, R
 * @param {T[]} items Input items
 * @param {number} limit Concurrency limit
 * @param {(item: T) => Promise<R>} worker Async worker
 * @returns {Promise<R[]>} Results aligned with input order
 */
async function mapWithConcurrency(items, limit, worker) {
    const results = new Array(items.length);
    if (items.length === 0) {
        return results;
    }

    let nextIndex = 0;
    const concurrency = Math.min(limit, items.length);
    const workers = Array.from({ length: concurrency }, async () => {
        while (true) {
            const index = nextIndex++;
            if (index >= items.length) {
                return;
            }
            results[index] = await worker(items[index]);
        }
    });
    await Promise.all(workers);
    return results;
}

export const router = express.Router();

router.post('/list', async (request, response) => {
    try {
        const jsonFiles = (await fs.promises.readdir(request.user.directories.worlds, { withFileTypes: true }))
            .filter((file) => file.isFile() && path.extname(file.name).toLowerCase() === '.json')
            .sort((a, b) => a.name.localeCompare(b.name));

        const items = await mapWithConcurrency(jsonFiles, WI_LIST_CONCURRENCY, async (file) => {
            try {
                const filePath = path.join(request.user.directories.worlds, file.name);
                const stat = await fs.promises.stat(filePath);
                const cached = worldInfoListCache.get(filePath);
                if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
                    worldInfoListCache.delete(filePath);
                    worldInfoListCache.set(filePath, cached);
                    return {
                        file_id: cached.summary.file_id,
                        name: cached.summary.name,
                        extensions: structuredClone(cached.summary.extensions),
                    };
                }

                const fileContents = await fs.promises.readFile(filePath, 'utf8');
                const fileContentsParsed = tryParse(fileContents) || {};
                const fileExtensions = fileContentsParsed?.extensions || {};
                const fileNameWithoutExt = path.parse(file.name).name;
                const summary = {
                    file_id: fileNameWithoutExt,
                    name: fileContentsParsed?.name || fileNameWithoutExt,
                    extensions: _.isObjectLike(fileExtensions) ? fileExtensions : {},
                };
                setWorldInfoListCache(filePath, stat.mtimeMs, stat.size, summary);
                return {
                    file_id: summary.file_id,
                    name: summary.name,
                    extensions: structuredClone(summary.extensions),
                };
            } catch (err) {
                console.warn(`Error reading or parsing World Info file ${file.name}:`, err);
                return null;
            }
        });

        return response.send(items.filter(Boolean));
    } catch (err) {
        console.error('Error reading World Info directory:', err);
        return response.sendStatus(500);
    }
});

router.post('/get', async (request, response) => {
    try {
        if (!request.body?.name) {
            return response.sendStatus(400);
        }

        const file = await readWorldInfoFileAsync(request.user.directories, request.body.name, true);
        return response.send(file);
    } catch (err) {
        console.error('Error reading World Info file:', err);
        return response.sendStatus(500);
    }
});

router.post('/delete', async (request, response, next) => {
    try {
        if (!request.body?.name) {
            return response.sendStatus(400);
        }

        const worldInfoName = request.body.name;
        const filename = sanitize(`${worldInfoName}.json`);
        const pathToWorldInfo = path.join(request.user.directories.worlds, filename);

        try {
            await fs.promises.unlink(pathToWorldInfo);
        } catch (err) {
            if (err?.code === 'ENOENT') {
                throw new Error(`World info file ${filename} doesn't exist.`);
            }
            throw err;
        }

        worldInfoListCache.delete(pathToWorldInfo);
        return response.sendStatus(200);
    } catch (err) {
        next(err);
    }
});

router.post('/import', async (request, response) => {
    try {
        if (!request.file) return response.sendStatus(400);

        const filename = `${path.parse(sanitize(request.file.originalname)).name}.json`;

        let fileContents = null;

        if (request.body.convertedData) {
            fileContents = request.body.convertedData;
        } else {
            const pathToUpload = path.join(request.file.destination, request.file.filename);
            fileContents = await fs.promises.readFile(pathToUpload, 'utf8');
            await fs.promises.unlink(pathToUpload);
        }

        try {
            const worldContent = JSON.parse(fileContents);
            if (!('entries' in worldContent)) {
                throw new Error('File must contain a world info entries list');
            }
        } catch {
            return response.status(400).send('Is not a valid world info file');
        }

        const pathToNewFile = path.join(request.user.directories.worlds, filename);
        const worldName = path.parse(pathToNewFile).name;

        if (!worldName) {
            return response.status(400).send('World file must have a name');
        }

        await writeFileAtomic(pathToNewFile, fileContents);
        worldInfoListCache.delete(pathToNewFile);
        return response.send({ name: worldName });
    } catch (err) {
        console.error('Error importing World Info file:', err);
        return response.sendStatus(500);
    }
});

router.post('/edit', async (request, response) => {
    try {
        if (!request.body) {
            return response.sendStatus(400);
        }

        if (!request.body.name) {
            return response.status(400).send('World file must have a name');
        }

        try {
            if (!('entries' in request.body.data)) {
                throw new Error('World info must contain an entries list');
            }
        } catch {
            return response.status(400).send('Is not a valid world info file');
        }

        const filename = sanitize(`${request.body.name}.json`);
        const pathToFile = path.join(request.user.directories.worlds, filename);

        await writeFileAtomic(pathToFile, JSON.stringify(request.body.data, null, 4));
        worldInfoListCache.delete(pathToFile);

        return response.send({ ok: true });
    } catch (err) {
        console.error('Error editing World Info file:', err);
        return response.sendStatus(500);
    }
});
