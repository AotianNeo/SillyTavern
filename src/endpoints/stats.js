import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import readline from 'node:readline';

import express from 'express';
import writeFileAtomic from 'write-file-atomic';

const readFile = fs.promises.readFile;
const readdir = fs.promises.readdir;

import { getUserDirectories } from '../users.js';

const STATS_FILE = 'stats.json';
const STATS_CONCURRENCY = 8;
const SAVE_INTERVAL_MS = 5 * 60 * 1000;
const MAX_DATE_MS = new Date('9999-12-31T23:59:59.999Z').getTime();

const MONTH_MAP = new Map([
    ['January', 1],
    ['February', 2],
    ['March', 3],
    ['April', 4],
    ['May', 5],
    ['June', 6],
    ['July', 7],
    ['August', 8],
    ['September', 9],
    ['October', 10],
    ['November', 11],
    ['December', 12],
]);

const UNIX_TIMESTAMP_REGEX = /^\d+$/;
const ISO_TIMESTAMP_REGEX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

/**
 * Converts meridiem-based timestamp regex match into ISO-like string.
 * @param {string} _ Full match
 * @param {string} month Month name
 * @param {string} day Day of month
 * @param {string} year Year
 * @param {string} hour Hour
 * @param {string} minute Minute
 * @param {string} meridiem am/pm
 * @returns {string}
 */
function convertFromMeridiemBased(_, month, day, year, hour, minute, meridiem) {
    const monthNum = MONTH_MAP.get(month) ?? 0;
    const hour24 = meridiem.toLowerCase() === 'pm' ? (parseInt(hour, 10) % 12) + 12 : parseInt(hour, 10) % 12;
    return `${year}-${monthNum}-${day.padStart(2, '0')}T${hour24.toString().padStart(2, '0')}:${minute.padStart(2, '0')}:00`;
}

/**
 * Converts humanized ST timestamp regex match into ISO string.
 * @param {string} _ Full match
 * @param {string} year Year
 * @param {string} month Month
 * @param {string} day Day
 * @param {string} hour Hour
 * @param {string} min Minute
 * @param {string} sec Second
 * @param {string} [ms] Milliseconds
 * @returns {string}
 */
function convertFromHumanized(_, year, month, day, hour, min, sec, ms) {
    const msPart = typeof ms !== 'undefined' ? `.${ms.padStart(3, '0')}` : '';
    return `${year.padStart(4, '0')}-${month.padStart(2, '0')}-${day.padStart(2, '0')}T${hour.padStart(2, '0')}:${min.padStart(2, '0')}:${sec.padStart(2, '0')}${msPart}Z`;
}

const DATE_FORMAT_MATCHERS = [
    // June 19, 2023 2:20pm
    { callback: convertFromMeridiemBased, pattern: /(\w+)\s(\d{1,2}),\s(\d{4})\s(\d{1,2}):(\d{1,2})(am|pm)/i },
    // 2024-07-12@01h31m37s123ms
    { callback: convertFromHumanized, pattern: /(\d{4})-(\d{1,2})-(\d{1,2})@(\d{1,2})h(\d{1,2})m(\d{1,2})s(\d{1,3})ms/ },
    // 2024-7-12@01h31m37s
    { callback: convertFromHumanized, pattern: /(\d{4})-(\d{1,2})-(\d{1,2})@(\d{1,2})h(\d{1,2})m(\d{1,2})s/ },
    // 2024-6-5 @14h 56m 50s 682ms
    { callback: convertFromHumanized, pattern: /(\d{4})-(\d{1,2})-(\d{1,2}) @(\d{1,2})h (\d{1,2})m (\d{1,2})s (\d{1,3})ms/ },
];

/**
 * @type {Map<string, Object>} The stats object for each user.
 */
const STATS = new Map();
/**
 * @type {Map<string, number>} The timestamps for each user.
 */
