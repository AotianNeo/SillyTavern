/**
 * When applied, this middleware will ensure the request contains the required header for basic authentication and only
 * allow access to the endpoint after successful authentication.
 */
import { Buffer } from 'node:buffer';
import crypto from 'node:crypto';
import path from 'node:path';
import util from 'node:util';
import storage from 'node-persist';
import { RateLimiterMemory, RateLimiterRes } from 'rate-limiter-flexible';
import { toKey, getCookieSecret } from '../users.js';
import { getConfigValue, safeReadFileSync } from '../util.js';
import { getIpAddress, retryAfter } from '../express-common.js';

const PER_USER_BASIC_AUTH = !!getConfigValue('perUserBasicAuth', false, 'boolean');
const ENABLE_ACCOUNTS = !!getConfigValue('enableUserAccounts', false, 'boolean');
const USE_PER_USER_AUTH = PER_USER_BASIC_AUTH && ENABLE_ACCOUNTS;
const PREFER_REAL_IP_HEADER = !!getConfigValue('rateLimiting.preferRealIpHeader', false, 'boolean');
const BASIC_AUTH_ATTEMPTS = getConfigValue('rateLimiting.basicAuthMaxAttempts', 5, 'number');
const BASIC_AUTH_USERNAME = getConfigValue('basicAuthUser.username');
const BASIC_AUTH_PASSWORD = getConfigValue('basicAuthUser.password');

const AUTH_CACHE_TTL_MS = 60 * 1000;
const AUTH_CACHE_MAX_ENTRIES = 1024;

const scryptAsync = util.promisify(crypto.scrypt);

let unauthorizedWebpage = safeReadFileSync(path.join(globalThis.DATA_ROOT, '_errors', 'unauthorized.html'));
/** @type {string | null} */
let cachedHmacSecret = null;

/**
 * Bounded 60s TTL cache for verified per-user Basic Auth credentials.
 * @type {Map<string, { expiresAt: number, passwordHash: string, salt: string }>}
 */
const perUserAuthCache = new Map();

const basicAuthLimiter = new RateLimiterMemory({
    points: BASIC_AUTH_ATTEMPTS > 0 ? BASIC_AUTH_ATTEMPTS : Number.MAX_SAFE_INTEGER,
    duration: 60,
});

/**
 * Returns the cached unauthorized error page HTML.
 * @returns {string} HTML content
 */
function getUnauthorizedWebpage() {
    if (unauthorizedWebpage === null) {
        unauthorizedWebpage = safeReadFileSync(path.join(globalThis.DATA_ROOT, '_errors', 'unauthorized.html')) ?? '';
    }
    return unauthorizedWebpage;
}

/**
 * Returns the HMAC secret used to key the per-user credential cache.
 * @returns {string} Secret key
 */
function getAuthCacheSecret() {
    if (!cachedHmacSecret) {
        cachedHmacSecret = getCookieSecret(globalThis.DATA_ROOT);
    }
    return cachedHmacSecret;
}

/**
 * Computes an HMAC-SHA256 cache key for a username/password pair.
 * @param {string} username Username
 * @param {string} password Password
 * @returns {string} Hex digest
 */
function getAuthCacheKey(username, password) {
    return crypto.createHmac('sha256', getAuthCacheSecret())
        .update(`${username}\0${password}`)
        .digest('hex');
}

/**
 * Asynchronously hashes a password using scrypt with the same parameters as users.js:getPasswordHash.
 * @param {string} password Password to hash
 * @param {string} salt Salt to use for hashing
 * @returns {Promise<string>} Base64-encoded hash
 */
async function getPasswordHashAsync(password, salt) {
    const derivedKey = await scryptAsync(password.normalize(), salt, 64);
    return /** @type {Buffer} */ (derivedKey).toString('base64');
}

/**
 * Constant-time string comparison.
 * @param {string} a First string
 * @param {string} b Second string
 * @returns {boolean} True if strings are identical
 */
