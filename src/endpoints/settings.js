import fs from 'node:fs';
import path from 'node:path';

import express from 'express';
import _ from 'lodash';
import writeFileAtomic from 'write-file-atomic';
import bytes from 'bytes';

import { SETTINGS_FILE } from '../constants.js';
import * as utilModule from '../util.js';
import { getConfigValue, generateTimestamp, removeOldBackups } from '../util.js';
import { getAllUserHandles, getUserDirectories } from '../users.js';
import { getFileNameValidationFunction } from '../middleware/validateFileName.js';

const ENABLE_EXTENSIONS = !!getConfigValue('extensions.enabled', true, 'boolean');
const ENABLE_EXTENSIONS_AUTO_UPDATE = !!getConfigValue('extensions.autoUpdate', true, 'boolean');
const ENABLE_ACCOUNTS = !!getConfigValue('enableUserAccounts', false, 'boolean');
const ENABLE_REQUEST_COMPRESSION = !!getConfigValue('performance.requestCompression.enabled', false, 'boolean');
const REQUEST_COMPRESSION_MIN = bytes.parse(getConfigValue('performance.requestCompression.minPayloadSize', '256kb'));
const REQUEST_COMPRESSION_MAX = bytes.parse(getConfigValue('performance.requestCompression.maxPayloadSize', '8mb'));
const REQUEST_COMPRESSION_TIMEOUT = Number(getConfigValue('performance.requestCompression.timeout', 3000, 'number'));

// 10 minutes
const AUTOSAVE_INTERVAL = 10 * 60 * 1000;
const DIR_READ_CONCURRENCY = 16;
const FILE_CACHE_MAX = 2000;

/** @type {Map<string, { mtimeMs: number, size: number, value: any }>} */
const fileReadCache = new Map();

/**
 * Stores a validated file cache entry with bounded LRU eviction.
 * @param {string} key Cache key
 * @param {number} mtimeMs File mtimeMs
 * @param {number} size File size
 * @param {any} value Cached value
 */
function setFileReadCache(key, mtimeMs, size, value) {
    if (fileReadCache.has(key)) {
        fileReadCache.delete(key);
    } else if (fileReadCache.size >= FILE_CACHE_MAX) {
        const oldestKey = fileReadCache.keys().next().value;
        if (oldestKey !== undefined) {
            fileReadCache.delete(oldestKey);
        }
    }
    fileReadCache.set(key, { mtimeMs, size, value });
}

/**
 * Gets a cached value if the file stat matches (mtimeMs, size).
 * @param {string} key Cache key
 * @param {fs.Stats} stat Current file stat
 * @returns {{ hit: boolean, value?: any }}
 */
function getFileReadCache(key, stat) {
    const cached = fileReadCache.get(key);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
        fileReadCache.delete(key);
        fileReadCache.set(key, cached);
        return { hit: true, value: cached.value };
    }
    return { hit: false };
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
 * Prunes old backups using removeOldBackupsAsync when available.
 * @param {string} directory Backups directory
 * @param {string} prefix File prefix
 * @returns {Promise<void>}
 */
async function pruneOldBackupsAsync(directory, prefix) {
    if (typeof utilModule.removeOldBackupsAsync === 'function') {
        await utilModule.removeOldBackupsAsync(directory, prefix);
    } else {
        removeOldBackups(directory, prefix);
    }
}

/**
 * Map of functions to trigger settings autosave for a user.
 * @type {Map<string, function>}
 */
const AUTOSAVE_FUNCTIONS = new Map();

/**
 * Triggers autosave for a user every 10 minutes.
 * @param {string} handle User handle
 * @returns {void}
 */
function triggerAutoSave(handle) {
    if (!AUTOSAVE_FUNCTIONS.has(handle)) {
        const throttledAutoSave = _.throttle(() => { void backupUserSettings(handle, true); }, AUTOSAVE_INTERVAL);
        AUTOSAVE_FUNCTIONS.set(handle, throttledAutoSave);
    }

    const functionToCall = AUTOSAVE_FUNCTIONS.get(handle);
    if (functionToCall && typeof functionToCall === 'function') {
        functionToCall();
    }
}

/**
 * Reads settings.json asynchronously with (mtimeMs, size) cache validation.
 * @param {string} pathToSettings Path to settings.json
 * @returns {Promise<string>} Raw UTF-8 settings JSON string
 */
async function readSettingsFileAsync(pathToSettings) {
    const stat = await fs.promises.stat(pathToSettings);
    const cacheKey = `raw:${pathToSettings}`;
    const cached = getFileReadCache(cacheKey, stat);
    if (cached.hit) {
        return cached.value;
    }

    const content = await fs.promises.readFile(pathToSettings, 'utf8');
    setFileReadCache(cacheKey, stat.mtimeMs, stat.size, content);
    return content;
}