const TIMESTAMPS = new Map();
/**
 * @type {Set<string>} Handles whose in-memory stats need to be persisted.
 */
const DIRTY_HANDLES = new Set();
/**
 * @type {Map<string, Promise<Object>>} In-flight lazy stats load promises per handle.
 */
const LOADING_STATS = new Map();

/** @type {NodeJS.Timeout | null} */
let saveInterval = null;

/**
 * Starts the periodic background flush interval lazily when stats become dirty.
 */
function ensureSaveInterval() {
    if (!saveInterval) {
        saveInterval = setInterval(saveStatsToFile, SAVE_INTERVAL_MS);
        saveInterval.unref?.();
    }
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
 * Convert a timestamp to an integer timestamp.
 * This function can handle several different timestamp formats:
 * 1. Date.now timestamps (the number of milliseconds since the Unix Epoch)
 * 2. ST "humanized" timestamps, formatted like `YYYY-MM-DD@HHhMMmSSsMSms`
 * 3. Date strings in the format `Month DD, YYYY H:MMam/pm`
 * 4. ISO 8601 formatted strings
 * 5. Date objects
 *
 * The function returns the timestamp as the number of milliseconds since
 * the Unix Epoch, which can be converted to a JavaScript Date object with new Date().
 *
 * @param {string|number|Date} timestamp - The timestamp to convert.
 * @returns {number} The timestamp in milliseconds since the Unix Epoch, or 0 if the input cannot be parsed.
 */
function parseTimestamp(timestamp) {
    if (!timestamp) {
        return 0;
    }

    // Date object
    if (timestamp instanceof Date) {
        return timestamp.getTime();
    }

    // Unix time
    if (typeof timestamp === 'number' || UNIX_TIMESTAMP_REGEX.test(timestamp)) {
        const unixTime = Number(timestamp);
        const isValid = Number.isFinite(unixTime) && !Number.isNaN(unixTime) && unixTime >= 0;
        if (!isValid) return 0;
        return new Date(unixTime).getTime();
    }

    // ISO 8601 format
    if (ISO_TIMESTAMP_REGEX.test(timestamp)) {
        return new Date(timestamp).getTime();
    }

    for (const x of DATE_FORMAT_MATCHERS) {
        const rgxMatch = timestamp.match(x.pattern);
        if (!rgxMatch) continue;
        const isoTimestamp = x.callback(...rgxMatch);
        return new Date(isoTimestamp).getTime();
    }

    return 0;
}

/**
 * Collects and aggregates stats for all characters asynchronously with bounded concurrency.
 *
 * @param {string} chatsPath - The path to the directory containing the chat files.
 * @param {string} charactersPath - The path to the directory containing the character files.
 * @returns {Promise<Object>} The aggregated stats object.
 */
async function collectAndCreateStats(chatsPath, charactersPath) {
    let files;
    try {
        files = await readdir(charactersPath);
    } catch (err) {
        if (err?.code === 'ENOENT') {
            return { timestamp: Date.now() };
        }
        throw err;
    }

    const pngFiles = files.filter((file) => file.endsWith('.png'));
    const statsArr = await mapWithConcurrency(pngFiles, STATS_CONCURRENCY, (file) => calculateStats(chatsPath, file));

    const finalStats = {};
    for (const stat of statsArr) {
        Object.assign(finalStats, stat);
    }
    // tag with timestamp on when stats were generated
    finalStats.timestamp = Date.now();
    return finalStats;
}

/**
 * Recreates the stats object for a user.
 * @param {string} handle User handle
 * @param {string} chatsPath Path to the directory containing the chat files.
 * @param {string} charactersPath Path to the directory containing the character files.
 */
export async function recreateStats(handle, chatsPath, charactersPath) {
    console.info('Collecting and creating stats for user:', handle);
    const stats = await collectAndCreateStats(chatsPath, charactersPath);
    STATS.set(handle, stats);
    DIRTY_HANDLES.add(handle);
    ensureSaveInterval();
    await saveStatsToFile();
}

/**
 * Lazily loads a user's stats from disk on first access, or recreates them if missing/invalid.
 * @param {string} handle User handle
 * @param {import('../users.js').UserDirectoryList} directories User directories
 * @returns {Promise<Object>} User stats object
 */
async function ensureUserStatsLoaded(handle, directories) {
    if (STATS.has(handle)) {
        return STATS.get(handle);
    }

    const existingLoad = LOADING_STATS.get(handle);
    if (existingLoad) {
        return await existingLoad;
    }

    const loadPromise = (async () => {
        try {
            const statsFilePath = path.join(directories.root, STATS_FILE);
            const statsFileContent = await readFile(statsFilePath, 'utf-8');
            const parsed = JSON.parse(statsFileContent);
            STATS.set(handle, parsed);
            TIMESTAMPS.set(handle, Date.now());
            return parsed;
        } catch (err) {
            if (err?.code === 'ENOENT' || err instanceof SyntaxError) {
                await recreateStats(handle, directories.chats, directories.characters);
                return STATS.get(handle) || {};
            }
            console.error('Failed to load stats for user:', handle, err);
            return {};
        }
    })();

    LOADING_STATS.set(handle, loadPromise);
    try {
        return await loadPromise;
    } finally {
        if (LOADING_STATS.get(handle) === loadPromise) {
            LOADING_STATS.delete(handle);
        }
    }
}

/**
 * Initializes the stats subsystem.
 * Stats are loaded lazily per user on first request to avoid eager startup I/O.
 */
export async function init() {
    // No-op: stats load lazily per user on first /api/stats/get or /api/stats/update.
}

/**
 * Saves dirty in-memory charStats to disk without scanning all users.
 */
async function saveStatsToFile() {
    if (DIRTY_HANDLES.size === 0) {
        return;
    }

    const handlesToFlush = Array.from(DIRTY_HANDLES);
    for (const handle of handlesToFlush) {
        if (!STATS.has(handle)) {
            DIRTY_HANDLES.delete(handle);
            continue;
        }
        const charStats = STATS.get(handle);
        const lastSaveTimestamp = TIMESTAMPS.get(handle) || 0;
        if (charStats.timestamp > lastSaveTimestamp) {
            const snapshotTimestamp = charStats.timestamp;
            try {
                const directories = getUserDirectories(handle);
                const statsFilePath = path.join(directories.root, STATS_FILE);
                await writeFileAtomic(statsFilePath, JSON.stringify(charStats));
                TIMESTAMPS.set(handle, Date.now());
                const latest = STATS.get(handle);
                if (!latest || latest.timestamp <= snapshotTimestamp) {
                    DIRTY_HANDLES.delete(handle);
                }
            } catch (error) {
                console.error('Failed to save stats to file.', error);
            }
        } else {
            DIRTY_HANDLES.delete(handle);
        }
    }
}

/**
 * Attempts to save charStats to a file and then terminates the process.
 * If an error occurs during the file write, it logs the error before exiting.
 */
export async function onExit() {
    if (saveInterval) {
        clearInterval(saveInterval);
        saveInterval = null;
    }
    try {
        await saveStatsToFile();
    } catch (err) {
        console.error('Failed to write stats to file:', err);
    }
}

/**
 * Calculates the time difference between two dates.
 *
 * @param {string} gen_started - The start time in ISO 8601 format.
 * @param {string} gen_finished - The finish time in ISO 8601 format.
 * @returns {number} - The difference in time in milliseconds.
 */
function calculateGenTime(gen_started, gen_finished) {
    const startDate = new Date(gen_started);
    const endDate = new Date(gen_finished);
    return Number(endDate) - Number(startDate);
}

/**
 * Counts the number of ASCII word-character runs (matching /\b\w+\b/g) without allocating arrays.
 *
 * @param {string} str - The string to count words in.
 * @returns {number} - The number of words in the string.
 */
function countWordsInString(str) {
    if (typeof str !== 'string' || str.length === 0) {
        return 0;
    }
    let count = 0;
    let inWord = false;
    for (let i = 0; i < str.length; i++) {
        const c = str.charCodeAt(i);
        const isWordChar = (c >= 48 && c <= 57)
            || (c >= 65 && c <= 90)
            || (c >= 97 && c <= 122)
            || c === 95;
        if (isWordChar) {
            if (!inWord) {
                count++;
                inWord = true;
            }
        } else {
            inWord = false;
        }
    }
    return count;
}

/**
 * calculateStats - Asynchronously calculates statistics for a given character chat directory.
 *
 * @param  {string} chatsPath The directory containing the chat files.
 * @param  {string} item     The name of the character.
 * @return {Promise<object>} An object containing the calculated statistics.
 */
const calculateStats = async (chatsPath, item) => {
    const chatDir = path.join(chatsPath, item.replace('.png', ''));
    const stats = {
        total_gen_time: 0,
        user_word_count: 0,
        non_user_word_count: 0,
        user_msg_count: 0,
        non_user_msg_count: 0,
        total_swipe_count: 0,
        chat_size: 0,
        date_last_chat: 0,
        date_first_chat: MAX_DATE_MS,
    };
    const uniqueGenStartTimes = new Set();

    let chats;
    try {
        chats = await readdir(chatDir);
    } catch (err) {
        if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
            return { [item]: stats };
        }
        throw err;
    }

    if (Array.isArray(chats) && chats.length > 0) {
        for (const chat of chats) {
            const filepath = path.join(chatDir, chat);
            let chatStat;
            try {
                chatStat = await fs.promises.stat(filepath);
            } catch (err) {
                if (err?.code === 'ENOENT') {
                    continue;
                }
                throw err;
            }
            if (!chatStat.isFile()) {
                continue;
            }

            const result = await calculateTotalGenTimeAndWordCount(
                chatDir,
                chat,
                uniqueGenStartTimes,
            );
            stats.total_gen_time += result.totalGenTime || 0;
            stats.user_word_count += result.userWordCount || 0;
            stats.non_user_word_count += result.nonUserWordCount || 0;
            stats.user_msg_count += result.userMsgCount || 0;
            stats.non_user_msg_count += result.nonUserMsgCount || 0;
            stats.total_swipe_count += result.totalSwipeCount || 0;

            stats.chat_size += chatStat.size;
            stats.date_last_chat = Math.max(
                stats.date_last_chat,
                Math.floor(chatStat.mtimeMs),
            );
            stats.date_first_chat = Math.min(
                stats.date_first_chat,
                result.firstChatTime,
            );
        }
    }

    return { [item]: stats };
};

