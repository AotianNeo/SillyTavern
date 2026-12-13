import fs from 'node:fs';
import path from 'node:path';

import writeFileAtomic from 'write-file-atomic';

import { getConfigValue, color, setPermissionsSync } from './util.js';
import { serverDirectory } from './server-directory.js';

const contentDirectory = path.join(serverDirectory, 'default/content');
const scaffoldDirectory = path.join(serverDirectory, 'default/scaffold');
const contentIndexPath = path.join(contentDirectory, 'index.json');
const scaffoldIndexPath = path.join(scaffoldDirectory, 'index.json');

/**
 * @typedef {Object} ContentItem
 * @property {string} filename
 * @property {string} type
 * @property {string} [name]
 * @property {string|null} [folder]
 * @property {string} [scope]
 */

/**
 * @typedef {Object} CachedIndexFile
 * @property {number} mtimeMs
 * @property {number} size
 * @property {ContentItem[]} items
 */

/** @type {Map<string, CachedIndexFile>} */
const indexFileCache = new Map();

/**
 * @typedef {string} ContentType
 * @enum {string}
 */
export const CONTENT_TYPES = {
    SETTINGS: 'settings',
    CHARACTER: 'character',
    SPRITES: 'sprites',
    BACKGROUND: 'background',
    WORLD: 'world',
    AVATAR: 'avatar',
    THEME: 'theme',
    WORKFLOW: 'workflow',
    KOBOLD_PRESET: 'kobold_preset',
    OPENAI_PRESET: 'openai_preset',
    NOVEL_PRESET: 'novel_preset',
    TEXTGEN_PRESET: 'textgen_preset',
    INSTRUCT: 'instruct',
    CONTEXT: 'context',
    MOVING_UI: 'moving_ui',
    QUICK_REPLIES: 'quick_replies',
    SYSPROMPT: 'sysprompt',
    REASONING: 'reasoning',
    ERROR_PAGE: 'error_page',
    STYLESHEET: 'stylesheet',
};

/**
 * @enum {string}
 */
export const CONTENT_SCOPE = {
    USER: 'user',
    GLOBAL: 'global',
};

/**
 * Gets the scope of a content type.
 * @param {string} type Content type
 * @returns {string} Resolved content scope
 */
function getScopeByType(type) {
    const globalTypes = [
        CONTENT_TYPES.ERROR_PAGE,
        CONTENT_TYPES.STYLESHEET,
    ];
    return globalTypes.includes(type) ? CONTENT_SCOPE.GLOBAL : CONTENT_SCOPE.USER;
}

/**
 * Normalizes raw parsed index entries with folder and scope metadata.
 * @param {unknown} parsed Parsed JSON array
 * @param {string} folder Source folder
 * @returns {ContentItem[]} Normalized items
 */
function normalizeIndexItems(parsed, folder) {
    if (!Array.isArray(parsed)) {
        return [];
    }

    return parsed.map((item) => ({
        ...item,
        folder,
        scope: getScopeByType(item.type),
    }));
}

/**
 * Synchronously reads and caches an index.json file by mtimeMs and size.
 * @param {string} indexPath Path to index.json
 * @param {string} folder Parent directory for entries
 * @returns {ContentItem[]} Cached normalized items
 */
function readIndexFileCachedSync(indexPath, folder) {
    let stat;
    try {
        stat = fs.statSync(indexPath);
    } catch (error) {
        if (error?.code === 'ENOENT') {
            indexFileCache.delete(indexPath);
            return [];
        }
        throw error;
    }

    const cached = indexFileCache.get(indexPath);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
        return cached.items;
    }

    const indexText = fs.readFileSync(indexPath, 'utf8');
    const items = normalizeIndexItems(JSON.parse(indexText), folder);
    indexFileCache.set(indexPath, {
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        items,
    });
    return items;
}

/**
 * Asynchronously reads and caches an index.json file by mtimeMs and size.
 * @param {string} indexPath Path to index.json
 * @param {string} folder Parent directory for entries
 * @returns {Promise<ContentItem[]>} Cached normalized items
 */
