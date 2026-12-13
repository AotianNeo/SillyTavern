import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Buffer } from 'node:buffer';
import zlib from 'node:zlib';
import { promisify } from 'node:util';

import express from 'express';
import fetch from 'node-fetch';
import { sync as writeFileAtomicSync } from 'write-file-atomic';

import { Tokenizer } from '@agnai/web-tokenizers';
import { SentencePieceProcessor } from '@agnai/sentencepiece-js';
import tiktoken from 'tiktoken';

import { TEXTGEN_TYPES } from '../constants.js';
import { setAdditionalHeaders } from '../additional-headers.js';
import { getConfigValue, isValidUrl, trimV1 } from '../util.js';

/**
 * @typedef { (req: import('express').Request, res: import('express').Response) => Promise<any> } TokenizationHandler
 */

/**
 * @type {{[key: string]: import('tiktoken').Tiktoken}} Tokenizers cache
 */
const tokenizersCache = {};

/**
 * @type {string[]}
 */
export const TEXT_COMPLETION_MODELS = [
    'gpt-3.5-turbo-instruct',
    'gpt-3.5-turbo-instruct-0914',
    'text-davinci-003',
    'text-davinci-002',
    'text-davinci-001',
    'text-curie-001',
    'text-babbage-001',
    'text-ada-001',
    'code-davinci-002',
    'code-davinci-001',
    'code-cushman-002',
    'code-cushman-001',
    'text-davinci-edit-001',
    'code-davinci-edit-001',
    'text-embedding-ada-002',
    'text-similarity-davinci-001',
    'text-similarity-curie-001',
    'text-similarity-babbage-001',
    'text-similarity-ada-001',
    'text-search-davinci-doc-001',
    'text-search-curie-doc-001',
    'text-search-babbage-doc-001',
    'text-search-ada-doc-001',
    'code-search-babbage-code-001',
    'code-search-ada-code-001',
];

const BYTES_PER_TOKEN = 3.35;
const IS_DOWNLOAD_ALLOWED = getConfigValue('enableDownloadableTokenizers', true, 'boolean');
const gunzip = promisify(zlib.gunzip);
const utf8Decoder = new TextDecoder();

const KNOWN_TIKTOKEN_ENCODINGS = new Set([
    'o200k_base',
    'cl100k_base',
    'p50k_base',
    'p50k_edit',
    'r50k_base',
    'gpt2',
]);

const TOKEN_COUNT_CACHE_MAX_ENTRIES = 4096;
const TOKEN_COUNT_CACHE_SALT = crypto.randomBytes(16).toString('hex');
/** @type {Map<string, number>} */
const tokenCountCache = new Map();

/**
 * Computes a salted SHA-256 cache key for a canonical tokenizer and input string
 * without retaining any plaintext in memory.
 * @param {string} canonicalTokenizer Canonical tokenizer identifier
 * @param {string} text Input text
 * @returns {string} Base64url-encoded SHA-256 digest
 */
function getTokenCountCacheKey(canonicalTokenizer, text) {
    return crypto
        .createHash('sha256')
        .update(TOKEN_COUNT_CACHE_SALT)
        .update('\0')
        .update(canonicalTokenizer)
        .update('\0')
        .update(text)
        .digest('base64url');
}

/**
 * Gets a cached token count and promotes the entry to most-recently-used.
 * @param {string} key Opaque cache key
 * @returns {number | undefined}
 */
function getCachedTokenCount(key) {
    const value = tokenCountCache.get(key);
    if (value !== undefined) {
        tokenCountCache.delete(key);
        tokenCountCache.set(key, value);
    }
    return value;
}

/**
 * Stores a token count in the bounded LRU cache.
 * @param {string} key Opaque cache key
 * @param {number} count Computed token count
 */
function setCachedTokenCount(key, count) {
    if (tokenCountCache.has(key)) {
        tokenCountCache.delete(key);
    } else if (tokenCountCache.size >= TOKEN_COUNT_CACHE_MAX_ENTRIES) {
        const oldestKey = tokenCountCache.keys().next().value;
        if (oldestKey !== undefined) {
            tokenCountCache.delete(oldestKey);
        }
    }
    tokenCountCache.set(key, count);
}

/**
 * Checks whether an encoding request asked only for the token count (skipping ids and chunk decoding).
 * @param {import('express').Request} request Express request
 * @returns {boolean}
 */
function isCountOnlyRequest(request) {
    return request.query?.countOnly === '1'
        || request.query?.countOnly === 'true'
        || request.body?.countOnly === true;
}

/**
 * Guesstimates the token count for a string.
 * @param {string} str String to tokenize.
 * @returns {number} Token count.
 */
function guesstimate(str) {
    const byteLength = Buffer.byteLength(str, 'utf8');
    return Math.ceil(byteLength / BYTES_PER_TOKEN);
}

/**
 * Gets a path to the tokenizer model. Downloads the model if it's a URL.
 * @param {string} model Model URL or path
 * @param {string|undefined} fallbackModel Fallback model path
 * @returns {Promise<string>} Path to the tokenizer model
 */
