import https from 'node:https';
import http from 'node:http';
import fs from 'node:fs';
import { color, urlHostnameToIPv6, getHasIP } from './util.js';

// Core Express routers already imported during server initialization
import { router as userDataRouter } from './users.js';
import { router as secretsRouter } from './endpoints/secrets.js';
import { router as charactersRouter } from './endpoints/characters.js';
import { router as chatsRouter } from './endpoints/chats.js';
import { router as groupsRouter } from './endpoints/groups.js';
import { router as statsRouter } from './endpoints/stats.js';
import { router as contentManagerRouter } from './endpoints/content-manager.js';
import { router as settingsRouter } from './endpoints/settings.js';

/**
 * Mounts an Express router lazily so heavy endpoint dependency graphs (e.g. vectors, tokenizers,
 * translation, image processing, git clients) are only loaded on the first matching request.
 * Once resolved, subsequent requests dispatch directly to the cached router without Promise overhead.
 * @param {import('express').Express} app The Express app
 * @param {string} mountPath URL mount prefix
 * @param {() => Promise<{ router: import('express').Router }>} loader Dynamic module importer
 */
export function mountLazyRouter(app, mountPath, loader) {
    /** @type {import('express').Router | null} */
    let resolvedRouter = null;
    /** @type {Promise<import('express').Router> | null} */
    let loadingPromise = null;

    app.use(mountPath, (req, res, next) => {
        if (resolvedRouter) {
            return resolvedRouter(req, res, next);
        }

        if (!loadingPromise) {
            loadingPromise = loader()
                .then((mod) => {
                    resolvedRouter = mod.router;
                    return resolvedRouter;
                })
                .catch((error) => {
                    loadingPromise = null;
                    throw error;
                });
        }

        loadingPromise.then((router) => router(req, res, next), next);
    });
}

/**
 * @typedef {object} ServerStartupResult
 * @property {boolean} v6Failed If the server failed to start on IPv6
 * @property {boolean} v4Failed If the server failed to start on IPv4
 * @property {unknown} [v6Error] The IPv6 server startup error
 * @property {unknown} [v4Error] The IPv4 server startup error
 * @property {boolean} useIPv6 If use IPv6
 * @property {boolean} useIPv4 If use IPv4
 */

/**
 * Redirect deprecated API endpoints to their replacements.
 * @param {import('express').Express} app The Express app to use
 */