async function readIndexFileCachedAsync(indexPath, folder) {
    let stat;
    try {
        stat = await fs.promises.stat(indexPath);
    } catch (error) {
        if (error?.code === 'ENOENT') {
            indexFileCache.delete(indexPath);
            return [];
        }
        throw error;
    }

    const cached = indexFileCache.get(indexPath);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
        return cached.items;
    }

    const indexText = await fs.promises.readFile(indexPath, 'utf8');
    const items = normalizeIndexItems(JSON.parse(indexText), folder);
    indexFileCache.set(indexPath, {
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        items,
    });
    return items;
}

/**
 * Reads both scaffold and content index files once and partitions them into user and global lists.
 * @returns {Promise<{ user: ContentItem[], global: ContentItem[] }>} Partitioned content indices
 */
async function getPartitionedContentIndexAsync() {
    const [scaffoldItems, contentItems] = await Promise.all([
        readIndexFileCachedAsync(scaffoldIndexPath, scaffoldDirectory),
        readIndexFileCachedAsync(contentIndexPath, contentDirectory),
    ]);

    const user = [];
    const global = [];

    for (const item of scaffoldItems) {
        if (item.scope === CONTENT_SCOPE.GLOBAL) {
            global.push(item);
        } else {
            user.push(item);
        }
    }

    for (const item of contentItems) {
        if (item.scope === CONTENT_SCOPE.GLOBAL) {
            global.push(item);
        } else {
            user.push(item);
        }
    }

    return { user, global };
}

/**
 * Checks whether a path exists asynchronously.
 * @param {string} targetPath Path to check
 * @returns {Promise<boolean>} True if accessible
 */
async function pathExists(targetPath) {
    try {
        await fs.promises.access(targetPath);
        return true;
    } catch {
        return false;
    }
}

/**
 * Gets the default presets from the content directory.
 * @param {import('./users.js').UserDirectoryList} directories User directories
 * @returns {object[]} Array of default presets
 */
export function getDefaultPresets(directories) {
    try {
        const contentIndex = getContentIndex(CONTENT_SCOPE.USER);
        const presets = [];

        for (const contentItem of contentIndex) {
            if (contentItem.type.endsWith('_preset') || ['instruct', 'context', 'sysprompt', 'reasoning'].includes(contentItem.type)) {
                presets.push({
                    ...contentItem,
                    name: path.parse(contentItem.filename).name,
                    folder: getUserTargetByType(contentItem.type, directories),
                });
            }
        }

        return presets;
    } catch (err) {
        console.warn('Failed to get default presets', err);
        return [];
    }
}

/**
 * Gets a default JSON file from the content directory.
 * @param {string} filename Name of the file to get
 * @returns {object | null} JSON object or null if the file doesn't exist
 */
export function getDefaultPresetFile(filename) {
    try {
        const contentPath = path.join(contentDirectory, filename);

        if (!fs.existsSync(contentPath)) {
            return null;
        }

        const fileContent = fs.readFileSync(contentPath, 'utf8');
        return JSON.parse(fileContent);
    } catch (err) {
        console.warn(`Failed to get default file ${filename}`, err);
        return null;
    }
}

/**
 * Gets the content log entries from the content log file asynchronously.
 * @param {string} contentLogPath Path to the content log file
 * @returns {Promise<Set<string>>} Set of content log lines
 */
async function getContentLogAsync(contentLogPath) {
    try {
        const contentLogText = await fs.promises.readFile(contentLogPath, 'utf8');
        return new Set(contentLogText.split(/\r?\n/).filter(Boolean));
    } catch (error) {
        if (error?.code === 'ENOENT') {
            return new Set();
        }
        throw error;
    }
}

/**
 * Seeds content from a content index into a target location.
 * @param {ContentItem[]} contentIndex Content index
 * @param {string} contentLogPath Path to the content log file
 * @param {(type: string) => string | null} resolveTarget Function to resolve the target directory for a content type
 * @param {string[]} [forceCategories] List of categories to force check (even if content check is skipped)
 * @returns {Promise<boolean>} Whether any content was added
 */