async function getPathToTokenizer(model, fallbackModel) {
    if (!isValidUrl(model)) {
        return model;
    }

    try {
        const url = new URL(model);

        if (!['https:', 'http:'].includes(url.protocol)) {
            throw new Error('Invalid URL protocol');
        }

        const fileName = url.pathname.split('/').pop();

        if (!fileName) {
            throw new Error('Failed to extract the file name from the URL');
        }

        const CACHE_PATH = path.join(globalThis.DATA_ROOT, '_cache');
        if (!fs.existsSync(CACHE_PATH)) {
            fs.mkdirSync(CACHE_PATH, { recursive: true });
        }

        // If an uncompressed version exists, return it
        const isCompressed = path.extname(fileName) === '.gz';
        const uncompressedName = path.basename(fileName, '.gz');
        const uncompressedPath = path.join(CACHE_PATH, uncompressedName);
        if (isCompressed && fs.existsSync(uncompressedPath)) {
            return uncompressedPath;
        }

        const cachedFile = path.join(CACHE_PATH, fileName);
        if (fs.existsSync(cachedFile)) {
            // If the file was downloaded manually
            if (isCompressed) {
                const compressedBuffer = await fs.promises.readFile(cachedFile);
                const decompressedBuffer = await gunzip(compressedBuffer);
                writeFileAtomicSync(uncompressedPath, decompressedBuffer);
                await fs.promises.unlink(cachedFile);
                return uncompressedPath;
            }
            return cachedFile;
        }

        if (!IS_DOWNLOAD_ALLOWED) {
            throw new Error('Downloading tokenizers is disabled, the model is not cached');
        }

        console.info('Downloading tokenizer model:', model);
        const response = await fetch(model);
        if (!response.ok) {
            throw new Error(`Failed to fetch the model: ${response.status} ${response.statusText}`);
        }

        const arrayBuffer = await response.arrayBuffer();
        if (isCompressed) {
            const decompressedBuffer = await gunzip(arrayBuffer);
            writeFileAtomicSync(uncompressedPath, decompressedBuffer);
            return uncompressedPath;
        }

        writeFileAtomicSync(cachedFile, Buffer.from(arrayBuffer));
        return cachedFile;
    } catch (error) {
        const getLastSegment = str => str?.split('/')?.pop() || '';
        if (fallbackModel) {
            console.error(`Could not get a tokenizer from ${getLastSegment(model)}. Reason: ${error.message}. Using a fallback model: ${getLastSegment(fallbackModel)}.`);
            return fallbackModel;
        }

        throw new Error(`Failed to instantiate a tokenizer and fallback is not provided. Reason: ${error.message}`);
    }
}

/**
 * Sentencepiece tokenizer for tokenizing text.
 */
class SentencePieceTokenizer {
    /**
     * @type {import('@agnai/sentencepiece-js').SentencePieceProcessor | undefined} Sentencepiece tokenizer instance
     */
    #instance;
    /**
     * @type {string} Path to the tokenizer model
     */
    #model;
    /**
     * @type {string|undefined} Path to the fallback model
     */
    #fallbackModel;
    /**
     * @type {Promise<import('@agnai/sentencepiece-js').SentencePieceProcessor|null> | null} In-flight load promise
     */
    #loadingPromise = null;

    /**
     * Creates a new Sentencepiece tokenizer.
     * @param {string} model Path to the tokenizer model
     * @param {string} [fallbackModel] Path to the fallback model
     */
    constructor(model, fallbackModel) {
        this.#model = model;
        this.#fallbackModel = fallbackModel;
    }

    /**
     * Canonical cache identifier for this tokenizer.
     * @returns {string}
     */
    get cacheKey() {
        return `sp:${this.#model}`;
    }

    /**
     * Gets the Sentencepiece tokenizer instance with in-flight load deduplication.
     * @returns {Promise<import('@agnai/sentencepiece-js').SentencePieceProcessor|null>} Sentencepiece tokenizer instance
     */
    async get() {
        if (this.#instance) {
            return this.#instance;
        }

        if (!this.#loadingPromise) {
            this.#loadingPromise = (async () => {
                try {
                    const pathToModel = await getPathToTokenizer(this.#model, this.#fallbackModel);
                    const instance = new SentencePieceProcessor();
                    await instance.load(pathToModel);
                    this.#instance = instance;
                    console.info('Instantiated the tokenizer for', path.parse(pathToModel).name);
                    return this.#instance;
                } catch (error) {
                    console.error('Sentencepiece tokenizer failed to load: ' + this.#model, error);
                    this.#loadingPromise = null;
                    return null;
                }
            })();
        }

        return this.#loadingPromise;
    }
}

/**
 * Web tokenizer for tokenizing text.
 */
class WebTokenizer {
    /**
     * @type {Tokenizer | undefined} Web tokenizer instance
     */
    #instance;
    /**
     * @type {string} Path to the tokenizer model
     */
    #model;
    /**
     * @type {string|undefined} Path to the fallback model
     */
    #fallbackModel;
    /**
     * @type {Promise<Tokenizer|null> | null} In-flight load promise
     */
    #loadingPromise = null;

    /**
     * Creates a new Web tokenizer.
     * @param {string} model Path to the tokenizer model
     * @param {string} [fallbackModel] Path to the fallback model
     */
    constructor(model, fallbackModel) {
        this.#model = model;
        this.#fallbackModel = fallbackModel;
    }

    /**
     * Canonical cache identifier for this tokenizer.
     * @returns {string}
     */
    get cacheKey() {
        return `wt:${this.#model}`;
    }