/**
 * Sets the current charStats object.
 * @param {string} handle - The user handle.
 * @param {Object} stats - The new charStats object.
 **/
function setCharStats(handle, stats) {
    stats.timestamp = Date.now();
    STATS.set(handle, stats);
    DIRTY_HANDLES.add(handle);
    ensureSaveInterval();
}

/**
 * Streams a chat JSONL file line-by-line to calculate generation time and word counts.
 *
 * @param {string} chatDir - The directory path where character chat files are stored.
 * @param {string} chat - The name of the chat file.
 * @param {Set<string>} uniqueGenStartTimes - Set of seen message hashes for deduplication.
 * @returns {Promise<Object>} - Calculated stats for the chat file.
 */
async function calculateTotalGenTimeAndWordCount(
    chatDir,
    chat,
    uniqueGenStartTimes,
) {
    const filepath = path.join(chatDir, chat);

    let totalGenTime = 0;
    let userWordCount = 0;
    let nonUserWordCount = 0;
    let nonUserMsgCount = 0;
    let userMsgCount = 0;
    let totalSwipeCount = 0;
    let firstChatTime = MAX_DATE_MS;

    let fileStream;
    let rl;
    try {
        fileStream = fs.createReadStream(filepath, { encoding: 'utf8' });
        rl = readline.createInterface({
            input: fileStream,
            crlfDelay: Infinity,
        });

        for await (const line of rl) {
            if (!line.length) {
                continue;
            }
            try {
                const json = JSON.parse(line);
                if (json.mes) {
                    const hash = crypto
                        .createHash('sha256')
                        .update(json.mes)
                        .digest('hex');
                    if (uniqueGenStartTimes.has(hash)) {
                        continue;
                    }
                    if (hash) {
                        uniqueGenStartTimes.add(hash);
                    }
                }

                if (json.gen_started && json.gen_finished) {
                    const genTime = calculateGenTime(
                        json.gen_started,
                        json.gen_finished,
                    );
                    totalGenTime += genTime;

                    if (json.swipes && !json.swipe_info) {
                        // If there are swipes but no swipe_info, estimate the genTime
                        totalGenTime += genTime * json.swipes.length;
                    }
                }

                if (json.mes) {
                    const wordCount = countWordsInString(json.mes);
                    json.is_user
                        ? (userWordCount += wordCount)
                        : (nonUserWordCount += wordCount);
                    json.is_user ? userMsgCount++ : nonUserMsgCount++;
                }

                if (json.swipes && json.swipes.length > 1) {
                    totalSwipeCount += json.swipes.length - 1; // Subtract 1 to not count the first swipe
                    for (let i = 1; i < json.swipes.length; i++) {
                        // Start from the second swipe
                        const swipeText = json.swipes[i];

                        const wordCount = countWordsInString(swipeText);
                        json.is_user
                            ? (userWordCount += wordCount)
                            : (nonUserWordCount += wordCount);
                        json.is_user ? userMsgCount++ : nonUserMsgCount++;
                    }
                }

                if (json.swipe_info && json.swipe_info.length > 1) {
                    for (let i = 1; i < json.swipe_info.length; i++) {
                        // Start from the second swipe
                        const swipe = json.swipe_info[i];
                        if (swipe.gen_started && swipe.gen_finished) {
                            totalGenTime += calculateGenTime(
                                swipe.gen_started,
                                swipe.gen_finished,
                            );
                        }
                    }
                }

                // If this is the first user message, set the first chat time
                if (json.is_user) {
                    firstChatTime = Math.min(parseTimestamp(json.send_date), firstChatTime);
                }
            } catch (error) {
                console.error(`Error parsing line ${line}: ${error}`);
            }
        }
    } catch (error) {
        console.error(`Error reading file at ${filepath}: ${error}`);
    } finally {
        rl?.close();
        fileStream?.destroy();
    }

    return {
        totalGenTime,
        userWordCount,
        nonUserWordCount,
        userMsgCount,
        nonUserMsgCount,
        totalSwipeCount,
        firstChatTime,
    };
}

export const router = express.Router();

/**
 * Handle a POST request to get the stats object
 */
router.post('/get', async function (request, response) {
    try {
        const stats = await ensureUserStatsLoaded(request.user.profile.handle, request.user.directories);
        response.send(stats || {});
    } catch (error) {
        console.error(error);
        response.sendStatus(500);
    }
});

/**
 * Triggers the recreation of statistics from chat files.
 */
router.post('/recreate', async function (request, response) {
    try {
        await recreateStats(request.user.profile.handle, request.user.directories.chats, request.user.directories.characters);
        return response.sendStatus(200);
    } catch (error) {
        console.error(error);
        return response.sendStatus(500);
    }
});

/**
 * Handle a POST request to update the stats object
*/
router.post('/update', function (request, response) {
    if (!request.body) return response.sendStatus(400);
    setCharStats(request.user.profile.handle, request.body);
    return response.sendStatus(200);
});