async function seedContent(contentIndex, contentLogPath, resolveTarget, forceCategories) {
    let anyContentAdded = false;
    let logDirty = false;
    const contentLog = await getContentLogAsync(contentLogPath);
    const forceCategorySet = forceCategories?.length ? new Set(forceCategories) : null;

    for (const contentItem of contentIndex) {
        if (contentLog.has(contentItem.filename) && !forceCategorySet?.has(contentItem.type)) {
            continue;
        }

        if (!contentItem.folder) {
            console.warn(`Content file ${contentItem.filename} has no parent folder`);
            continue;
        }

        const contentPath = path.join(contentItem.folder, contentItem.filename);

        if (!(await pathExists(contentPath))) {
            console.warn(`Content file ${contentItem.filename} is missing`);
            continue;
        }

        const contentTarget = resolveTarget(contentItem.type);

        if (!contentTarget) {
            console.warn(`Content file ${contentItem.filename} has unknown type ${contentItem.type}`);
            continue;
        }

        const basePath = path.parse(contentItem.filename).base;
        const targetPath = path.join(contentTarget, basePath);
        if (!contentLog.has(contentItem.filename)) {
            contentLog.add(contentItem.filename);
            logDirty = true;
        }

        if (await pathExists(targetPath)) {
            console.warn(`Content file ${contentItem.filename} already exists in ${contentTarget}`);
            continue;
        }

        await fs.promises.mkdir(contentTarget, { recursive: true });
        await fs.promises.cp(contentPath, targetPath, { recursive: true, force: false });
        setPermissionsSync(targetPath);
        console.info(`Content file ${contentItem.filename} copied to ${contentTarget}`);
        anyContentAdded = true;
    }

    if (logDirty) {
        await writeFileAtomic(contentLogPath, Array.from(contentLog).join('\n'));
    }

    return anyContentAdded;
}

/**
 * Seeds content for a user.
 * @param {ContentItem[]} contentIndex Content index
 * @param {import('./users.js').UserDirectoryList} directories User directories
 * @param {string[]} forceCategories List of categories to force check (even if content check is skipped)
 * @returns {Promise<boolean>} Whether any content was added
 */
async function seedContentForUser(contentIndex, directories, forceCategories) {
    await fs.promises.mkdir(directories.root, { recursive: true });

    const contentLogPath = path.join(directories.root, 'content.log');
    return seedContent(contentIndex, contentLogPath, (type) => getUserTargetByType(type, directories), forceCategories);
}

/**
 * Seeds global content that is not user-specific, such as error pages.
 * @param {ContentItem[]} contentIndex Content index
 * @returns {Promise<boolean>} Whether any content was added
 */
async function seedGlobalContent(contentIndex) {
    const contentLogPath = path.join(globalThis.DATA_ROOT, 'content.log');
    return seedContent(contentIndex, contentLogPath, getGlobalTargetByType);
}

/**
 * Checks for new content and seeds it for all users.
 * @param {import('./users.js').UserDirectoryList[]} directoriesList List of user directories
 * @param {string[]} [forceCategories=[]] List of categories to force check (even if content check is skipped)
 * @returns {Promise<void>}
 */
export async function checkForNewContent(directoriesList, forceCategories = []) {
    try {
        const contentCheckSkip = getConfigValue('skipContentCheck', false, 'boolean');
        if (contentCheckSkip && forceCategories?.length === 0) {
            return;
        }

        const { user: userContentIndex, global: globalContentIndex } = await getPartitionedContentIndexAsync();
        const [globalSeedResult, ...userSeedResults] = await Promise.all([
            seedGlobalContent(globalContentIndex),
            ...directoriesList.map((directories) => seedContentForUser(userContentIndex, directories, forceCategories)),
        ]);

        const anyContentAdded = globalSeedResult || userSeedResults.some(Boolean);

        if (anyContentAdded && !contentCheckSkip && forceCategories?.length === 0) {
            console.info();
            console.info(`${color.blue('If you don\'t want to receive content updates in the future, set')} ${color.yellow('skipContentCheck')} ${color.blue('to true in the config.yaml file.')}`);
            console.info();
        }
    } catch (err) {
        console.error('Content check failed', err);
    }
}

/**
 * Gets combined content index from the content and scaffold directories.
 * @param {string} [scope=CONTENT_SCOPE.USER] Scope of content to get
 * @returns {ContentItem[]} Array of content index items
 */