    /**
     * Gets the Web tokenizer instance with in-flight load deduplication.
     * @returns {Promise<Tokenizer|null>} Web tokenizer instance
     */
    async get() {
        if (this.#instance) {
            return this.#instance;
        }

        if (!this.#loadingPromise) {
            this.#loadingPromise = (async () => {
                try {
                    const pathToModel = await getPathToTokenizer(this.#model, this.#fallbackModel);
                    const fileBuffer = await fs.promises.readFile(pathToModel);
                    const instance = await Tokenizer.fromJSON(fileBuffer);
                    this.#instance = instance;
                    console.info('Instantiated the tokenizer for', path.parse(pathToModel).name);
                    return this.#instance;
                } catch (error) {
                    console.error('Web tokenizer failed to load: ' + this.#model, error);
                    this.#loadingPromise = null;
                    return null;
                }
            })();
        }

        return this.#loadingPromise;
    }
}

const spp_llama = new SentencePieceTokenizer('src/tokenizers/llama.model');
const spp_nerd = new SentencePieceTokenizer('src/tokenizers/nerdstash.model');
const spp_nerd_v2 = new SentencePieceTokenizer('src/tokenizers/nerdstash_v2.model');
const spp_mistral = new SentencePieceTokenizer('src/tokenizers/mistral.model');
const spp_yi = new SentencePieceTokenizer('src/tokenizers/yi.model');
const spp_gemma = new SentencePieceTokenizer('src/tokenizers/gemma.model');
const spp_jamba = new SentencePieceTokenizer('src/tokenizers/jamba.model');
const claude_tokenizer = new WebTokenizer('src/tokenizers/claude.json');
const llama3_tokenizer = new WebTokenizer('src/tokenizers/llama3.json');
const commandRTokenizer = new WebTokenizer('https://github.com/SillyTavern/SillyTavern-Tokenizers/raw/main/command-r.json.gz', 'src/tokenizers/llama3.json');
const commandATokenizer = new WebTokenizer('https://github.com/SillyTavern/SillyTavern-Tokenizers/raw/main/command-a.json.gz', 'src/tokenizers/llama3.json');
const qwen2Tokenizer = new WebTokenizer('https://github.com/SillyTavern/SillyTavern-Tokenizers/raw/main/qwen2.json.gz', 'src/tokenizers/llama3.json');
const nemoTokenizer = new WebTokenizer('https://github.com/SillyTavern/SillyTavern-Tokenizers/raw/main/nemo.json.gz', 'src/tokenizers/llama3.json');
const deepseekTokenizer = new WebTokenizer('https://github.com/SillyTavern/SillyTavern-Tokenizers/raw/main/deepseek.json.gz', 'src/tokenizers/llama3.json');

export const sentencepieceTokenizers = [
    'llama',
    'nerdstash',
    'nerdstash_v2',
    'mistral',
    'yi',
    'gemma',
    'jamba',
];

export const webTokenizers = [
    'claude',
    'llama3',
    'command-r',
    'command-a',
    'qwen2',
    'nemo',
    'deepseek',
];

/**
 * Gets the Sentencepiece tokenizer by the model name.
 * @param {string} model Sentencepiece model name
 * @returns {SentencePieceTokenizer|null} Sentencepiece tokenizer
 */
export function getSentencepiceTokenizer(model) {
    if (model.includes('llama')) {
        return spp_llama;
    }

    if (model.includes('nerdstash_v2')) {
        return spp_nerd_v2;
    }

    if (model.includes('nerdstash')) {
        return spp_nerd;
    }

    if (model.includes('mistral')) {
        return spp_mistral;
    }

    if (model.includes('yi')) {
        return spp_yi;
    }

    if (model.includes('gemma')) {
        return spp_gemma;
    }

    if (model.includes('jamba')) {
        return spp_jamba;
    }

    return null;
}

/**
 * Gets the Web tokenizer by the model name.
 * @param {string} model Web tokenizer model name
 * @returns {WebTokenizer|null} Web tokenizer
 */
export function getWebTokenizer(model) {
    if (model.includes('llama3')) {
        return llama3_tokenizer;
    }

    if (model.includes('claude')) {
        return claude_tokenizer;
    }

    if (model.includes('command-r')) {
        return commandRTokenizer;
    }

    if (model.includes('command-a')) {
        return commandATokenizer;
    }

    if (model.includes('qwen2')) {
        return qwen2Tokenizer;
    }

    if (model.includes('nemo')) {
        return nemoTokenizer;
    }

    if (model.includes('deepseek')) {
        return deepseekTokenizer;
    }

    return null;
}

/**
 * Counts tokens for text using a loaded SentencePiece instance with LRU caching.
 * @param {import('@agnai/sentencepiece-js').SentencePieceProcessor} instance Loaded processor
 * @param {string} canonicalKey Canonical tokenizer cache key
 * @param {string} text Text to count
 * @returns {number} Token count
 */
function countSentencepieceTextCached(instance, canonicalKey, text) {
    const cacheKey = getTokenCountCacheKey(canonicalKey, text);
    const cached = getCachedTokenCount(cacheKey);
    if (cached !== undefined) {
        return cached;
    }
    const count = instance.encodeIds(text).length;
    setCachedTokenCount(cacheKey, count);
    return count;
}

/**
 * Counts tokens for text using a loaded WebTokenizer instance with LRU caching.
 * @param {Tokenizer} instance Loaded tokenizer
 * @param {string} canonicalKey Canonical tokenizer cache key
 * @param {string} text Text to count
 * @returns {number} Token count
 */
function countWebTokenizerTextCached(instance, canonicalKey, text) {
    const cacheKey = getTokenCountCacheKey(canonicalKey, text);
    const cached = getCachedTokenCount(cacheKey);
    if (cached !== undefined) {
        return cached;
    }
    const count = instance.encode(text).length;
    setCachedTokenCount(cacheKey, count);
    return count;
}