export function redirectDeprecatedEndpoints(app) {
    /**
     * Redirect a deprecated API endpoint URL to its replacement. Because fetch, form submissions, and $.ajax follow
     * redirects, this is transparent to client-side code.
     * @param {string} src The URL to redirect from.
     * @param {string} destination The URL to redirect to.
     */
    function redirect(src, destination) {
        app.use(src, (req, res) => {
            console.warn(`API endpoint ${src} is deprecated; use ${destination} instead`);
            // HTTP 301 causes the request to become a GET. 308 preserves the request method.
            res.redirect(308, destination);
        });
    }

    redirect('/createcharacter', '/api/characters/create');
    redirect('/renamecharacter', '/api/characters/rename');
    redirect('/editcharacter', '/api/characters/edit');
    redirect('/editcharacterattribute', '/api/characters/edit-attribute');
    redirect('/v2/editcharacterattribute', '/api/characters/merge-attributes');
    redirect('/deletecharacter', '/api/characters/delete');
    redirect('/getcharacters', '/api/characters/all');
    redirect('/getonecharacter', '/api/characters/get');
    redirect('/getallchatsofcharacter', '/api/characters/chats');
    redirect('/importcharacter', '/api/characters/import');
    redirect('/dupecharacter', '/api/characters/duplicate');
    redirect('/exportcharacter', '/api/characters/export');
    redirect('/savechat', '/api/chats/save');
    redirect('/getchat', '/api/chats/get');
    redirect('/renamechat', '/api/chats/rename');
    redirect('/delchat', '/api/chats/delete');
    redirect('/exportchat', '/api/chats/export');
    redirect('/importgroupchat', '/api/chats/group/import');
    redirect('/importchat', '/api/chats/import');
    redirect('/getgroupchat', '/api/chats/group/get');
    redirect('/deletegroupchat', '/api/chats/group/delete');
    redirect('/savegroupchat', '/api/chats/group/save');
    redirect('/getgroups', '/api/groups/all');
    redirect('/creategroup', '/api/groups/create');
    redirect('/editgroup', '/api/groups/edit');
    redirect('/deletegroup', '/api/groups/delete');
    redirect('/getworldinfo', '/api/worldinfo/get');
    redirect('/deleteworldinfo', '/api/worldinfo/delete');
    redirect('/importworldinfo', '/api/worldinfo/import');
    redirect('/editworldinfo', '/api/worldinfo/edit');
    redirect('/getstats', '/api/stats/get');
    redirect('/recreatestats', '/api/stats/recreate');
    redirect('/updatestats', '/api/stats/update');
    redirect('/getbackgrounds', '/api/backgrounds/all');
    redirect('/delbackground', '/api/backgrounds/delete');
    redirect('/renamebackground', '/api/backgrounds/rename');
    redirect('/downloadbackground', '/api/backgrounds/upload'); // yes, the downloadbackground endpoint actually uploads one
    redirect('/savetheme', '/api/themes/save');
    redirect('/getuseravatars', '/api/avatars/get');
    redirect('/deleteuseravatar', '/api/avatars/delete');
    redirect('/uploaduseravatar', '/api/avatars/upload');
    redirect('/deletequickreply', '/api/quick-replies/delete');
    redirect('/savequickreply', '/api/quick-replies/save');
    redirect('/uploadimage', '/api/images/upload');
    redirect('/listimgfiles/:folder', '/api/images/list/:folder');
    redirect('/api/content/import', '/api/content/importURL');
    redirect('/savemovingui', '/api/moving-ui/save');
    redirect('/api/serpapi/search', '/api/search/serpapi');
    redirect('/api/serpapi/visit', '/api/search/visit');
    redirect('/api/serpapi/transcript', '/api/search/transcript');
}

/**
 * Setup the routers for the endpoints.
 * @param {import('express').Express} app The Express app to use
 */
