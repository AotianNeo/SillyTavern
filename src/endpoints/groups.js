import { promises as fsPromises } from 'node:fs';
import path from 'node:path';

import express from 'express';
import sanitize from 'sanitize-filename';
import writeFileAtomic from 'write-file-atomic';

import { color, tryParse } from '../util.js';
import { getFileNameValidationFunction } from '../middleware/validateFileName.js';

export const router = express.Router();

const METADATA_MIGRATED_MARKER = '.metadata_migrated';
const GROUP_CACHE_MAX = 2000;
const GROUP_CONCURRENCY = 16;

/** @type {Map<string, { mtimeMs: number, size: number, data: object }>} */
const groupJsonCache = new Map();

/**
 * Stores a parsed group JSON object in the bounded LRU cache.
 * @param {string} key File path
 * @param {number} mtimeMs File mtimeMs
 * @param {number} size File size
 * @param {object} data Parsed group object
 */
function setGroupCache(key, mtimeMs, size, data) {
    if (groupJsonCache.has(key)) {
        groupJsonCache.delete(key);
    } else if (groupJsonCache.size >= GROUP_CACHE_MAX) {
        const oldestKey = groupJsonCache.keys().next().value;
        if (oldestKey !== undefined) {
            groupJsonCache.delete(oldestKey);
        }
    }
    groupJsonCache.set(key, { mtimeMs, size, data });
}

/**
 * Maps items with bounded async concurrency.
 * @template T, R
 * @param {T[]} items Input items
 * @param {number} limit Maximum concurrency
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

/**
 * Warns if group data contains deprecated metadata keys and removes them.
 * @param {object} groupData Group data object
 */
function warnOnGroupMetadata(groupData) {
    if (typeof groupData !== 'object' || groupData === null) {
        return;
    }
    ['chat_metadata', 'past_metadata'].forEach(key => {
        if (Object.hasOwn(groupData, key)) {
            console.warn(color.yellow(`Group JSON data for "${groupData.id}" contains deprecated key "${key}".`));
            delete groupData[key];
        }
    });
}

/**
 * Persists the group metadata migration marker without invalidating itself via directory mtime drift.
 * @param {string} groupsDir Path to user's groups directory
 * @param {string} markerPath Path to the marker file
 * @returns {Promise<void>}
 */
async function writeMigrationMarker(groupsDir, markerPath) {
    // Ensure marker exists first so the subsequent in-place write preserves the directory mtime
    const existed = await fsPromises.access(markerPath).then(() => true, () => false);
    if (!existed) {
        await fsPromises.writeFile(markerPath, '{}', 'utf8');
    }
    const postStat = await fsPromises.stat(groupsDir);
    await fsPromises.writeFile(markerPath, JSON.stringify({ groupsDirMtimeMs: postStat.mtimeMs }), 'utf8');
}

/**
 * Migrates group metadata to include chat metadata for each group chat instead of the group itself.
 * Uses a `.metadata_migrated` marker keyed on `groupsDir.mtimeMs` to skip in O(1) when unchanged,
 * while automatically re-running on upgraded old data directories or newly dropped group files.
 * @param {import('../users.js').UserDirectoryList[]} userDirectories Listing of all users' directories
 */