/**
 * Counts tokens for text using a Tiktoken instance with LRU caching.
 * @param {import('tiktoken').Tiktoken} tokenizer Tiktoken instance
 * @param {string} encodingName Canonical BPE encoding name
 * @param {any} text Text to count
 * @returns {number} Token count
 */
function countTiktokenTextCached(tokenizer, encodingName, text) {
    if (typeof text !== 'string') {
        return tokenizer.encode(text).length;
    }
    const cacheKey = getTokenCountCacheKey(`tiktoken:${encodingName}`, text);
    const cached = getCachedTokenCount(cacheKey);
    if (cached !== undefined) {
        return cached;
    }
    const count = tokenizer.encode(text).length;
    setCachedTokenCount(cacheKey, count);
    return count;
}

/**
 * Decodes each token ID into its string chunk using a single reused Uint32Array.
 * @param {import('tiktoken').Tiktoken} tokenizer Tiktoken instance
 * @param {number[] | Uint32Array} ids Token IDs
 * @returns {string[]} Decoded token chunks
 */
function getTiktokenChunks(tokenizer, ids) {
    const chunks = new Array(ids.length);
    const single = new Uint32Array(1);

    for (let i = 0; i < ids.length; i++) {
        single[0] = ids[i];
        const chunkTextBytes = tokenizer.decode(single);
        chunks[i] = utf8Decoder.decode(chunkTextBytes);
    }

    return chunks;
}

/**
 * Gets the token chunks for the given token IDs using the Web tokenizer.
 * @param {Tokenizer} tokenizer Web tokenizer instance
 * @param {number[]} ids Token IDs
 * @returns {string[]} Token chunks
 */
function getWebTokenizersChunks(tokenizer, ids) {
    const chunks = [];

    for (let i = 0, lastProcessed = 0; i < ids.length; i++) {
        const chunkIds = ids.slice(lastProcessed, i + 1);
        const chunkText = tokenizer.decode(new Int32Array(chunkIds));
        if (chunkText === '�') {
            continue;
        }
        chunks.push(chunkText);
        lastProcessed = i + 1;
    }

    return chunks;
}

/**
 * Gets the tokenizer model by the model name.
 * @param {string} requestModel Models to use for tokenization
 * @returns {string} Tokenizer model to use
 */
export function getTokenizerModel(requestModel) {
    if (requestModel === 'o1' || requestModel.includes('o1-preview') || requestModel.includes('o1-mini') || requestModel.includes('o3-mini')) {
        return 'o1';
    }

    if (requestModel.includes('gpt-5') || /gpt-6(?:\.\d+)?-/.test(requestModel) || requestModel.includes('o3') || requestModel.includes('o4-mini')) {
        return 'o1';
    }

    if (requestModel.includes('gpt-4o') || requestModel.includes('chatgpt-4o-latest')) {
        return 'gpt-4o';
    }

    if (requestModel.includes('gpt-4.1') || requestModel.includes('gpt-4.5')) {
        return 'gpt-4o';
    }

    if (requestModel.includes('gpt-4-32k')) {
        return 'gpt-4-32k';
    }

    if (requestModel.includes('gpt-4')) {
        return 'gpt-4';
    }

    if (requestModel.includes('gpt-3.5-turbo-0301')) {
        return 'gpt-3.5-turbo-0301';
    }

    if (requestModel.includes('gpt-3.5-turbo')) {
        return 'gpt-3.5-turbo';
    }

    if (TEXT_COMPLETION_MODELS.includes(requestModel)) {
        return requestModel;
    }

    if (requestModel.includes('claude')) {
        return 'claude';
    }

    if (requestModel.includes('llama3') || requestModel.includes('llama-3')) {
        return 'llama3';
    }

    if (requestModel.includes('llama')) {
        return 'llama';
    }

    if (requestModel.includes('mistral')) {
        return 'mistral';
    }

    if (requestModel.includes('yi')) {
        return 'yi';
    }

    if (requestModel.includes('deepseek')) {
        return 'deepseek';
    }

    if (requestModel.includes('gemma') || requestModel.includes('gemini') || requestModel.includes('learnlm')) {
        return 'gemma';
    }

    if (requestModel.includes('jamba')) {
        return 'jamba';
    }

    if (requestModel.includes('qwen2')) {
        return 'qwen2';
    }

    if (requestModel.includes('command-r')) {
        return 'command-r';
    }

    if (requestModel.includes('command-a')) {
        return 'command-a';
    }

    if (requestModel.includes('nemo')) {
        return 'nemo';
    }

    // default
    return 'gpt-3.5-turbo';
}

/**
 * Resolves a model alias to its canonical Tiktoken BPE encoding name so aliases share one WASM instance.
 * @param {string} model Model or encoding name
 * @returns {string} Canonical encoding name
 */
function getTiktokenEncodingName(model) {
    if (KNOWN_TIKTOKEN_ENCODINGS.has(model)) {
        return model;
    }
    try {
        return tiktoken.get_encoding_name_for_model(model);
    } catch {
        return model;
    }
}

export function getTiktokenTokenizer(model) {
    const encodingName = getTiktokenEncodingName(model);
    if (tokenizersCache[encodingName]) {
        return tokenizersCache[encodingName];
    }

    const tokenizer = KNOWN_TIKTOKEN_ENCODINGS.has(encodingName)
        ? tiktoken.get_encoding(encodingName)
        : tiktoken.encoding_for_model(model);
    console.info('Instantiated the tokenizer for', encodingName);
    tokenizersCache[encodingName] = tokenizer;
    return tokenizer;
}