export function setupPrivateEndpoints(app) {
    app.use('/', userDataRouter);
    mountLazyRouter(app, '/api/users', () => import('./endpoints/users-private.js'));
    mountLazyRouter(app, '/api/users', () => import('./endpoints/users-admin.js'));
    mountLazyRouter(app, '/api/moving-ui', () => import('./endpoints/moving-ui.js'));
    mountLazyRouter(app, '/api/images', () => import('./endpoints/images.js'));
    mountLazyRouter(app, '/api/quick-replies', () => import('./endpoints/quick-replies.js'));
    mountLazyRouter(app, '/api/avatars', () => import('./endpoints/avatars.js'));
    mountLazyRouter(app, '/api/themes', () => import('./endpoints/themes.js'));
    mountLazyRouter(app, '/api/openai', () => import('./endpoints/openai.js'));
    mountLazyRouter(app, '/api/google', () => import('./endpoints/google.js'));
    mountLazyRouter(app, '/api/anthropic', () => import('./endpoints/anthropic.js'));
    mountLazyRouter(app, '/api/tokenizers', () => import('./endpoints/tokenizers.js'));
    mountLazyRouter(app, '/api/presets', () => import('./endpoints/presets.js'));
    app.use('/api/secrets', secretsRouter);
    mountLazyRouter(app, '/thumbnail', () => import('./endpoints/thumbnails.js'));
    mountLazyRouter(app, '/api/novelai', () => import('./endpoints/novelai.js'));
    mountLazyRouter(app, '/api/extensions', () => import('./endpoints/extensions.js'));
    mountLazyRouter(app, '/api/assets', () => import('./endpoints/assets.js'));
    mountLazyRouter(app, '/api/files', () => import('./endpoints/files.js'));
    app.use('/api/characters', charactersRouter);
    app.use('/api/chats', chatsRouter);
    app.use('/api/groups', groupsRouter);
    mountLazyRouter(app, '/api/worldinfo', () => import('./endpoints/worldinfo.js'));
    app.use('/api/stats', statsRouter);
    mountLazyRouter(app, '/api/backgrounds', () => import('./endpoints/backgrounds.js'));
    mountLazyRouter(app, '/api/sprites', () => import('./endpoints/sprites.js'));
    app.use('/api/content', contentManagerRouter);
    app.use('/api/settings', settingsRouter);
    mountLazyRouter(app, '/api/sd', () => import('./endpoints/stable-diffusion.js'));
    mountLazyRouter(app, '/api/horde', () => import('./endpoints/horde.js'));
    mountLazyRouter(app, '/api/vector', () => import('./endpoints/vectors.js'));
    mountLazyRouter(app, '/api/translate', () => import('./endpoints/translate.js'));
    mountLazyRouter(app, '/api/extra/classify', () => import('./endpoints/classify.js'));
    mountLazyRouter(app, '/api/extra/caption', () => import('./endpoints/caption.js'));
    mountLazyRouter(app, '/api/search', () => import('./endpoints/search.js'));
    mountLazyRouter(app, '/api/backends/text-completions', () => import('./endpoints/backends/text-completions.js'));
    mountLazyRouter(app, '/api/openrouter', () => import('./endpoints/openrouter.js'));
    mountLazyRouter(app, '/api/nanogpt', () => import('./endpoints/nanogpt.js'));
    mountLazyRouter(app, '/api/backends/kobold', () => import('./endpoints/backends/kobold.js'));
    mountLazyRouter(app, '/api/backends/chat-completions', () => import('./endpoints/backends/chat-completions.js'));
    mountLazyRouter(app, '/api/speech', () => import('./endpoints/speech.js'));
    mountLazyRouter(app, '/api/azure', () => import('./endpoints/azure.js'));
    mountLazyRouter(app, '/api/volcengine', () => import('./endpoints/volcengine.js'));
    mountLazyRouter(app, '/api/minimax', () => import('./endpoints/minimax.js'));
    mountLazyRouter(app, '/api/data-maid', () => import('./endpoints/data-maid.js'));
    mountLazyRouter(app, '/api/backups', () => import('./endpoints/backups.js'));
    mountLazyRouter(app, '/api/image-metadata', () => import('./endpoints/image-metadata.js'));
}

/**
 * Utilities for starting the express server.
 */
export class ServerStartup {
    /**
     * Creates a new ServerStartup instance.
     * @param {import('express').Express} app The Express app to use
     * @param {import('./command-line.js').CommandLineArguments} cliArgs The command-line arguments
     */
    constructor(app, cliArgs) {
        this.app = app;
        this.cliArgs = cliArgs;
    }

