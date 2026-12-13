import { Buffer } from 'node:buffer';
import fs from 'node:fs';
import path from 'node:path';

import express from 'express';
import sanitize from 'sanitize-filename';
import writeFileAtomic from 'write-file-atomic';
import { imageSize as sizeOf } from 'image-size';

import { getConfigValue, invalidateFirefoxCache } from '../util.js';
import { invalidateThumbnail } from '../thumbnail-utils.js';
import { getThumbnailResolution, isAnimatedWebP, isAnimatedApng, thumbnailDimensions as dimensions } from './image-metadata.js';

export { invalidateThumbnail };

export const publicRouter = express.Router();
export const apiRouter = express.Router();

export const SKIPPED_EXTENSIONS = new Set(['.apng', '.mp4', '.webm', '.avi', '.mkv', '.flv', '.gif']);
export const ALLOWED_IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.tif', '.tiff', '.apng']);

const thumbnailsEnabled = !!getConfigValue('thumbnails.enabled', true, 'boolean');
const quality = Math.min(100, Math.max(1, parseInt(getConfigValue('thumbnails.quality', 95, 'number'))));
const pngFormat = String(getConfigValue('thumbnails.format', 'jpg')).toLowerCase().trim() === 'png';

const MAX_JIMP_CONCURRENCY = 3;
const HEADER_READ_BYTES = 256;

/** @type {Promise<[typeof import('../jimp.js'), typeof import('@jimp/plugin-resize')]> | null} */
let jimpDepsPromise = null;

/**
 * Lazily imports Jimp and ResizeStrategy on first thumbnail generation.
 * @returns {Promise<[typeof import('../jimp.js'), typeof import('@jimp/plugin-resize')]>}
 */
function getJimpDeps() {
    if (!jimpDepsPromise) {
        jimpDepsPromise = Promise.all([
            import('../jimp.js'),
            import('@jimp/plugin-resize'),
        ]);
    }
    return jimpDepsPromise;
}

let activeJimpJobs = 0;
/** @type {Array<() => void>} */
const jimpWaitQueue = [];

/**
 * Limits concurrent Jimp WASM operations to avoid CPU/memory spikes.
 * @template T
 * @param {() => Promise<T>} fn Work to execute under semaphore
 * @returns {Promise<T>}
 */
async function withJimpSemaphore(fn) {
    if (activeJimpJobs >= MAX_JIMP_CONCURRENCY) {
        await new Promise(resolve => jimpWaitQueue.push(resolve));
    }
    activeJimpJobs++;
    try {
        return await fn();
    } finally {
        activeJimpJobs--;
        const next = jimpWaitQueue.shift();
        if (next) {
            next();
        }
    }
}

/** @type {Map<string, Promise<{path: string|null, aspectRatio: number|null, resolution: number|null}>>} */
const inFlightThumbnails = new Map();

/**
 * Reads only the first N bytes of a file to inspect APNG / animated WebP headers.
 * @param {string} filePath Path to image file
 * @param {number} [byteCount=HEADER_READ_BYTES] Number of bytes to read
 * @returns {Promise<Buffer>} Header bytes
 */
async function readFileHeader(filePath, byteCount = HEADER_READ_BYTES) {
    const fh = await fs.promises.open(filePath, 'r');
    try {
        const buf = Buffer.allocUnsafe(byteCount);
        const { bytesRead } = await fh.read(buf, 0, byteCount, 0);
        return buf.subarray(0, bytesRead);
    } finally {
        await fh.close();
    }
}

/**
 * @typedef {'bg' | 'avatar' | 'persona'} ThumbnailType
 */

/**
 * Gets a path to thumbnail folder based on the type.
 * @param {import('../users.js').UserDirectoryList} directories User directories
 * @param {ThumbnailType} type Thumbnail type
 * @returns {string} Path to the thumbnails folder
 */
function getThumbnailFolder(directories, type) {
    let thumbnailFolder;

    switch (type) {
        case 'bg':
            thumbnailFolder = directories.thumbnailsBg;
            break;
        case 'avatar':
            thumbnailFolder = directories.thumbnailsAvatar;
            break;
        case 'persona':
            thumbnailFolder = directories.thumbnailsPersona;
            break;
    }

    return thumbnailFolder;
}

/**
 * Gets a path to the original images folder based on the type.
 * @param {import('../users.js').UserDirectoryList} directories User directories
 * @param {ThumbnailType} type Thumbnail type
 * @returns {string} Path to the original images folder
 */
function getOriginalFolder(directories, type) {
    let originalFolder;

    switch (type) {
        case 'bg':
            originalFolder = directories.backgrounds;
            break;
        case 'avatar':
            originalFolder = directories.characters;
            break;
        case 'persona':
            originalFolder = directories.avatars;
            break;
    }

    return originalFolder;
}