/**
 * Counts the tokens for the given messages using the WebTokenizer and Claude prompt conversion.
 * @param {Tokenizer} tokenizer Web tokenizer
 * @param {object[]} messages Array of messages
 * @returns {number} Number of tokens
 */
export function countWebTokenizerTokens(tokenizer, messages) {
    const jsonBody = messages.flatMap(x => Object.values(x)).join('\n\n');

    // Fallback to strlen estimation
    if (!tokenizer) {
        return guesstimate(jsonBody);
    }

    const count = tokenizer.encode(jsonBody).length;
    return count;
}

/**
 * Creates an API handler for encoding Sentencepiece tokens.
 * @param {SentencePieceTokenizer} tokenizer Sentencepiece tokenizer
 * @returns {TokenizationHandler} Handler function
 */
function createSentencepieceEncodingHandler(tokenizer) {
    /**
     * Request handler for encoding Sentencepiece tokens.
     * @param {import('express').Request} request
     * @param {import('express').Response} response
     */
    return async function (request, response) {
        const countOnly = isCountOnlyRequest(request);
        try {
            if (!request.body) {
                return response.sendStatus(400);
            }

            const text = request.body.text || '';
            const instance = await tokenizer?.get();

            if (countOnly) {
                const count = instance
                    ? countSentencepieceTextCached(instance, tokenizer.cacheKey, text)
                    : guesstimate(text);
                return response.send({ count });
            }

            if (!instance) {
                return response.send({ ids: [], count: guesstimate(text), chunks: undefined });
            }

            const ids = instance.encodeIds(text);
            const chunks = instance.encodePieces(text);
            return response.send({ ids, count: ids.length, chunks });
        } catch (error) {
            console.error(error);
            return response.send(countOnly ? { count: 0 } : { ids: [], count: 0, chunks: [] });
        }
    };
}

/**
 * Creates an API handler for decoding Sentencepiece tokens.
 * @param {SentencePieceTokenizer} tokenizer Sentencepiece tokenizer
 * @returns {TokenizationHandler} Handler function
 */
function createSentencepieceDecodingHandler(tokenizer) {
    /**
     * Request handler for decoding Sentencepiece tokens.
     * @param {import('express').Request} request
     * @param {import('express').Response} response
     */
    return async function (request, response) {
        try {
            if (!request.body) {
                return response.sendStatus(400);
            }

            const ids = request.body.ids || [];
            const instance = await tokenizer?.get();
            if (!instance) throw new Error('Failed to load the Sentencepiece tokenizer');
            const ops = ids.map(id => instance.decodeIds([id]));
            const chunks = await Promise.all(ops);
            const text = chunks.join('');
            return response.send({ text, chunks });
        } catch (error) {
            console.error(error);
            return response.send({ text: '', chunks: [] });
        }
    };
}

/**
 * Creates an API handler for encoding Tiktoken tokens.
 * @param {string} modelId Tiktoken model ID
 * @returns {TokenizationHandler} Handler function
 */
function createTiktokenEncodingHandler(modelId) {
    /**
     * Request handler for encoding Tiktoken tokens.
     * @param {import('express').Request} request
     * @param {import('express').Response} response
     */
    return async function (request, response) {
        const countOnly = isCountOnlyRequest(request);
        try {
            if (!request.body) {
                return response.sendStatus(400);
            }

            const text = request.body.text || '';
            const encodingName = getTiktokenEncodingName(modelId);
            const tokenizer = getTiktokenTokenizer(modelId);

            if (countOnly) {
                const count = countTiktokenTextCached(tokenizer, encodingName, text);
                return response.send({ count });
            }

            const tokens = Array.from(tokenizer.encode(text));
            const chunks = getTiktokenChunks(tokenizer, tokens);
            return response.send({ ids: tokens, count: tokens.length, chunks });
        } catch (error) {
            console.error(error);
            return response.send(countOnly ? { count: 0 } : { ids: [], count: 0, chunks: [] });
        }
    };
}

/**
 * Creates an API handler for decoding Tiktoken tokens.
 * @param {string} modelId Tiktoken model ID
 * @returns {TokenizationHandler} Handler function
 */
function createTiktokenDecodingHandler(modelId) {
    /**
     * Request handler for decoding Tiktoken tokens.
     * @param {import('express').Request} request
     * @param {import('express').Response} response
     */
    return async function (request, response) {
        try {
            if (!request.body) {
                return response.sendStatus(400);
            }

            const ids = request.body.ids || [];
            const tokenizer = getTiktokenTokenizer(modelId);
            const textBytes = tokenizer.decode(new Uint32Array(ids));
            const text = utf8Decoder.decode(textBytes);
            return response.send({ text });
        } catch (error) {
            console.error(error);
            return response.send({ text: '' });
        }
    };
}

/**
 * Creates an API handler for encoding WebTokenizer tokens.
 * @param {WebTokenizer} tokenizer WebTokenizer instance
 * @returns {TokenizationHandler} Handler function
 */
function createWebTokenizerEncodingHandler(tokenizer) {
    /**
     * Request handler for encoding WebTokenizer tokens.
     * @param {import('express').Request} request
     * @param {import('express').Response} response
     */
    return async function (request, response) {
        const countOnly = isCountOnlyRequest(request);
        try {
            if (!request.body) {
                return response.sendStatus(400);
            }

            const text = request.body.text || '';
            const instance = await tokenizer?.get();
            if (!instance) throw new Error('Failed to load the Web tokenizer');

            if (countOnly) {
                const count = countWebTokenizerTextCached(instance, tokenizer.cacheKey, text);
                return response.send({ count });
            }

            const tokens = Array.from(instance.encode(text));
            const chunks = getWebTokenizersChunks(instance, tokens);
            return response.send({ ids: tokens, count: tokens.length, chunks });
        } catch (error) {
            console.error(error);
            return response.send(countOnly ? { count: 0 } : { ids: [], count: 0, chunks: [] });
        }
    };
}