    /**
     * Prints a fatal error message and exits the process.
     * @param {string} message
     */
    #fatal(message) {
        console.error(color.red(message));
        process.exit(1);
    }

    /**
     * Checks if the error was caused by an occupied port.
     * @param {unknown} error
     * @returns {error is NodeJS.ErrnoException}
     */
    #isAddressInUseError(error) {
        return typeof error === 'object' && error !== null && 'code' in error && error.code === 'EADDRINUSE';
    }

    /**
     * Gets a readable listen address for an IP version.
     * @param {URL} url The URL to listen on
     * @param {number} ipVersion The IP version to use
     * @returns {string}
     */
    #getListenAddress(url, ipVersion) {
        const host = ipVersion === 6 ? urlHostnameToIPv6(url.hostname) : url.hostname;
        return `${host}:${Number(url.port || (this.cliArgs.ssl ? 443 : 80))}`;
    }

    /**
     * Builds a user-facing error for an occupied port.
     * @param {URL} url The URL that failed to bind
     * @param {number} ipVersion The IP version that failed
     * @returns {string}
     */
    #getAddressInUseMessage(url, ipVersion) {
        const listenAddress = this.#getListenAddress(url, ipVersion);
        return `Address ${listenAddress} is already in use. Another SillyTavern instance may already be running. Stop the other process or change "port" in config.yaml.`;
    }

    /**
     * Checks if SSL options are valid. If not, it will print an error message and exit the process.
     * @returns {void}
     */
    #verifySslOptions() {
        if (!this.cliArgs.ssl) return;

        if (!this.cliArgs.certPath) {
            this.#fatal('Error: SSL certificate path is required when using HTTPS. Check your config');
        }

        if (!this.cliArgs.keyPath) {
            this.#fatal('Error: SSL key path is required when using HTTPS. Check your config');
        }

        if (!fs.existsSync(this.cliArgs.certPath)) {
            this.#fatal('Error: SSL certificate path does not exist');
        }

        if (!fs.existsSync(this.cliArgs.keyPath)) {
            this.#fatal('Error: SSL key path does not exist');
        }
    }

    /**
     * Creates an HTTPS server.
     * @param {URL} url The URL to listen on
     * @param {number} ipVersion the ip version to use
     * @returns {Promise<void>} A promise that resolves when the server is listening
     */
    #createHttpsServer(url, ipVersion) {
        this.#verifySslOptions();
        return new Promise((resolve, reject) => {
            /** @type {import('https').ServerOptions} */
            const sslOptions = {
                cert: fs.readFileSync(this.cliArgs.certPath),
                key: fs.readFileSync(this.cliArgs.keyPath),
                passphrase: String(this.cliArgs.keyPassphrase ?? ''),
            };
            const server = https.createServer(sslOptions, this.app);
            server.on('error', reject);
            server.on('listening', resolve);

            let host = url.hostname;
            if (ipVersion === 6) host = urlHostnameToIPv6(url.hostname);
            server.listen({
                host: host,
                port: Number(url.port || 443),
                // see https://nodejs.org/api/net.html#serverlisten for why ipv6Only is used
                ipv6Only: true,
            });
        });
    }

    /**
     * Creates an HTTP server.
     * @param {URL} url The URL to listen on
     * @param {number} ipVersion the ip version to use
     * @returns {Promise<void>} A promise that resolves when the server is listening
     */
    #createHttpServer(url, ipVersion) {
        return new Promise((resolve, reject) => {
            const server = http.createServer(this.app);
            server.on('error', reject);
            server.on('listening', resolve);

            let host = url.hostname;
            if (ipVersion === 6) host = urlHostnameToIPv6(url.hostname);
            server.listen({
                host: host,
                port: Number(url.port || 80),
                // see https://nodejs.org/api/net.html#serverlisten for why ipv6Only is used
                ipv6Only: true,
            });
        });
    }

    /**
     * Starts the server using http or https depending on config
     * @param {boolean} useIPv6 If use IPv6
     * @param {boolean} useIPv4 If use IPv4
     * @returns {Promise<[boolean, boolean, unknown, unknown]>} A promise that resolves with an array of booleans indicating if the server failed to start on IPv6 and IPv4, respectively, and the corresponding errors
     */
    async #startHTTPorHTTPS(useIPv6, useIPv4) {
        let v6Failed = false;
        let v4Failed = false;
        let v6Error;
        let v4Error;

        const createFunc = this.cliArgs.ssl ? this.#createHttpsServer.bind(this) : this.#createHttpServer.bind(this);

        if (useIPv6) {
            try {
                await createFunc(this.cliArgs.getIPv6ListenUrl(), 6);
            } catch (error) {
                console.error('Warning: failed to start server on IPv6');
                if (this.#isAddressInUseError(error)) {
                    console.error(this.#getAddressInUseMessage(this.cliArgs.getIPv6ListenUrl(), 6));
                } else {
                    console.error(error);
                }

                v6Failed = true;
                v6Error = error;
            }
        }

        if (useIPv4) {
            try {
                await createFunc(this.cliArgs.getIPv4ListenUrl(), 4);
            } catch (error) {
                console.error('Warning: failed to start server on IPv4');
                if (this.#isAddressInUseError(error)) {
                    console.error(this.#getAddressInUseMessage(this.cliArgs.getIPv4ListenUrl(), 4));
                } else {
                    console.error(error);
                }

                v4Failed = true;
                v4Error = error;
            }
        }

        return [v6Failed, v4Failed, v6Error, v4Error];
    }

    /**
     * Handles the case where the server failed to start on one or both protocols.
     * @param {ServerStartupResult} result The results of the server startup
     * @returns {void}
     */
    #handleServerListenFail({ v6Failed, v4Failed, v6Error, v4Error, useIPv6, useIPv4 }) {
        if (v6Failed && !useIPv4) {
            if (this.#isAddressInUseError(v6Error)) {
                this.#fatal('Error: Startup aborted because IPv6 is the only enabled protocol and its listen port is already in use.');
            }
            this.#fatal('Error: Failed to start server on IPv6 and IPv4 disabled');
        }

        if (v4Failed && !useIPv6) {
            if (this.#isAddressInUseError(v4Error)) {
                this.#fatal('Error: Startup aborted because IPv4 is the only enabled protocol and its listen port is already in use.');
            }
            this.#fatal('Error: Failed to start server on IPv4 and IPv6 disabled');
        }

        if (v6Failed && v4Failed) {
            if (this.#isAddressInUseError(v6Error) && this.#isAddressInUseError(v4Error)) {
                this.#fatal('Error: Failed to start server because the configured IPv6 and IPv4 listen ports are already in use.');
            }
            this.#fatal('Error: Failed to start server on both IPv6 and IPv4');
        }
    }

    /**
     * Performs the server startup.
     * @returns {Promise<ServerStartupResult>} A promise that resolves with an object containing the results of the server startup
     */
    async start() {
        let useIPv6 = (this.cliArgs.enableIPv6 === true);
        let useIPv4 = (this.cliArgs.enableIPv4 === true);

        if (this.cliArgs.enableIPv6 === 'auto' || this.cliArgs.enableIPv4 === 'auto') {
            const ipQuery = await getHasIP();
            let hasIPv6 = false, hasIPv4 = false;

            hasIPv6 = this.cliArgs.listen ? ipQuery.hasIPv6Any : ipQuery.hasIPv6Local;
            if (this.cliArgs.enableIPv6 === 'auto') {
                useIPv6 = hasIPv6;
            }
            if (hasIPv6) {
                if (useIPv6) {
                    console.log(color.green('IPv6 support detected'));
                } else {
                    console.log('IPv6 support detected (but disabled)');
                }
            }

            hasIPv4 = this.cliArgs.listen ? ipQuery.hasIPv4Any : ipQuery.hasIPv4Local;
            if (this.cliArgs.enableIPv4 === 'auto') {
                useIPv4 = hasIPv4;
            }
            if (hasIPv4) {
                if (useIPv4) {
                    console.log(color.green('IPv4 support detected'));
                } else {
                    console.log('IPv4 support detected (but disabled)');
                }
            }

            if (this.cliArgs.enableIPv6 === 'auto' && this.cliArgs.enableIPv4 === 'auto') {
                if (!hasIPv6 && !hasIPv4) {
                    console.error('Both IPv6 and IPv4 are not detected');
                    process.exit(1);
                }
            }
        }

        if (!useIPv6 && !useIPv4) {
            console.error('Both IPv6 and IPv4 are disabled or not detected');
            process.exit(1);
        }

        const [v6Failed, v4Failed, v6Error, v4Error] = await this.#startHTTPorHTTPS(useIPv6, useIPv4);
        const result = { v6Failed, v4Failed, v6Error, v4Error, useIPv6, useIPv4 };
        this.#handleServerListenFail(result);
        return result;
    }
}
