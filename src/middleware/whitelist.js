import path from 'node:path';
import fs from 'node:fs';
import process from 'node:process';
import dns from 'node:dns';
import ipMatching from 'ip-matching';
import isDocker from 'is-docker';

import { filterValidIpPatterns, getIpFromRequest, getRealOrForwardedIp } from '../express-common.js';
import { color, getConfigValue, safeReadFileSync } from '../util.js';

const whitelistPath = path.join(process.cwd(), './whitelist.txt');
const enableForwardedWhitelist = !!getConfigValue('enableForwardedWhitelist', false, 'boolean');
const whitelistDockerHosts = !!getConfigValue('whitelistDockerHosts', true, 'boolean');
/** @type {string[]} */
let whitelist = getConfigValue('whitelist', []);

if (fs.existsSync(whitelistPath)) {
    console.warn(color.yellow('whitelist.txt is deprecated and will be removed in a future release.'));
    console.warn(color.yellow('Please migrate its contents to the whitelist field in config.yaml. See the documentation for more details.'));
    try {
        let whitelistTxt = fs.readFileSync(whitelistPath, 'utf-8');
        whitelist = whitelistTxt.split('\n').filter(ip => ip).map(ip => ip.trim());
    } catch (e) {
        // Ignore errors that may occur when reading the whitelist (e.g. permissions)
    }
}

whitelist = filterValidIpPatterns(whitelist, (entry, message) => `${color.red('Warning')}: Ignoring invalid whitelist entry ${color.yellow(entry)} - ${message}`);

/**
 * Resolves the IP addresses of Docker hostnames and adds them to the whitelist.
 * @returns {Promise<void>} Promise that resolves when the Docker hostnames are resolved
 */
async function addDockerHostsToWhitelist() {
    if (!whitelistDockerHosts || !isDocker()) {
        return;
    }

    const whitelistHosts = ['host.docker.internal', 'gateway.docker.internal'];

    for (const entry of whitelistHosts) {
        try {
            const result = await dns.promises.lookup(entry);
            console.info(`Resolved whitelist hostname ${color.green(entry)} to IPv${result.family} address ${color.green(result.address)}`);
            whitelist.push(result.address);
        } catch (e) {
            console.warn(`Failed to resolve whitelist hostname ${color.red(entry)}: ${e.message}`);
        }
    }
}

/**
 * Returns a middleware function that checks if the client IP is in the whitelist.
 * @returns {Promise<import('express').RequestHandler>} Promise that resolves to the middleware function
 */
export default async function getWhitelistMiddleware() {
    /** @type {((context: { ipDetails: string }) => string) | null} */
    let forbiddenWebpage = null;
    /** @type {Promise<(context: { ipDetails: string }) => string> | null} */
    let forbiddenWebpagePromise = null;

    /**
     * Lazily loads Handlebars and compiles the forbidden-by-whitelist template on first 403 rejection.
     * @returns {Promise<(context: { ipDetails: string }) => string>} Compiled template function
     */
    function getForbiddenWebpage() {
        if (!forbiddenWebpagePromise) {
            forbiddenWebpagePromise = import('handlebars')
                .then(({ default: Handlebars }) => {
                    const template = safeReadFileSync(path.join(globalThis.DATA_ROOT, '_errors', 'forbidden-by-whitelist.html')) ?? '';
                    forbiddenWebpage = Handlebars.compile(template);
                    return forbiddenWebpage;
                })
                .catch((error) => {
                    forbiddenWebpagePromise = null;
                    throw error;
                });
        }
        return forbiddenWebpagePromise;
    }

    const noLogPaths = new Set([
        '/favicon.ico',
    ]);

    await addDockerHostsToWhitelist();

    /** @type {import('ip-matching').IPMatch[]} */
    const compiledMatchers = [];
    /** @type {Set<string>} */
    const exactIps = new Set();

    for (const entry of whitelist) {
        const matcher = ipMatching.getMatch(entry);
        compiledMatchers.push(matcher);
        if ((matcher.type === 'IPv4' || matcher.type === 'IPv6') && matcher.getAmount() === 1) {
            exactIps.add(entry);
            exactIps.add(matcher.toString());
        }
    }

    /**
     * Checks if an IP address matches any entry in the whitelist.
     * @param {string} ip - The IP address to check
     * @returns {boolean} True if the IP matches any whitelist entry
     */
    function isIPInWhitelist(ip) {
        if (exactIps.has(ip)) {
            return true;
        }
        return compiledMatchers.some(matcher => matcher.matches(ip));
    }

    return function (req, res, next) {
        const clientIp = getIpFromRequest(req);
        const forwardedIp = enableForwardedWhitelist && getRealOrForwardedIp(req);

        //clientIp = req.connection.remoteAddress.split(':').pop();
        if (!isIPInWhitelist(clientIp)
            || (forwardedIp && !isIPInWhitelist(forwardedIp))
        ) {
            const userAgent = req.headers['user-agent'];
            // Log the connection attempt with real IP address
            const ipDetails = forwardedIp
                ? `${clientIp} (forwarded from ${forwardedIp})`
                : clientIp;

            if (!noLogPaths.has(req.path)) {
                console.warn(
                    color.red(
                        `Blocked connection from ${ipDetails}; User Agent: ${userAgent}\n\tTo allow this connection, add its IP address to the whitelist or disable whitelist mode by editing config.yaml in the root directory of your SillyTavern installation.\n`,
                    ),
                );
            }

            if (forbiddenWebpage) {
                return res.status(403).send(forbiddenWebpage({ ipDetails }));
            }

            getForbiddenWebpage()
                .then(template => res.status(403).send(template({ ipDetails })))
                .catch(next);
            return;
        }
        next();
    };
}