/**
 * Creates an API handler for decoding WebTokenizer tokens.
 * @param {WebTokenizer} tokenizer WebTokenizer instance
 * @returns {TokenizationHandler} Handler function
 */
function createWebTokenizerDecodingHandler(tokenizer) {
    /**
     * Request handler for decoding WebTokenizer tokens.
     * @param {import('express').Request} request
     * @param {import('express').Response} response
     * @returns {Promise<any>}
     */
    return async function (request, response) {
        try {
            if (!request.body) {
                return response.sendStatus(400);
            }

            const ids = request.body.ids || [];
            const instance = await tokenizer?.get();
            if (!instance) throw new Error('Failed to load the Web tokenizer');
            const chunks = getWebTokenizersChunks(instance, ids);
            const text = instance.decode(new Int32Array(ids));
            return response.send({ text, chunks });
        } catch (error) {
            console.error(error);
            return response.send({ text: '', chunks: [] });
        }
    };
}

export const router = express.Router();

router.post('/llama/encode', createSentencepieceEncodingHandler(spp_llama));
router.post('/nerdstash/encode', createSentencepieceEncodingHandler(spp_nerd));
router.post('/nerdstash_v2/encode', createSentencepieceEncodingHandler(spp_nerd_v2));
router.post('/mistral/encode', createSentencepieceEncodingHandler(spp_mistral));
router.post('/yi/encode', createSentencepieceEncodingHandler(spp_yi));
router.post('/gemma/encode', createSentencepieceEncodingHandler(spp_gemma));
router.post('/jamba/encode', createSentencepieceEncodingHandler(spp_jamba));
router.post('/gpt2/encode', createTiktokenEncodingHandler('gpt2'));
router.post('/claude/encode', createWebTokenizerEncodingHandler(claude_tokenizer));
router.post('/llama3/encode', createWebTokenizerEncodingHandler(llama3_tokenizer));
router.post('/qwen2/encode', createWebTokenizerEncodingHandler(qwen2Tokenizer));
router.post('/command-r/encode', createWebTokenizerEncodingHandler(commandRTokenizer));
router.post('/command-a/encode', createWebTokenizerEncodingHandler(commandATokenizer));
router.post('/nemo/encode', createWebTokenizerEncodingHandler(nemoTokenizer));
router.post('/deepseek/encode', createWebTokenizerEncodingHandler(deepseekTokenizer));
router.post('/llama/decode', createSentencepieceDecodingHandler(spp_llama));
router.post('/nerdstash/decode', createSentencepieceDecodingHandler(spp_nerd));
router.post('/nerdstash_v2/decode', createSentencepieceDecodingHandler(spp_nerd_v2));
router.post('/mistral/decode', createSentencepieceDecodingHandler(spp_mistral));
router.post('/yi/decode', createSentencepieceDecodingHandler(spp_yi));
router.post('/gemma/decode', createSentencepieceDecodingHandler(spp_gemma));
router.post('/jamba/decode', createSentencepieceDecodingHandler(spp_jamba));
router.post('/gpt2/decode', createTiktokenDecodingHandler('gpt2'));
router.post('/claude/decode', createWebTokenizerDecodingHandler(claude_tokenizer));
router.post('/llama3/decode', createWebTokenizerDecodingHandler(llama3_tokenizer));
router.post('/qwen2/decode', createWebTokenizerDecodingHandler(qwen2Tokenizer));
router.post('/command-r/decode', createWebTokenizerDecodingHandler(commandRTokenizer));
router.post('/command-a/decode', createWebTokenizerDecodingHandler(commandATokenizer));
router.post('/nemo/decode', createWebTokenizerDecodingHandler(nemoTokenizer));
router.post('/deepseek/decode', createWebTokenizerDecodingHandler(deepseekTokenizer));

router.post('/openai/encode', async function (req, res) {
    try {
        const queryModel = String(req.query.model || '');

        if (queryModel.includes('llama3') || queryModel.includes('llama-3')) {
            const handler = createWebTokenizerEncodingHandler(llama3_tokenizer);
            return handler(req, res);
        }

        if (queryModel.includes('llama')) {
            const handler = createSentencepieceEncodingHandler(spp_llama);
            return handler(req, res);
        }

        if (queryModel.includes('mistral')) {
            const handler = createSentencepieceEncodingHandler(spp_mistral);
            return handler(req, res);
        }

        if (queryModel.includes('yi')) {
            const handler = createSentencepieceEncodingHandler(spp_yi);
            return handler(req, res);
        }

        if (queryModel.includes('claude')) {
            const handler = createWebTokenizerEncodingHandler(claude_tokenizer);
            return handler(req, res);
        }

        if (queryModel.includes('gemma') || queryModel.includes('gemini')) {
            const handler = createSentencepieceEncodingHandler(spp_gemma);
            return handler(req, res);
        }

        if (queryModel.includes('jamba')) {
            const handler = createSentencepieceEncodingHandler(spp_jamba);
            return handler(req, res);
        }

        if (queryModel.includes('qwen2')) {
            const handler = createWebTokenizerEncodingHandler(qwen2Tokenizer);
            return handler(req, res);
        }

        if (queryModel.includes('command-r')) {
            const handler = createWebTokenizerEncodingHandler(commandRTokenizer);
            return handler(req, res);
        }

        if (queryModel.includes('command-a')) {
            const handler = createWebTokenizerEncodingHandler(commandATokenizer);
            return handler(req, res);
        }

        if (queryModel.includes('nemo')) {
            const handler = createWebTokenizerEncodingHandler(nemoTokenizer);
            return handler(req, res);
        }

        if (queryModel.includes('deepseek')) {
            const handler = createWebTokenizerEncodingHandler(deepseekTokenizer);
            return handler(req, res);
        }

        const model = getTokenizerModel(queryModel);
        const handler = createTiktokenEncodingHandler(model);
        return handler(req, res);
    } catch (error) {
        console.error(error);
        return res.send(isCountOnlyRequest(req) ? { count: 0 } : { ids: [], count: 0, chunks: [] });
    }
});