export async function migrateGroupChatsMetadataFormat(userDirectories) {
    for (const userDirs of userDirectories) {
        try {
            let groupsDirStat;
            try {
                groupsDirStat = await fsPromises.stat(userDirs.groups);
            } catch (err) {
                if (err?.code === 'ENOENT') {
                    continue;
                }
                throw err;
            }

            const markerPath = path.join(userDirs.groups, METADATA_MIGRATED_MARKER);
            try {
                const [markerRaw, markerStat] = await Promise.all([
                    fsPromises.readFile(markerPath, 'utf8'),
                    fsPromises.stat(markerPath),
                ]);
                const marker = tryParse(markerRaw);
                const recordedMtime = typeof marker?.groupsDirMtimeMs === 'number' ? marker.groupsDirMtimeMs : 0;
                const threshold = Math.max(recordedMtime, markerStat.mtimeMs);
                if (recordedMtime > 0 && groupsDirStat.mtimeMs <= threshold) {
                    continue;
                }
            } catch {
                // Missing or unreadable marker: proceed with migration check
            }

            let anyDataMigrated = false;
            const backupPath = path.join(userDirs.backups, '_group_metadata_update');
            let backupDirCreated = false;
            /** @type {Set<string> | null} */
            let groupChatSet = null;

            const groupFiles = await fsPromises.readdir(userDirs.groups, { withFileTypes: true });
            const jsonGroupFiles = groupFiles.filter(f => f.isFile() && path.extname(f.name) === '.json');

            for (const groupFile of jsonGroupFiles) {
                try {
                    const groupFilePath = path.join(userDirs.groups, groupFile.name);
                    const groupDataRaw = await fsPromises.readFile(groupFilePath, 'utf8');

                    // Fast substring pre-check before JSON.parse
                    if (!groupDataRaw.includes('chat_metadata') && !groupDataRaw.includes('past_metadata')) {
                        continue;
                    }

                    const groupData = tryParse(groupDataRaw) || {};
                    const needsMigration = ['chat_metadata', 'past_metadata'].some(key => Object.hasOwn(groupData, key));
                    if (!needsMigration) {
                        continue;
                    }

                    // Lazy-load groupChats directory listing only when a group actually needs migration
                    if (groupChatSet === null) {
                        const groupChatFiles = await fsPromises.readdir(userDirs.groupChats, { withFileTypes: true });
                        groupChatSet = new Set(groupChatFiles.filter(f => f.isFile()).map(f => f.name));
                    }

                    if (!backupDirCreated) {
                        await fsPromises.mkdir(backupPath, { recursive: true });
                        backupDirCreated = true;
                    }
                    await fsPromises.copyFile(groupFilePath, path.join(backupPath, groupFile.name));
                    const allMetadata = {
                        ...(groupData.past_metadata || {}),
                        [groupData.chat_id]: (groupData.chat_metadata || {}),
                    };
                    if (!Array.isArray(groupData.chats)) {
                        console.warn(color.yellow(`Group ${groupFile.name} has no chats array, skipping migration.`));
                        continue;
                    }
                    for (const chatId of groupData.chats) {
                        try {
                            const chatFileName = sanitize(`${chatId}.jsonl`);
                            if (!groupChatSet.has(chatFileName)) {
                                console.warn(color.yellow(`Group chat file ${chatId} not found, skipping migration.`));
                                continue;
                            }
                            const chatFilePath = path.join(userDirs.groupChats, chatFileName);
                            const chatMetadata = allMetadata[chatId] || {};
                            const chatDataRaw = await fsPromises.readFile(chatFilePath, 'utf8');
                            const chatData = chatDataRaw.split('\n').filter(line => line.trim()).map(line => tryParse(line)).filter(Boolean);
                            const alreadyHasMetadata = chatData.length > 0 && Object.hasOwn(chatData[0], 'chat_metadata');
                            if (alreadyHasMetadata) {
                                console.log(color.yellow(`Group chat ${chatId} already has chat metadata, skipping update.`));
                                continue;
                            }
                            await fsPromises.copyFile(chatFilePath, path.join(backupPath, chatFileName));
                            const chatHeader = { chat_metadata: chatMetadata, user_name: 'unused', character_name: 'unused' };
                            const newChatData = [chatHeader, ...chatData];
                            const newChatDataRaw = newChatData.map(entry => JSON.stringify(entry)).join('\n');
                            await writeFileAtomic(chatFilePath, newChatDataRaw, 'utf8');
                            console.log(`Updated group chat data format for ${chatId}`);
                            anyDataMigrated = true;
                        } catch (chatError) {
                            console.error(color.red(`Could not update existing chat data for ${chatId}`), chatError);
                        }
                    }
                    delete groupData.chat_metadata;
                    delete groupData.past_metadata;
                    await writeFileAtomic(groupFilePath, JSON.stringify(groupData, null, 4), 'utf8');
                    groupJsonCache.delete(groupFilePath);
                    console.log(`Migrated group chats metadata for group: ${groupData.id}`);
                    anyDataMigrated = true;
                } catch (groupError) {
                    console.error(color.red(`Could not process group file ${groupFile.name}`), groupError);
                }
            }

            await writeMigrationMarker(userDirs.groups, markerPath);

            if (anyDataMigrated) {
                console.log(color.green(`Completed migration of group chats metadata for user at ${userDirs.root}`));
                console.log(color.cyan(`Backups of modified files are located at ${backupPath}`));
            }
        } catch (directoryError) {
            console.error(color.red(`Error migrating group chats metadata for user at ${userDirs.root}`), directoryError);
        }
    }
}