/**
 * Generates or retrieves a thumbnail for a given file.
 * Deduplicates concurrent generation for the same cached thumbnail path and limits Jimp concurrency.
 * @param {import('../users.js').UserDirectoryList} directories - User's directory configuration.
 * @param {ThumbnailType} type - Type of thumbnail ('bg', 'avatar', 'persona').
 * @param {string} file - The filename of the image.
 * @param {boolean} [forceGenerate=false] - Whether to force generation even if a thumbnail exists.
 * @param {boolean|null} [isKnownAnimated=null] - If true, skips generation. If false, assumes static. If null, checks.
 * @param {boolean} [includeMetadata=true] - If false, skips reading cached thumbnail bytes to compute aspectRatio on cache hit.
 * @returns {Promise<{path: string|null, aspectRatio: number|null, resolution: number|null}>} Path to thumbnail, its aspect ratio, and resolution.
 */
export async function generateThumbnail(directories, type, file, forceGenerate = false, isKnownAnimated = null, includeMetadata = true) {
    // If the caller has already determined the file is animated, skip processing.
    if (isKnownAnimated) {
        return { path: null, aspectRatio: null, resolution: null };
    }

    const thumbnailFolder = getThumbnailFolder(directories, type);
    const originalFolder = getOriginalFolder(directories, type);
    if (thumbnailFolder === undefined || originalFolder === undefined) throw new Error('Invalid thumbnail type');
    const pathToCachedFile = path.join(thumbnailFolder, file);

    // Deduplicate concurrent generation requests targeting the exact same thumbnail path
    if (!forceGenerate && inFlightThumbnails.has(pathToCachedFile)) {
        const pending = inFlightThumbnails.get(pathToCachedFile);
        if (pending) {
            return await pending;
        }
    }

    const workPromise = (async () => {
        try {
            const pathToOriginalFile = path.join(originalFolder, file);
            let shouldGenerate = forceGenerate;

            // Check if thumbnail already exists and return it if not forcing regeneration
            if (!shouldGenerate) {
                try {
                    const [cachedStat, originalStat] = await Promise.all([
                        fs.promises.stat(pathToCachedFile),
                        fs.promises.stat(pathToOriginalFile).catch(() => null),
                    ]);

                    if (originalStat && originalStat.mtimeMs > cachedStat.ctimeMs) {
                        // Original file changed, regenerate thumbnail
                        shouldGenerate = true;
                    }

                    if (!shouldGenerate) {
                        if (!includeMetadata) {
                            return { path: pathToCachedFile, aspectRatio: null, resolution: null };
                        }
                        const buffer = await fs.promises.readFile(pathToCachedFile);
                        const fileDimensions = sizeOf(buffer);
                        const ratio = (fileDimensions.height > 0) ? (fileDimensions.width / fileDimensions.height) : 1.0;
                        // When a thumbnail exists, return the current resolution from config so the JSON can be updated.
                        const resolution = getThumbnailResolution(type);
                        return { path: pathToCachedFile, aspectRatio: ratio, resolution };
                    }
                } catch {
                    shouldGenerate = true;
                }
            }

            try {
                await fs.promises.access(pathToOriginalFile);
            } catch {
                console.error(`[generateThumbnail] Cannot generate thumbnail, original file not found: ${pathToOriginalFile}`);
                return { path: null, aspectRatio: null, resolution: null };
            }

            const fileExtension = path.extname(file).toLowerCase();

            // For WebP files, check only the first 256 bytes for animation chunks.
            if (fileExtension === '.webp' && isKnownAnimated !== false) {
                const header = await readFileHeader(pathToOriginalFile);
                if (isAnimatedWebP(header)) {
                    return { path: null, aspectRatio: null, resolution: null };
                }
            }

            // For PNG files, check only the first 256 bytes for APNG acTL chunk.
            if (fileExtension === '.png' && isKnownAnimated !== false) {
                const header = await readFileHeader(pathToOriginalFile);
                if (isAnimatedApng(header)) {
                    return { path: null, aspectRatio: null, resolution: null };
                }
            }

            if (SKIPPED_EXTENSIONS.has(fileExtension)) {
                return { path: null, aspectRatio: null, resolution: null };
            }

            // Process the image to generate thumbnail under bounded Jimp concurrency
            const result = await withJimpSemaphore(() => processSingleImage(file, originalFolder, thumbnailFolder, type));
            if (result.success) {
                return { path: pathToCachedFile, aspectRatio: result.aspectRatio ?? null, resolution: result.resolution ?? null };
            } else {
                console.error(`[generateThumbnail] Failed to process image ${file}:`, result.error);
                return { path: null, aspectRatio: null, resolution: null };
            }
        } catch (error) {
            console.error(`[generateThumbnail] Unexpected error processing ${file}:`, error);
            return { path: null, aspectRatio: null, resolution: null };
        }
    })();

    inFlightThumbnails.set(pathToCachedFile, workPromise);
    try {
        return await workPromise;
    } finally {
        if (inFlightThumbnails.get(pathToCachedFile) === workPromise) {
            inFlightThumbnails.delete(pathToCachedFile);
        }
    }
}