router.post('/openai/decode', async function (req, res) {
    try {
        const queryModel = String(req.query.model || '');

        if (queryModel.includes('llama3') || queryModel.includes('llama-3')) {
            const handler = createWebTokenizerDecodingHandler(llama3_tokenizer);
            return handler(req, res);
        }

        if (queryModel.includes('llama')) {
            const handler = createSentencepieceDecodingHandler(spp_llama);
            return handler(req, res);
        }

        if (queryModel.includes('mistral')) {
            const handler = createSentencepieceDecodingHandler(spp_mistral);
            return handler(req, res);
        }

        if (queryModel.includes('yi')) {
            const handler = createSentencepieceDecodingHandler(spp_yi);
            return handler(req, res);
        }

        if (queryModel.includes('claude')) {
            const handler = createWebTokenizerDecodingHandler(claude_tokenizer);
            return handler(req, res);
        }

        if (queryModel.includes('gemma') || queryModel.includes('gemini')) {
            const handler = createSentencepieceDecodingHandler(spp_gemma);
            return handler(req, res);
        }

        if (queryModel.includes('jamba')) {
            const handler = createSentencepieceDecodingHandler(spp_jamba);
            return handler(req, res);
        }

        if (queryModel.includes('qwen2')) {
            const handler = createWebTokenizerDecodingHandler(qwen2Tokenizer);
            return handler(req, res);
        }

        if (queryModel.includes('command-r')) {
            const handler = createWebTokenizerDecodingHandler(commandRTokenizer);
            return handler(req, res);
        }

        if (queryModel.includes('command-a')) {
            const handler = createWebTokenizerDecodingHandler(commandATokenizer);
            return handler(req, res);
        }

        if (queryModel.includes('nemo')) {
            const handler = createWebTokenizerDecodingHandler(nemoTokenizer);
            return handler(req, res);
        }

        if (queryModel.includes('deepseek')) {
            const handler = createWebTokenizerDecodingHandler(deepseekTokenizer);
            return handler(req, res);
        }

        const model = getTokenizerModel(queryModel);
        const handler = createTiktokenDecodingHandler(model);
        return handler(req, res);
    } catch (error) {
        console.error(error);
        return res.send({ text: '' });
    }
});

const openaiCountWebTokenizers = {
    'claude': claude_tokenizer,
    'llama3': llama3_tokenizer,
    'llama-3': llama3_tokenizer,
    'qwen2': qwen2Tokenizer,
    'command-r': commandRTokenizer,
    'command-a': commandATokenizer,
    'nemo': nemoTokenizer,
    'deepseek': deepseekTokenizer,
};

const openaiCountSentencepieceTokenizers = {
    'llama': spp_llama,
    'mistral': spp_mistral,
    'yi': spp_yi,
    'gemma': spp_gemma,
    'gemini': spp_gemma,
    'jamba': spp_jamba,
};