/**
 * Reads and parses files from a directory asynchronously with per-file (mtimeMs, size) caching.
 * @param {string} directoryPath Path to the directory
 * @param {string} [fileExtension='.json'] File extension
 * @returns {Promise<Array>} Parsed files
 */
async function readAndParseFromDirectoryAsync(directoryPath, fileExtension = '.json') {
    const entries = await fs.promises.readdir(directoryPath);
    const files = entries
        .filter(x => path.parse(x).ext == fileExtension)
        .sort();

    const results = await mapWithConcurrency(files, DIR_READ_CONCURRENCY, async (item) => {
        try {
            const fullPath = path.join(directoryPath, item);
            const stat = await fs.promises.stat(fullPath);
            const cacheKey = `parsed:${fileExtension}:${fullPath}`;
            const cached = getFileReadCache(cacheKey, stat);
            if (cached.hit) {
                return { ok: true, value: cached.value };
            }

            const file = await fs.promises.readFile(fullPath, 'utf-8');
            const parsed = fileExtension == '.json' ? JSON.parse(file) : file;
            setFileReadCache(cacheKey, stat.mtimeMs, stat.size, parsed);
            return { ok: true, value: parsed };
        } catch {
            return { ok: false, value: null };
        }
    });

    const parsedFiles = [];
    for (const entry of results) {
        if (entry.ok) {
            parsedFiles.push(entry.value);
        }
    }
    return parsedFiles;
}

/**
 * Gets a sort function for sorting strings.
 * @param {*} _
 * @returns {(a: string, b: string) => number} Sort function
 */
function sortByName(_) {
    return (a, b) => a.localeCompare(b);
}

/**
 * Gets backup file prefix for user settings.
 * @param {string} handle User handle
 * @returns {string} File prefix
 */
export function getSettingsBackupFilePrefix(handle) {
    return `settings_${handle}_`;
}

/**
 * Reads and validates JSON preset files from a directory asynchronously with (mtimeMs, size) caching.
 * @param {string} directoryPath Path to presets directory
 * @param {object} [options={}] Read options
 * @returns {Promise<{ fileContents: string[], fileNames: string[] }>}
 */
async function readPresetsFromDirectoryAsync(directoryPath, options = {}) {
    const {
        sortFunction,
        removeFileExtension = false,
        fileExtension = '.json',
    } = options;

    const entries = await fs.promises.readdir(directoryPath);
    const files = entries.sort(sortFunction).filter(x => path.parse(x).ext == fileExtension);

    const results = await mapWithConcurrency(files, DIR_READ_CONCURRENCY, async (item) => {
        try {
            const fullPath = path.join(directoryPath, item);
            const stat = await fs.promises.stat(fullPath);
            const cacheKey = `preset:${fullPath}`;
            const cached = getFileReadCache(cacheKey, stat);
            let file;
            if (cached.hit) {
                file = cached.value;
            } else {
                file = await fs.promises.readFile(fullPath, 'utf8');
                JSON.parse(file);
                setFileReadCache(cacheKey, stat.mtimeMs, stat.size, file);
            }
            return {
                ok: true,
                content: file,
                name: removeFileExtension ? item.replace(/\.[^/.]+$/, '') : item,
            };
        } catch {
            console.warn(`${item} is not a valid JSON`);
            return { ok: false, content: '', name: '' };
        }
    });

    const fileContents = [];
    const fileNames = [];
    for (const entry of results) {
        if (entry.ok) {
            fileContents.push(entry.content);
            fileNames.push(entry.name);
        }
    }

    return { fileContents, fileNames };
}

async function backupSettings() {
    try {
        const userHandles = await getAllUserHandles();

        await mapWithConcurrency(userHandles, 8, async (handle) => {
            await backupUserSettings(handle, true);
        });
    } catch (err) {
        console.error('Could not backup settings file', err);
    }
}

/**
 * Makes a backup of the user's settings file asynchronously.
 * @param {string} handle User handle
 * @param {boolean} preventDuplicates Prevent duplicate backups
 * @returns {Promise<void>}
 */
async function backupUserSettings(handle, preventDuplicates) {
    const userDirectories = getUserDirectories(handle);

    try {
        await fs.promises.access(userDirectories.root);
    } catch {
        return;
    }

    const backupFile = path.join(userDirectories.backups, `${getSettingsBackupFilePrefix(handle)}${generateTimestamp()}.json`);
    const sourceFile = path.join(userDirectories.root, SETTINGS_FILE);

    try {
        await fs.promises.access(sourceFile);
    } catch {
        return;
    }

    if (preventDuplicates && await isDuplicateBackup(handle, sourceFile)) {
        return;
    }

    await fs.promises.copyFile(sourceFile, backupFile);
    await pruneOldBackupsAsync(userDirectories.backups, `settings_${handle}`);
}