/**
 * Processes a single image to generate its thumbnail.
 * @param {string} file - The filename of the image.
 * @param {string} originalFolder - Path to the original image folder.
 * @param {string} thumbnailFolder - Path to the thumbnail output folder.
 * @param {ThumbnailType} type - The type of thumbnail to generate.
 * @returns {Promise<{success: boolean, filename?: string, error?: string, aspectRatio?: number, resolution?: number}>} Result of the processing.
 */
async function processSingleImage(file, originalFolder, thumbnailFolder, type) {
    const pathToOriginalFile = path.join(originalFolder, file);
    const pathToCachedFile = path.join(thumbnailFolder, file);

    try {
        const [{ Jimp, JimpMime }, { ResizeStrategy }] = await getJimpDeps();
        const fileBuffer = await fs.promises.readFile(pathToOriginalFile);
        const image = await Jimp.read(fileBuffer);

        // Calculate aspect ratio from original image dimensions
        const originalWidth = image.bitmap.width;
        const originalHeight = image.bitmap.height;
        const aspectRatio = (originalHeight > 0) ? (originalWidth / originalHeight) : 1.0;

        const thumbnailResolution = getThumbnailResolution(type);

        if (type === 'bg') {
            const [configWidth, configHeight] = dimensions[type];
            const targetPixelArea = configWidth * configHeight;

            // Calculate thumbnail dimensions to maintain target pixel area while preserving aspect ratio
            // For aspect ratio w:h, if area = w*h and ratio = w/h, then:
            // w = sqrt(area * ratio) and h = sqrt(area / ratio)
            const thumbWidth = Math.round(Math.sqrt(targetPixelArea * aspectRatio));
            const thumbHeight = Math.round(Math.sqrt(targetPixelArea / aspectRatio));

            image.resize({ w: thumbWidth, h: thumbHeight, mode: ResizeStrategy.BILINEAR });
        } else if (type === 'avatar' || type === 'persona') {
            // Crop and resize to fixed dimensions in place
            const [configWidth, configHeight] = dimensions[type];
            image.cover({ w: configWidth, h: configHeight });
        }

        const buffer = pngFormat
            ? await image.getBuffer(JimpMime.png)
            : await image.getBuffer(JimpMime.jpeg, { quality: quality, jpegColorSpace: 'ycbcr' });

        await writeFileAtomic(pathToCachedFile, buffer);

        return { success: true, aspectRatio, resolution: thumbnailResolution };
    } catch (error) {
        console.warn(`[Thumbnails] Failed to process image ${file}:`, error);
        return { success: false, filename: file, error: error.message };
    }
}

/**
 * Public endpoint for serving thumbnails.
 * @param {express.Request} request - The Express request object.
 * @param {express.Response} response - The Express response object.
 */
publicRouter.get('/', async function (request, response) {
    try {
        const { file: rawFile, type, animated } = request.query;
        if (typeof rawFile !== 'string' || typeof type !== 'string') return response.sendStatus(400);
        if (!(type === 'bg' || type === 'avatar' || type === 'persona')) {
            return response.sendStatus(400);
        }

        const file = sanitize(rawFile);
        if (file !== rawFile) return response.sendStatus(403);

        const serveOriginal = async () => {
            const folder = getOriginalFolder(request.user.directories, type);
            const pathToOriginalFile = path.resolve(path.join(folder, file));
            try {
                await fs.promises.access(pathToOriginalFile);
            } catch {
                return response.sendStatus(404);
            }
            invalidateFirefoxCache(pathToOriginalFile, request, response);
            return response.sendFile(pathToOriginalFile);
        };

        if (!thumbnailsEnabled) {
            return await serveOriginal();
        }

        const animatedEnabled = animated === 'true';
        const fileExtension = path.extname(file).toLowerCase();
        const isAnimatedFormat = SKIPPED_EXTENSIONS.has(fileExtension);

        // Serve original for animated formats or GIFs
        if (animatedEnabled && isAnimatedFormat) {
            return await serveOriginal();
        }

        if (fileExtension === '.gif') {
            return await serveOriginal();
        }

        const thumbnailFolder = getThumbnailFolder(request.user.directories, type);
        const pathToCachedFile = path.join(thumbnailFolder, file);

        const cachedExists = await fs.promises.access(pathToCachedFile).then(() => true, () => false);

        // Try to generate thumbnail if it doesn't exist (skip computing metadata on cache hit)
        if (!cachedExists) {
            const thumbResult = await generateThumbnail(request.user.directories, type, file, false, null, false);
            // If generation failed (path is null), serve the original file
            if (!thumbResult.path) {
                return await serveOriginal();
            }
        }

        const readyToServe = cachedExists || await fs.promises.access(pathToCachedFile).then(() => true, () => false);
        if (readyToServe) {
            invalidateFirefoxCache(pathToCachedFile, request, response);
            return response.sendFile(file, { root: thumbnailFolder, dotfiles: 'allow' });
        }

        // Send a 404 so the frontend can display a placeholder
        return response.sendStatus(404);
    } catch (error) {
        console.error('Failed getting thumbnail', error);
        return response.sendStatus(500);
    }
});

export const router = express.Router();
router.use(publicRouter);
router.use(apiRouter);