function timingSafeStringEqual(a, b) {
    const bufA = Buffer.from(a);
    const bufB = Buffer.from(b);
    return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Verifies per-user Basic Auth credentials using async scrypt with a bounded 60s TTL cache.
 * Always verifies that the user still exists, is enabled, and matches the stored hash/salt.
 * @param {string} username User handle
 * @param {string} password Plaintext password
 * @returns {Promise<boolean>} True if credentials are valid
 */
async function verifyPerUserBasicAuth(username, password) {
    if (!username) {
        return false;
    }

    /** @type {import('../users.js').User | undefined} */
    const user = await storage.getItem(toKey(username));
    if (!user || !user.enabled || !user.password) {
        return false;
    }

    const cacheKey = getAuthCacheKey(username, password);
    const now = Date.now();
    const cached = perUserAuthCache.get(cacheKey);
    if (cached) {
        if (cached.expiresAt > now && cached.passwordHash === user.password && cached.salt === user.salt) {
            return true;
        }
        perUserAuthCache.delete(cacheKey);
    }

    const derivedHash = await getPasswordHashAsync(password, user.salt);
    if (!timingSafeStringEqual(user.password, derivedHash)) {
        return false;
    }

    if (perUserAuthCache.size >= AUTH_CACHE_MAX_ENTRIES) {
        for (const [key, entry] of perUserAuthCache) {
            if (entry.expiresAt <= now) {
                perUserAuthCache.delete(key);
            }
        }
        if (perUserAuthCache.size >= AUTH_CACHE_MAX_ENTRIES) {
            const oldestKey = perUserAuthCache.keys().next().value;
            if (oldestKey !== undefined) {
                perUserAuthCache.delete(oldestKey);
            }
        }
    }

    perUserAuthCache.set(cacheKey, {
        expiresAt: now + AUTH_CACHE_TTL_MS,
        passwordHash: user.password,
        salt: user.salt,
    });

    return true;
}

const unauthorizedResponse = (res) => {
    res.set('WWW-Authenticate', 'Basic realm="SillyTavern", charset="UTF-8"');
    return res.status(401).send(getUnauthorizedWebpage());
};

const basicAuthMiddleware = async function (request, response, callback) {
    try {
        const ip = getIpAddress(request, PREFER_REAL_IP_HEADER);
        const authHeader = request.headers.authorization;

        if (!authHeader) {
            return unauthorizedResponse(response);
        }

        const [scheme, credentials] = authHeader.split(' ');

        if (scheme !== 'Basic' || !credentials) {
            return unauthorizedResponse(response);
        }

        const rateLimit = await basicAuthLimiter.get(ip);

        if (rateLimit !== null && rateLimit.consumedPoints > basicAuthLimiter.points) {
            throw rateLimit;
        }

        const [username, ...passwordParts] = Buffer.from(credentials, 'base64')
            .toString('utf8')
            .split(':');
        const password = passwordParts.join(':');

        if (!USE_PER_USER_AUTH && username === BASIC_AUTH_USERNAME && password === BASIC_AUTH_PASSWORD) {
            if (rateLimit !== null) {
                await basicAuthLimiter.delete(ip);
            }
            return callback();
        } else if (USE_PER_USER_AUTH) {
            const isAuthorized = await verifyPerUserBasicAuth(username, password);
            if (isAuthorized) {
                if (rateLimit !== null) {
                    await basicAuthLimiter.delete(ip);
                }
                return callback();
            }
        }

        await basicAuthLimiter.consume(ip);
        return unauthorizedResponse(response);
    } catch (error) {
        if (error instanceof RateLimiterRes) {
            console.error('Basic auth failed: Rate limited from', getIpAddress(request, PREFER_REAL_IP_HEADER), request.method, request.originalUrl);
            return retryAfter(response, error).sendStatus(429);
        }
        console.error('Basic auth error:', error);
        return response.sendStatus(500);
    }
};

export default basicAuthMiddleware;