/**
 * Checks if the backup would be a duplicate.
 * @param {string} handle User handle
 * @param {string} sourceFile Source file path
 * @returns {Promise<boolean>} True if the backup is a duplicate
 */
async function isDuplicateBackup(handle, sourceFile) {
    const latestBackup = await getLatestBackup(handle);
    if (!latestBackup) {
        return false;
    }
    return await areFilesEqual(latestBackup, sourceFile);
}

/**
 * Returns true if the two files have identical bytes.
 * Checks file sizes first and compares raw Buffers without UTF-8 string allocations.
 * @param {string} file1 File path
 * @param {string} file2 File path
 * @returns {Promise<boolean>}
 */
async function areFilesEqual(file1, file2) {
    try {
        const [stat1, stat2] = await Promise.all([
            fs.promises.stat(file1),
            fs.promises.stat(file2),
        ]);
        if (stat1.size !== stat2.size) {
            return false;
        }
        const [content1, content2] = await Promise.all([
            fs.promises.readFile(file1),
            fs.promises.readFile(file2),
        ]);
        return content1.equals(content2);
    } catch {
        return false;
    }
}

/**
 * Gets the latest backup file for a user.
 * @param {string} handle User handle
 * @returns {Promise<string|null>} Latest backup file. Null if no backup exists.
 */
async function getLatestBackup(handle) {
    const userDirectories = getUserDirectories(handle);
    const prefix = getSettingsBackupFilePrefix(handle);
    let entries;
    try {
        entries = await fs.promises.readdir(userDirectories.backups);
    } catch {
        return null;
    }

    const matching = entries.filter(x => x.startsWith(prefix));
    if (matching.length === 0) {
        return null;
    }

    let latestName = null;
    let latestCtime = -1;
    await mapWithConcurrency(matching, DIR_READ_CONCURRENCY, async (name) => {
        try {
            const stat = await fs.promises.stat(path.join(userDirectories.backups, name));
            if (stat.ctimeMs > latestCtime) {
                latestCtime = stat.ctimeMs;
                latestName = name;
            }
        } catch {
            // Skip disappeared files
        }
    });

    if (!latestName) {
        return null;
    }
    return path.join(userDirectories.backups, latestName);
}

export const router = express.Router();

router.post('/save', async function (request, response) {
    try {
        const pathToSettings = path.join(request.user.directories.root, SETTINGS_FILE);
        await writeFileAtomic(pathToSettings, JSON.stringify(request.body, null, 4), 'utf8');
        fileReadCache.delete(`raw:${pathToSettings}`);
        triggerAutoSave(request.user.profile.handle);
        response.send({ result: 'ok' });
    } catch (err) {
        console.error(err);
        response.send(err);
    }
});

