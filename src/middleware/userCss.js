import path from 'node:path';

/**
 * Provides an Express middleware function that serves a user-defined CSS file from the data directory if it exists.
 * @type {import('express').Handler}
 */
export function userCssMiddleware(req, res, next) {
    if (req.method === 'GET' && req.path === '/css/user.css') {
        const userCssPath = path.resolve(path.join(globalThis.DATA_ROOT, '_css', 'user.css'));
        res.sendFile(userCssPath, {
            cacheControl: false,
            headers: {
                'Cache-Control': 'private, no-cache',
            },
        }, (err) => {
            if (!err) {
                return;
            }
            if (err.code === 'ENOENT' || err.status === 404) {
                return next();
            }
            if (!res.headersSent && err.code !== 'ECONNABORTED' && err.syscall !== 'write') {
                return next(err);
            }
        });
        return;
    }
    next();
}

export default userCssMiddleware;