export function getContentIndex(scope = CONTENT_SCOPE.USER) {
    const scaffoldItems = readIndexFileCachedSync(scaffoldIndexPath, scaffoldDirectory);
    const contentItems = readIndexFileCachedSync(contentIndexPath, contentDirectory);
    const result = [];

    for (const item of scaffoldItems) {
        if (item.scope === scope) {
            result.push({ ...item });
        }
    }

    for (const item of contentItems) {
        if (item.scope === scope) {
            result.push({ ...item });
        }
    }

    return result;
}

/**
 * Gets content by type and format.
 * @param {string} type Type of content
 * @param {'json'|'string'|'raw'} format Format of content
 * @param {string} [scope=CONTENT_SCOPE.USER] Scope of content to get
 * @returns {any[]} Array of content
 */
export function getContentOfType(type, format, scope = CONTENT_SCOPE.USER) {
    const contentIndex = getContentIndex(scope);
    const indexItems = contentIndex.filter((item) => item.type === type && item.folder);
    const files = [];
    for (const item of indexItems) {
        if (!item.folder) {
            continue;
        }
        try {
            const filePath = path.join(item.folder, item.filename);
            const fileContent = fs.readFileSync(filePath);
            switch (format) {
                case 'json':
                    files.push(JSON.parse(fileContent.toString()));
                    break;
                case 'string':
                    files.push(fileContent.toString());
                    break;
                case 'raw':
                    files.push(fileContent);
                    break;
            }
        } catch {
            // Ignore errors
        }
    }
    return files;
}

/**
 * Gets the target directory for the specified asset type.
 * @param {ContentType} type Asset type
 * @param {import('./users.js').UserDirectoryList} directories User directories
 * @returns {string | null} Target directory
 */
export function getUserTargetByType(type, directories) {
    switch (type) {
        case CONTENT_TYPES.SETTINGS:
            return directories.root;
        case CONTENT_TYPES.CHARACTER:
            return directories.characters;
        case CONTENT_TYPES.SPRITES:
            return directories.characters;
        case CONTENT_TYPES.BACKGROUND:
            return directories.backgrounds;
        case CONTENT_TYPES.WORLD:
            return directories.worlds;
        case CONTENT_TYPES.AVATAR:
            return directories.avatars;
        case CONTENT_TYPES.THEME:
            return directories.themes;
        case CONTENT_TYPES.WORKFLOW:
            return directories.comfyWorkflows;
        case CONTENT_TYPES.KOBOLD_PRESET:
            return directories.koboldAI_Settings;
        case CONTENT_TYPES.OPENAI_PRESET:
            return directories.openAI_Settings;
        case CONTENT_TYPES.NOVEL_PRESET:
            return directories.novelAI_Settings;
        case CONTENT_TYPES.TEXTGEN_PRESET:
            return directories.textGen_Settings;
        case CONTENT_TYPES.INSTRUCT:
            return directories.instruct;
        case CONTENT_TYPES.CONTEXT:
            return directories.context;
        case CONTENT_TYPES.MOVING_UI:
            return directories.movingUI;
        case CONTENT_TYPES.QUICK_REPLIES:
            return directories.quickreplies;
        case CONTENT_TYPES.SYSPROMPT:
            return directories.sysprompt;
        case CONTENT_TYPES.REASONING:
            return directories.reasoning;
        default:
            return null;
    }
}

/**
 * Gets the target directory for global content types.
 * @param {string} type Content type
 * @returns {string | null} Target directory
 */
export function getGlobalTargetByType(type) {
    switch (type) {
        case CONTENT_TYPES.ERROR_PAGE:
            return path.join(globalThis.DATA_ROOT, '_errors');
        case CONTENT_TYPES.STYLESHEET:
            return path.join(globalThis.DATA_ROOT, '_css');
        default:
            return null;
    }
}

/**
 * Filter to get the domain host of a url instead of a blanket string search.
 * @param {string} url URL to strip
 * @returns {string} Domain name
 */
export function getHostFromUrl(url) {
    try {
        const urlObj = new URL(url);
        return urlObj.hostname;
    } catch {
        return '';
    }
}

/**
 * Checks if host is part of generic download source whitelist.
 * @param {string} host Host to check
 * @returns {boolean} If the host is on the whitelist.
 */
export function isHostWhitelisted(host) {
    const whitelist = getConfigValue('whitelistImportDomains', []);
    return Array.isArray(whitelist) && whitelist.includes(host);
}