// Wintermute's code
router.post('/get', async (request, response) => {
    try {
        const dirs = request.user.directories;
        const pathToSettings = path.join(dirs.root, SETTINGS_FILE);

        const [
            settingsResult,
            novelai,
            openai,
            textgen,
            kobold,
            worldFiles,
            themes,
            movingUIPresets,
            quickReplyPresets,
            instruct,
            context,
            sysprompt,
            reasoning,
        ] = await Promise.all([
            readSettingsFileAsync(pathToSettings).then(value => ({ ok: true, value }), () => ({ ok: false, value: null })),
            readPresetsFromDirectoryAsync(dirs.novelAI_Settings, {
                sortFunction: sortByName(dirs.novelAI_Settings),
                removeFileExtension: true,
            }),
            readPresetsFromDirectoryAsync(dirs.openAI_Settings, {
                sortFunction: sortByName(dirs.openAI_Settings),
                removeFileExtension: true,
            }),
            readPresetsFromDirectoryAsync(dirs.textGen_Settings, {
                sortFunction: sortByName(dirs.textGen_Settings),
                removeFileExtension: true,
            }),
            readPresetsFromDirectoryAsync(dirs.koboldAI_Settings, {
                sortFunction: sortByName(dirs.koboldAI_Settings),
                removeFileExtension: true,
            }),
            fs.promises.readdir(dirs.worlds),
            readAndParseFromDirectoryAsync(dirs.themes),
            readAndParseFromDirectoryAsync(dirs.movingUI),
            readAndParseFromDirectoryAsync(dirs.quickreplies),
            readAndParseFromDirectoryAsync(dirs.instruct),
            readAndParseFromDirectoryAsync(dirs.context),
            readAndParseFromDirectoryAsync(dirs.sysprompt),
            readAndParseFromDirectoryAsync(dirs.reasoning),
        ]);

        if (!settingsResult.ok) {
            return response.sendStatus(500);
        }

        const world_names = worldFiles
            .filter(file => path.extname(file).toLowerCase() === '.json')
            .sort((a, b) => a.localeCompare(b))
            .map(item => path.parse(item).name);

        response.send({
            settings: settingsResult.value,
            koboldai_settings: kobold.fileContents,
            koboldai_setting_names: kobold.fileNames,
            world_names,
            novelai_settings: novelai.fileContents,
            novelai_setting_names: novelai.fileNames,
            openai_settings: openai.fileContents,
            openai_setting_names: openai.fileNames,
            textgenerationwebui_presets: textgen.fileContents,
            textgenerationwebui_preset_names: textgen.fileNames,
            themes,
            movingUIPresets,
            quickReplyPresets,
            instruct,
            context,
            sysprompt,
            reasoning,
            enable_extensions: ENABLE_EXTENSIONS,
            enable_extensions_auto_update: ENABLE_EXTENSIONS_AUTO_UPDATE,
            enable_accounts: ENABLE_ACCOUNTS,
            request_compression: {
                enabled: ENABLE_REQUEST_COMPRESSION,
                minPayloadSize: REQUEST_COMPRESSION_MIN || 0,
                maxPayloadSize: REQUEST_COMPRESSION_MAX || 0,
                timeout: REQUEST_COMPRESSION_TIMEOUT || 0,
            },
        });
    } catch (error) {
        console.error(error);
        return response.sendStatus(500);
    }
});

router.post('/get-snapshots', async (request, response) => {
    try {
        const snapshots = await fs.promises.readdir(request.user.directories.backups);
        const userFilesPattern = getSettingsBackupFilePrefix(request.user.profile.handle);
        const userSnapshots = snapshots.filter(x => x.startsWith(userFilesPattern));

        const results = await mapWithConcurrency(userSnapshots, DIR_READ_CONCURRENCY, async (x) => {
            try {
                const stat = await fs.promises.stat(path.join(request.user.directories.backups, x));
                return { date: stat.ctimeMs, name: x, size: stat.size };
            } catch {
                return null;
            }
        });

        response.json(results.filter(Boolean));
    } catch (error) {
        console.error(error);
        response.sendStatus(500);
    }
});

router.post('/load-snapshot', getFileNameValidationFunction('name'), async (request, response) => {
    try {
        const userFilesPattern = getSettingsBackupFilePrefix(request.user.profile.handle);

        if (!request.body.name || !request.body.name.startsWith(userFilesPattern)) {
            return response.status(400).send({ error: 'Invalid snapshot name' });
        }

        const snapshotName = request.body.name;
        const snapshotPath = path.join(request.user.directories.backups, snapshotName);

        let content;
        try {
            content = await fs.promises.readFile(snapshotPath, 'utf8');
        } catch (err) {
            if (err?.code === 'ENOENT') {
                return response.sendStatus(404);
            }
            throw err;
        }

        response.send(content);
    } catch (error) {
        console.error(error);
        response.sendStatus(500);
    }
});

router.post('/make-snapshot', async (request, response) => {
    try {
        await backupUserSettings(request.user.profile.handle, false);
        response.sendStatus(204);
    } catch (error) {
        console.error(error);
        response.sendStatus(500);
    }
});

router.post('/restore-snapshot', getFileNameValidationFunction('name'), async (request, response) => {
    try {
        const userFilesPattern = getSettingsBackupFilePrefix(request.user.profile.handle);

        if (!request.body.name || !request.body.name.startsWith(userFilesPattern)) {
            return response.status(400).send({ error: 'Invalid snapshot name' });
        }

        const snapshotName = request.body.name;
        const snapshotPath = path.join(request.user.directories.backups, snapshotName);

        try {
            await fs.promises.access(snapshotPath);
        } catch {
            return response.sendStatus(404);
        }

        const pathToSettings = path.join(request.user.directories.root, SETTINGS_FILE);
        await fs.promises.rm(pathToSettings, { force: true });
        await fs.promises.copyFile(snapshotPath, pathToSettings);
        fileReadCache.delete(`raw:${pathToSettings}`);

        response.sendStatus(204);
    } catch (error) {
        console.error(error);
        response.sendStatus(500);
    }
});

/**
 * Initializes the settings endpoint
 */
export async function init() {
    await backupSettings();
}