router.post('/all', async (request, response) => {
    try {
        await fsPromises.mkdir(request.user.directories.groups, { recursive: true });

        const [groupEntries, chatEntries] = await Promise.all([
            fsPromises.readdir(request.user.directories.groups),
            fsPromises.readdir(request.user.directories.groupChats).catch(() => []),
        ]);

        const files = groupEntries.filter(x => path.extname(x) === '.json');
        /** @type {Map<string, string>} */
        const existingChatFiles = new Map();
        for (const chatFile of chatEntries) {
            if (path.extname(chatFile) === '.jsonl') {
                existingChatFiles.set(path.parse(chatFile).name, chatFile);
            }
        }

        /** @type {Map<string, Promise<import('node:fs').Stats | null>>} */
        const chatStatPromises = new Map();
        const getChatStat = (chatFileName) => {
            let promise = chatStatPromises.get(chatFileName);
            if (!promise) {
                promise = fsPromises.stat(path.join(request.user.directories.groupChats, chatFileName)).catch(() => null);
                chatStatPromises.set(chatFileName, promise);
            }
            return promise;
        };

        const loadedGroups = await mapWithConcurrency(files, GROUP_CONCURRENCY, async (file) => {
            try {
                const filePath = path.join(request.user.directories.groups, file);
                const groupStat = await fsPromises.stat(filePath);
                const cached = groupJsonCache.get(filePath);

                let baseGroup;
                if (cached && cached.mtimeMs === groupStat.mtimeMs && cached.size === groupStat.size) {
                    groupJsonCache.delete(filePath);
                    groupJsonCache.set(filePath, cached);
                    baseGroup = cached.data;
                } else {
                    const fileContents = await fsPromises.readFile(filePath, 'utf8');
                    baseGroup = JSON.parse(fileContents);
                    setGroupCache(filePath, groupStat.mtimeMs, groupStat.size, baseGroup);
                }

                const group = structuredClone(baseGroup);
                group.date_added = groupStat.birthtimeMs;
                group.create_date = new Date(groupStat.birthtimeMs).toISOString();

                let chat_size = 0;
                let date_last_chat = 0;

                if (Array.isArray(group.chats) && existingChatFiles.size > 0) {
                    const matchedFiles = [];
                    for (const chatId of group.chats) {
                        const chatFileName = existingChatFiles.get(String(chatId));
                        if (chatFileName) {
                            matchedFiles.push(chatFileName);
                        }
                    }

                    const stats = await Promise.all(matchedFiles.map(getChatStat));
                    for (const chatStat of stats) {
                        if (chatStat) {
                            chat_size += chatStat.size;
                            if (chatStat.mtimeMs > date_last_chat) {
                                date_last_chat = chatStat.mtimeMs;
                            }
                        }
                    }
                }

                group.date_last_chat = date_last_chat;
                group.chat_size = chat_size;
                return group;
            } catch (error) {
                console.error(error);
                return null;
            }
        });

        return response.send(loadedGroups.filter(Boolean));
    } catch (error) {
        console.error(error);
        return response.sendStatus(500);
    }
});

router.post('/create', async (request, response) => {
    try {
        if (!request.body) {
            return response.sendStatus(400);
        }

        warnOnGroupMetadata(request.body);
        const id = String(Date.now());
        const groupMetadata = {
            id: id,
            name: request.body.name ?? 'New Group',
            members: request.body.members ?? [],
            avatar_url: request.body.avatar_url,
            allow_self_responses: !!request.body.allow_self_responses,
            activation_strategy: request.body.activation_strategy ?? 0,
            generation_mode: request.body.generation_mode ?? 0,
            disabled_members: request.body.disabled_members ?? [],
            fav: request.body.fav,
            chat_id: request.body.chat_id ?? id,
            chats: request.body.chats ?? [id],
            auto_mode_delay: request.body.auto_mode_delay ?? 5,
            generation_mode_join_prefix: request.body.generation_mode_join_prefix ?? '',
            generation_mode_join_suffix: request.body.generation_mode_join_suffix ?? '',
        };
        const pathToFile = path.join(request.user.directories.groups, sanitize(`${id}.json`));
        const fileData = JSON.stringify(groupMetadata, null, 4);

        await fsPromises.mkdir(request.user.directories.groups, { recursive: true });
        await writeFileAtomic(pathToFile, fileData);
        groupJsonCache.delete(pathToFile);
        return response.send(groupMetadata);
    } catch (error) {
        console.error(error);
        return response.sendStatus(500);
    }
});

router.post('/edit', getFileNameValidationFunction('id'), async (request, response) => {
    try {
        if (!request.body || !request.body.id) {
            return response.sendStatus(400);
        }
        warnOnGroupMetadata(request.body);
        const id = request.body.id;
        const pathToFile = path.join(request.user.directories.groups, sanitize(`${id}.json`));
        const fileData = JSON.stringify(request.body, null, 4);

        await writeFileAtomic(pathToFile, fileData);
        groupJsonCache.delete(pathToFile);
        return response.send({ ok: true });
    } catch (error) {
        console.error(error);
        return response.sendStatus(500);
    }
});

router.post('/delete', getFileNameValidationFunction('id'), async (request, response) => {
    try {
        if (!request.body || !request.body.id) {
            return response.sendStatus(400);
        }

        const id = request.body.id;
        const pathToGroup = path.join(request.user.directories.groups, sanitize(`${id}.json`));

        try {
            // Delete group chats
            const group = JSON.parse(await fsPromises.readFile(pathToGroup, 'utf8'));

            if (group && Array.isArray(group.chats)) {
                for (const chat of group.chats) {
                    console.info('Deleting group chat', chat);
                    const pathToFile = path.join(request.user.directories.groupChats, sanitize(`${chat}.jsonl`));

                    try {
                        await fsPromises.unlink(pathToFile);
                    } catch (err) {
                        if (err?.code !== 'ENOENT') {
                            throw err;
                        }
                    }
                }
            }
        } catch (error) {
            console.error('Could not delete group chats. Clean them up manually.', error);
        }

        try {
            await fsPromises.unlink(pathToGroup);
        } catch (err) {
            if (err?.code !== 'ENOENT') {
                throw err;
            }
        }
        groupJsonCache.delete(pathToGroup);

        return response.send({ ok: true });
    } catch (error) {
        console.error(error);
        return response.sendStatus(500);
    }
});