router.post('/openai/count', async function (req, res) {
    const perMessage = req.query?.perMessage === '1' || req.query?.perMessage === 'true';
    try {
        if (!req.body) return res.sendStatus(400);

        let num_tokens = 0;
        const queryModel = String(req.query.model || '');
        const model = getTokenizerModel(queryModel);

        if (Object.hasOwn(openaiCountWebTokenizers, model)) {
            const tokenizer = openaiCountWebTokenizers[model];
            const instance = await tokenizer.get();
            if (!instance) throw new Error(`Failed to load the ${model} tokenizer`);

            if (perMessage) {
                const counts = req.body.map((msg) => {
                    const text = Object.values(msg).join('\n\n');
                    return countWebTokenizerTextCached(instance, tokenizer.cacheKey, text);
                });
                const total = counts.reduce((acc, count) => acc + count, 0);
                return res.send({ counts, total });
            }

            const jsonBody = req.body.flatMap(x => Object.values(x)).join('\n\n');
            num_tokens = countWebTokenizerTextCached(instance, tokenizer.cacheKey, jsonBody);
            return res.send({ 'token_count': num_tokens });
        }

        if (Object.hasOwn(openaiCountSentencepieceTokenizers, model)) {
            const tokenizer = openaiCountSentencepieceTokenizers[model];
            const instance = await tokenizer.get();

            if (perMessage) {
                const counts = req.body.map((msg) => {
                    const text = Object.values(msg).join('\n\n');
                    return instance
                        ? countSentencepieceTextCached(instance, tokenizer.cacheKey, text)
                        : guesstimate(text);
                });
                const total = counts.reduce((acc, count) => acc + count, 0);
                return res.send({ counts, total });
            }

            const jsonBody = req.body.flatMap(x => Object.values(x)).join('\n\n');
            num_tokens = instance
                ? countSentencepieceTextCached(instance, tokenizer.cacheKey, jsonBody)
                : guesstimate(jsonBody);
            return res.send({ 'token_count': num_tokens });
        }

        const isGpt350301 = queryModel.includes('gpt-3.5-turbo-0301');
        const tokensPerName = isGpt350301 ? -1 : 1;
        const tokensPerMessage = isGpt350301 ? 4 : 3;
        const tokensPadding = 3;
        // NB: Since 2023-10-14, the GPT-3.5 Turbo 0301 model shoves in 7-9 extra tokens to every message.
        // More details: https://community.openai.com/t/gpt-3-5-turbo-0301-showing-different-behavior-suddenly/431326/14
        const extra0301 = isGpt350301 ? 9 : 0;

        const encodingName = getTiktokenEncodingName(model);
        const tokenizer = getTiktokenTokenizer(model);

        if (perMessage) {
            const counts = req.body.map((msg) => {
                let messageTokens = 0;
                try {
                    messageTokens += tokensPerMessage;
                    for (const [key, value] of Object.entries(msg)) {
                        messageTokens += countTiktokenTextCached(tokenizer, encodingName, value);
                        if (key == 'name') {
                            messageTokens += tokensPerName;
                        }
                    }
                } catch {
                    console.warn('Error tokenizing message:', msg);
                }
                return messageTokens + tokensPadding + extra0301;
            });
            const total = counts.reduce((acc, count) => acc + count, 0);
            return res.send({ counts, total });
        }

        for (const msg of req.body) {
            try {
                num_tokens += tokensPerMessage;
                for (const [key, value] of Object.entries(msg)) {
                    num_tokens += countTiktokenTextCached(tokenizer, encodingName, value);
                    if (key == 'name') {
                        num_tokens += tokensPerName;
                    }
                }
            } catch {
                console.warn('Error tokenizing message:', msg);
            }
        }
        num_tokens += tokensPadding + extra0301;

        // not needed for cached tokenizers
        //tokenizer.free();

        res.send({ 'token_count': num_tokens });
    } catch (error) {
        console.error('An error counting tokens, using fallback estimation method', error);
        if (perMessage && Array.isArray(req.body)) {
            const counts = req.body.map(msg => guesstimate(JSON.stringify(msg)));
            const total = counts.reduce((acc, count) => acc + count, 0);
            return res.send({ counts, total });
        }
        const jsonBody = JSON.stringify(req.body);
        const num_tokens = guesstimate(jsonBody);
        res.send({ 'token_count': num_tokens });
    }
});

router.post('/remote/kobold/count', async function (request, response) {
    if (!request.body) {
        return response.sendStatus(400);
    }
    const text = String(request.body.text) || '';
    const baseUrl = String(request.body.url);

    try {
        const args = {
            method: 'POST',
            body: JSON.stringify({ 'prompt': text }),
            headers: { 'Content-Type': 'application/json' },
        };

        let url = String(baseUrl).replace(/\/$/, '');
        url += '/extra/tokencount';

        const result = await fetch(url, args);

        if (!result.ok) {
            console.warn(`API returned error: ${result.status} ${result.statusText}`);
            return response.send({ error: true });
        }

        /** @type {any} */
        const data = await result.json();
        const count = data.value;
        const ids = data.ids ?? [];
        return response.send({ count, ids });
    } catch (error) {
        console.error(error);
        return response.send({ error: true });
    }
});

router.post('/remote/textgenerationwebui/encode', async function (request, response) {
    if (!request.body) {
        return response.sendStatus(400);
    }
    const text = String(request.body.text) || '';
    const baseUrl = String(request.body.url);
    const model = String(request.body.model) || '';

    try {
        const args = {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
        };

        setAdditionalHeaders(request, args, baseUrl);

        // Convert to string + remove trailing slash + /v1 suffix
        let url = trimV1(baseUrl);

        switch (request.body.api_type) {
            case TEXTGEN_TYPES.TABBY:
                url += '/v1/token/encode';
                args.body = JSON.stringify({ 'text': text, 'add_bos_token': false, 'encode_special_tokens': false });
                break;
            case TEXTGEN_TYPES.KOBOLDCPP:
                url += '/api/extra/tokencount';
                args.body = JSON.stringify({ 'prompt': text, 'special': false });
                break;
            case TEXTGEN_TYPES.LLAMACPP:
                url += '/tokenize';
                args.body = JSON.stringify({ 'model': model, 'content': text });
                break;
            case TEXTGEN_TYPES.VLLM:
                url += '/tokenize';
                args.body = JSON.stringify({ 'model': model, 'prompt': text });
                break;
            case TEXTGEN_TYPES.APHRODITE:
                url += '/v1/tokenize';
                args.body = JSON.stringify({ 'model': model, 'prompt': text });
                break;
            case TEXTGEN_TYPES.OOBA:
                url += '/v1/internal/encode';
                args.body = JSON.stringify({ 'text': text });
                break;
            default:
                return response.sendStatus(400);
        }

        const result = await fetch(url, args);

        if (!result.ok) {
            console.warn(`API returned error: ${result.status} ${result.statusText}`);
            return response.send({ error: true });
        }

        /** @type {any} */
        const data = await result.json();
        const count = (data?.length ?? data?.count ?? data?.value ?? data?.tokens?.length);
        const ids = (data?.tokens ?? data?.ids ?? []);

        return response.send({ count, ids });
    } catch (error) {
        console.error(error);
        return response.send({ error: true });
    }
});
