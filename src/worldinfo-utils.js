import fs from 'node:fs';
import path from 'node:path';

import sanitize from 'sanitize-filename';

/**
 * Reads a World Info file and returns its contents.
 * @param {import('./users.js').UserDirectoryList} directories User directories
 * @param {string} worldInfoName Name of the World Info file
 * @param {boolean} [allowDummy=false] If true, returns an empty object if the file doesn't exist
 * @returns {object | null} World Info file contents
 */
export function readWorldInfoFile(directories, worldInfoName, allowDummy = false) {
    const dummyObject = allowDummy ? { entries: {} } : null;

    if (!worldInfoName) {
        return dummyObject;
    }

    const filename = sanitize(`${worldInfoName}.json`);
    const pathToWorldInfo = path.join(directories.worlds, filename);

    if (!fs.existsSync(pathToWorldInfo)) {
        console.error(`World info file ${filename} doesn't exist.`);
        return dummyObject;
    }

    const worldInfoText = fs.readFileSync(pathToWorldInfo, 'utf8');
    const worldInfo = JSON.parse(worldInfoText);
    return worldInfo;
}

/**
 * Reads a World Info file asynchronously and returns its contents.
 * @param {import('./users.js').UserDirectoryList} directories User directories
 * @param {string} worldInfoName Name of the World Info file
 * @param {boolean} [allowDummy=false] If true, returns an empty object if the file doesn't exist
 * @returns {Promise<object | null>} World Info file contents
 */
export async function readWorldInfoFileAsync(directories, worldInfoName, allowDummy = false) {
    const dummyObject = allowDummy ? { entries: {} } : null;

    if (!worldInfoName) {
        return dummyObject;
    }

    const filename = sanitize(`${worldInfoName}.json`);
    const pathToWorldInfo = path.join(directories.worlds, filename);

    try {
        const worldInfoText = await fs.promises.readFile(pathToWorldInfo, 'utf8');
        return JSON.parse(worldInfoText);
    } catch (error) {
        if (error?.code === 'ENOENT') {
            console.error(`World info file ${filename} doesn't exist.`);
            return dummyObject;
        }
        throw error;
    }
}
