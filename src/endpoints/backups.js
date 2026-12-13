import express from 'express';
import { promises as fsPromises } from 'node:fs';
import path from 'node:path';
import sanitize from 'sanitize-filename';
import { CHAT_BACKUPS_PREFIX, getChatInfo } from './chats.js';

export const router = express.Router();

const BACKUPS_SCAN_CONCURRENCY = 16;

/**
 * Maps items with bounded async concurrency.
 * @template T, R
 * @param {T[]} items Input items
 * @param {number} limit Concurrency limit
 * @param {(item: T) => Promise<R>} worker Async worker
 * @returns {Promise<R[]>} Results in input order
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

router.post('/chat/get', async (request, response) => {
    try {
        const backupFiles = await fsPromises
            .readdir(request.user.directories.backups, { withFileTypes: true })
            .then(d => d.filter(entry => entry.isFile() && path.extname(entry.name) === '.jsonl' && entry.name.startsWith(CHAT_BACKUPS_PREFIX)).map(entry => entry.name));

        const infos = await mapWithConcurrency(backupFiles, BACKUPS_SCAN_CONCURRENCY, async (name) => {
            try {
                const filePath = path.join(request.user.directories.backups, name);
                return await getChatInfo(filePath);
            } catch {
                return null;
            }
        });

        const backupModels = infos.filter(info => info && info.file_name);
        return response.json(backupModels);
    } catch (error) {
        console.error(error);
        return response.sendStatus(500);
    }
});

router.post('/chat/delete', async (request, response) => {
    try {
        const { name } = request.body;
        const filePath = path.join(request.user.directories.backups, sanitize(name));

        if (!path.parse(filePath).base.startsWith(CHAT_BACKUPS_PREFIX)) {
            console.warn('Attempt to delete non-chat backup file:', name);
            return response.sendStatus(400);
        }

        try {
            await fsPromises.unlink(filePath);
        } catch (error) {
            if (error?.code === 'ENOENT') {
                return response.sendStatus(404);
            }
            throw error;
        }

        return response.sendStatus(200);
    } catch (error) {
        console.error(error);
        return response.sendStatus(500);
    }
});

router.post('/chat/download', async (request, response) => {
    try {
        const { name } = request.body;
        const filePath = path.join(request.user.directories.backups, sanitize(name));

        if (!path.parse(filePath).base.startsWith(CHAT_BACKUPS_PREFIX)) {
            console.warn('Attempt to download non-chat backup file:', name);
            return response.sendStatus(400);
        }

        try {
            await fsPromises.access(filePath);
        } catch {
            return response.sendStatus(404);
        }

        return response.download(filePath);
    } catch (error) {
        console.error(error);
        return response.sendStatus(500);
    }
});
