import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { promisify } from 'node:util';
import writeFileAtomic from 'write-file-atomic';

const brotliCompressAsync = promisify(zlib.brotliCompress);
const gzipAsync = promisify(zlib.gzip);

export const BUNDLE_FORMAT_VERSION = '2';

const BROTLI_OPTIONS = {
    params: {
        [zlib.constants.BROTLI_PARAM_QUALITY]: 9,
        [zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_TEXT,
    },
};
const GZIP_OPTIONS = { level: 6 };

/**
 * Core CSS stylesheets from public/index.html in exact cascade order.
 * Deliberately excludes css/user.css so userCssMiddleware dynamic overrides remain live.
 */
export const CORE_CSS_FILES = [
    'webfonts/NotoSans/stylesheet.css',
    'webfonts/NotoSansMono/stylesheet.css',
    'css/fontawesome.min.css',
    'css/solid.min.css',
    'css/brands.min.css',
    'css/jquery-ui.min.css',
    'css/bright.min.css',
    'css/cropper.min.css',
    'css/toastr.min.css',
    'css/select2.min.css',
    'css/animations.css',
    'css/popup.css',
    'css/promptmanager.css',
    'css/loader.css',
    'css/character-group-overlay.css',
    'css/file-form.css',
    'css/logprobs.css',
    'css/accounts.css',
    'css/tags.css',
    'css/scrollable-button.css',
    'css/welcome.css',
    'css/data-maid.css',
    'css/secrets.css',
    'css/backgrounds.css',
    'css/chat-backups.css',
    'css/streaming-display.css',
    'style.css',
    'css/st-tailwind.css',
    'css/rm-groups.css',
    'css/group-avatars.css',
    'css/toggle-dependent.css',
    'css/world-info.css',
    'css/extensions-panel.css',
    'css/select2-overrides.css',
    'css/mobile-styles.css',
    'css/macros.css',
];

/**
 * Classic deferred vendor scripts from public/index.html in exact execution order.
 */
export const CLASSIC_VENDOR_JS_FILES = [
    'lib/polyfill.js',
    'lib/jquery-3.5.1.min.js',
    'lib/jquery-ui.min.js',
    'lib/jquery.transit.min.js',
    'lib/jquery-cookie-1.4.1.min.js',
    'lib/jquery.ui.touch-punch.min.js',
    'lib/cropper.min.js',
    'lib/jquery-cropper.min.js',
    'lib/toastr.min.js',
    'lib/select2.min.js',
    'lib/select2-search-placeholder.js',
    'lib/pagination.js',
    'lib/toolcool-color-picker.js',
    'lib/jquery.izoomify.js',
];

/**
 * Core ESM entry scripts from public/index.html in exact evaluation order.
 */
export const CORE_ESM_ENTRIES = [
    'lib/structured-clone/monkey-patch.js',
    'lib/swiped-events.js',
    'lib/eventemitter.js',
    'scripts/i18n.js',
    'script.js',
];

/**
 * Normalizes a filesystem path inside publicDir to a leading-slash POSIX web path.
 * @param {string} publicDir Absolute path to public/
 * @param {string} absPath Absolute path to file inside public/
 * @returns {string} Web path like "/scripts/power-user.js"
 */
export function toWebPath(publicDir, absPath) {
    const rel = path.relative(publicDir, absPath).split(path.sep).join('/');
    return '/' + rel.replace(/^\/+/, '');
}

/**
 * Resolves a module specifier relative to a file inside publicDir.
 * Returns null if the specifier is external (/lib.js, non-existent, or outside publicDir).
 * @param {string} publicDir Absolute path to public/
 * @param {string} fromAbsPath Importer absolute path
 * @param {string} specifier Raw import specifier
 * @returns {string | null} Resolved absolute path inside publicDir, or null if external
 */
export function resolvePublicImport(publicDir, fromAbsPath, specifier) {
    if (!specifier || typeof specifier !== 'string') {
        return null;
    }
    if (specifier === '/lib.js' || /(?:^|\/)lib\.js$/.test(specifier)) {
        return null;
    }
    if (/^(?:https?:|data:|blob:|node:)/i.test(specifier)) {
        return null;
    }

    let candidate;
    if (specifier.startsWith('/')) {
        candidate = path.resolve(publicDir, specifier.slice(1));
    } else if (specifier.startsWith('./') || specifier.startsWith('../')) {
        candidate = path.resolve(path.dirname(fromAbsPath), specifier);
    } else {
        return null;
    }

    const rel = path.relative(publicDir, candidate);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
        return null;
    }
    // Never bundle third-party extensions into the core or built-in bundles
    if (rel.split(path.sep).join('/').startsWith('scripts/extensions/third-party/')) {
        return null;
    }
    if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) {
        return null;
    }
    return candidate;
}

/**
 * Rewrites relative url(...) references in CSS text to root-absolute paths based on cssWebPath.
 * @param {string} css Raw CSS text
 * @param {string} cssWebPath Leading-slash POSIX web path of the CSS file
 * @returns {string} CSS with rebased url(...) values
 */
export function rebaseCssUrls(css, cssWebPath) {
    const baseDir = path.posix.dirname(cssWebPath);
    return css.replace(/url\(\s*(['"]?)([^)'"\r\n]+)\1\s*\)/gi, (match, quote, rawUrl) => {
        const trimmed = rawUrl.trim();
        if (
            !trimmed
            || trimmed.startsWith('/')
            || trimmed.startsWith('#')
            || /^(?:data:|https?:|blob:|about:|chrome-extension:)/i.test(trimmed)
        ) {
            return match;
        }
        // Split off query/hash fragments before normalizing path
        const fragIdx = trimmed.search(/[?#]/);
        const pathPart = fragIdx === -1 ? trimmed : trimmed.slice(0, fragIdx);
        const suffix = fragIdx === -1 ? '' : trimmed.slice(fragIdx);
        const resolved = path.posix.normalize(path.posix.join(baseDir, pathPart));
        const normalized = resolved.startsWith('/') ? resolved : '/' + resolved;
        return `url(${quote}${normalized}${suffix}${quote})`;
    });
}

/**
 * Recursively reads and inlines local @import rules for a CSS file inside publicDir,
 * rebasing all relative url(...) references to root-absolute web paths.
 * @param {string} publicDir Absolute path to public/
 * @param {string} cssRelPath Relative POSIX path under public/
 * @param {Set<string>} visited Active recursion guard
 * @param {Set<string>} trackedInputs Collects every touched file relative to publicDir
 * @returns {string} Combined, URL-rebased CSS
 */
export function inlineCssFile(publicDir, cssRelPath, visited = new Set(), trackedInputs = new Set()) {
    const normalizedRel = cssRelPath.replace(/^\/+/, '');
    const absPath = path.resolve(publicDir, normalizedRel);
    const relFromPublic = path.relative(publicDir, absPath).split(path.sep).join('/');
    if (relFromPublic.startsWith('..') || visited.has(relFromPublic) || !fs.existsSync(absPath)) {
        return '';
    }
    visited.add(relFromPublic);
    trackedInputs.add(relFromPublic);

    const webPath = '/' + relFromPublic;
    const baseDir = path.posix.dirname(webPath);
    let content = fs.readFileSync(absPath, 'utf8');
    // Strip @charset and sourceMappingURL directives
    content = content.replace(/^\uFEFF/, '');
    content = content.replace(/@charset\s+["'][^"']+["']\s*;/gi, '');
    content = content.replace(/\/\*#\s*sourceMappingURL=[^*]*\*\//g, '');

    // Recursively inline local @import statements (preserves @import with media queries untouched if any)
    content = content.replace(
        /@import\s+(?:url\(\s*(['"]?)([^)'"]+)\1\s*\)|(['"])([^'"]+)\3)\s*([^;]*);/gi,
        (fullMatch, _q1, urlTarget, _q2, strTarget, mediaRest) => {
            const target = (urlTarget || strTarget || '').trim();
            if (!target || /^(?:https?:|\/\/)/i.test(target)) {
                return fullMatch;
            }
            const resolvedWeb = target.startsWith('/')
                ? path.posix.normalize(target)
                : path.posix.normalize(path.posix.join(baseDir, target));
            const childRel = resolvedWeb.replace(/^\/+/, '');
            const inlined = inlineCssFile(publicDir, childRel, visited, trackedInputs);
            const media = (mediaRest || '').trim();
            if (media) {
                return `@media ${media} {\n${inlined}\n}`;
            }
            return inlined;
        },
    );

    return rebaseCssUrls(content, webPath);
}

/**
 * Extracts static imports and direct/re-exported ESM export names from a JS source file via acorn.
 * @param {typeof import('acorn')} acorn Acorn parser module
 * @param {string} source JS source text
 * @returns {{ staticImports: string[], directExports: Set<string>, exportAllSources: string[] }}
 */
export function parseModuleBindings(acorn, source) {
    const ast = acorn.parse(source, {
        ecmaVersion: 'latest',
        sourceType: 'module',
        allowHashBang: true,
    });

    /** @type {string[]} */
    const staticImports = [];
    /** @type {Set<string>} */
    const directExports = new Set();
    /** @type {string[]} */
    const exportAllSources = [];

    /**
     * Extracts bound identifier names from destructuring patterns in export declarations.
     * @param {any} pattern ESTree pattern node
     */
    function collectPatternNames(pattern) {
        if (!pattern) return;
        switch (pattern.type) {
            case 'Identifier':
                directExports.add(pattern.name);
                break;
            case 'ObjectPattern':
                for (const prop of pattern.properties) {
                    if (prop.type === 'RestElement') collectPatternNames(prop.argument);
                    else collectPatternNames(prop.value);
                }
                break;
            case 'ArrayPattern':
                for (const elem of pattern.elements) {
                    if (elem) collectPatternNames(elem);
                }
                break;
            case 'AssignmentPattern':
                collectPatternNames(pattern.left);
                break;
            case 'RestElement':
                collectPatternNames(pattern.argument);
                break;
            default:
                break;
        }
    }

    for (const node of ast.body) {
        if (node.type === 'ImportDeclaration') {
            if (typeof node.source?.value === 'string') {
                staticImports.push(node.source.value);
            }
        } else if (node.type === 'ExportNamedDeclaration') {
            if (typeof node.source?.value === 'string') {
                staticImports.push(node.source.value);
            }
            if (node.declaration) {
                if (node.declaration.type === 'VariableDeclaration') {
                    for (const decl of node.declaration.declarations) {
                        collectPatternNames(decl.id);
                    }
                } else if (node.declaration.id?.name) {
                    directExports.add(node.declaration.id.name);
                }
            }
            if (Array.isArray(node.specifiers)) {
                for (const spec of node.specifiers) {
                    const exportedName = spec.exported?.name ?? spec.exported?.value;
                    if (typeof exportedName === 'string') {
                        directExports.add(exportedName);
                    }
                }
            }
        } else if (node.type === 'ExportDefaultDeclaration') {
            directExports.add('default');
        } else if (node.type === 'ExportAllDeclaration') {
            if (typeof node.source?.value === 'string') {
                staticImports.push(node.source.value);
                if (node.exported) {
                    const exportedName = node.exported.name ?? node.exported.value;
                    if (typeof exportedName === 'string') {
                        directExports.add(exportedName);
                    }
                } else {
                    exportAllSources.push(node.source.value);
                }
            }
        }
    }

    return { staticImports, directExports, exportAllSources };
}

/**
 * Walks the static ESM dependency graph starting from entryAbsPaths, stopping at stopSet modules.
 * Returns ordered module list and resolved full export sets (including recursive `export * from`).
 * @param {typeof import('acorn')} acorn Acorn parser module
 * @param {string} publicDir Absolute path to public/
 * @param {string[]} entryAbsPaths Absolute paths of entry modules
 * @param {Set<string>} [stopAbsPaths] Optional set of already-bundled modules not to recurse into
 * @returns {{ orderedModules: string[], exportsByModule: Map<string, string[]> }}
 */
export function walkEsmGraph(acorn, publicDir, entryAbsPaths, stopAbsPaths = new Set()) {
    /** @type {Map<string, { directExports: Set<string>, exportAllResolved: string[] }>} */
    const parsedMap = new Map();
    /** @type {string[]} */
    const orderedModules = [];
    /** @type {Set<string>} */
    const visited = new Set();

    function visit(absPath) {
        if (visited.has(absPath) || stopAbsPaths.has(absPath)) {
            return;
        }
        visited.add(absPath);

        const source = fs.readFileSync(absPath, 'utf8');
        const { staticImports, directExports, exportAllSources } = parseModuleBindings(acorn, source);

        /** @type {string[]} */
        const exportAllResolved = [];
        for (const spec of staticImports) {
            const resolved = resolvePublicImport(publicDir, absPath, spec);
            if (resolved) {
                visit(resolved);
            }
        }
        for (const spec of exportAllSources) {
            const resolved = resolvePublicImport(publicDir, absPath, spec);
            if (resolved) {
                exportAllResolved.push(resolved);
            }
        }

        parsedMap.set(absPath, { directExports, exportAllResolved });
        orderedModules.push(absPath);
    }

    for (const entry of entryAbsPaths) {
        if (fs.existsSync(entry)) {
            visit(entry);
        }
    }

    /** @type {Map<string, Set<string>>} */
    const resolvedCache = new Map();
    function resolveAllExports(absPath, stack = new Set()) {
        if (resolvedCache.has(absPath)) {
            return resolvedCache.get(absPath);
        }
        if (stack.has(absPath)) {
            return new Set();
        }
        stack.add(absPath);

        let info = parsedMap.get(absPath);
        if (!info && fs.existsSync(absPath)) {
            // Re-exporting from a module in stopAbsPaths
            const src = fs.readFileSync(absPath, 'utf8');
            const parsed = parseModuleBindings(acorn, src);
            info = {
                directExports: parsed.directExports,
                exportAllResolved: parsed.exportAllSources
                    .map(s => resolvePublicImport(publicDir, absPath, s))
                    .filter(Boolean),
            };
        }

        const out = new Set(info?.directExports ?? []);
        for (const dep of info?.exportAllResolved ?? []) {
            for (const name of resolveAllExports(dep, stack)) {
                if (name !== 'default') {
                    out.add(name);
                }
            }
        }
        stack.delete(absPath);
        resolvedCache.set(absPath, out);
        return out;
    }

    /** @type {Map<string, string[]>} */
    const exportsByModule = new Map();
    for (const absPath of orderedModules) {
        exportsByModule.set(absPath, Array.from(resolveAllExports(absPath)).sort());
    }

    return { orderedModules, exportsByModule };
}

/**
 * Formats a JS export specifier name safely (quoting non-identifier strings if ever present).
 * @param {string} name Export name
 * @returns {string} Valid ESM export identifier or string literal
 */
function formatExportName(name) {
    return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name) ? name : JSON.stringify(name);
}

/**
 * Builds deterministic virtual entry code and per-module live re-export shims for a bundle.
 * @param {object} params
 * @param {string} params.publicDir Absolute path to public/
 * @param {string[]} params.orderedEntryImports Absolute paths to evaluate in order
 * @param {string[]} params.allModules All modules included in this bundle
 * @param {Map<string, string[]>} params.exportsByModule Exported names per absolute module path
 * @param {string} params.bundleWebUrl Canonical web URL of the compiled bundle (e.g. "/dist/app.<hash>.js")
 * @param {string} [params.preambleCode=''] Optional JS preamble executed before entry imports
 * @param {boolean} [params.emitEntryDirectExports=false] If true, also directly re-export entry module bindings under their real names
 * @returns {{ entryCode: string, shimsByWebPath: Map<string, string>, aliasTableByAbsPath: Map<string, Map<string, string>> }}
 */
function buildVirtualEntryAndShims({
    publicDir,
    orderedEntryImports,
    allModules,
    exportsByModule,
    bundleWebUrl,
    preambleCode = '',
    emitEntryDirectExports = false,
}) {
    /** @type {string[]} */
    const lines = [];
    if (preambleCode) {
        lines.push(preambleCode);
    }

    for (const entryAbs of orderedEntryImports) {
        lines.push(`import ${JSON.stringify(entryAbs)};`);
    }

    /** @type {Map<string, string>} */
    const shimsByWebPath = new Map();
    /** @type {Map<string, Map<string, string>>} */
    const aliasTableByAbsPath = new Map();

    const primaryEntryAbs = emitEntryDirectExports ? orderedEntryImports[0] : null;
    const primaryDirectExports = primaryEntryAbs ? (exportsByModule.get(primaryEntryAbs) ?? []) : [];
    if (primaryEntryAbs && primaryDirectExports.length > 0) {
        const specs = primaryDirectExports.map((name) => {
            const fmt = formatExportName(name);
            return fmt === 'default' ? 'default' : fmt;
        });
        lines.push(`export { ${specs.join(', ')} } from ${JSON.stringify(primaryEntryAbs)};`);
    }

    let modIndex = 0;
    for (const absPath of allModules) {
        const webPath = toWebPath(publicDir, absPath);
        const exportNames = exportsByModule.get(absPath) ?? [];

        // For single-extension entry bundles, the entry URL IS bundleWebUrl itself (no separate shim needed)
        if (emitEntryDirectExports && absPath === primaryEntryAbs) {
            continue;
        }

        const aliasMap = new Map();
        if (exportNames.length === 0) {
            shimsByWebPath.set(webPath, `import ${JSON.stringify(bundleWebUrl)};\n`);
            aliasTableByAbsPath.set(absPath, aliasMap);
            continue;
        }

        const entrySpecs = [];
        const shimSpecs = [];
        let symIdx = 0;
        for (const name of exportNames) {
            const safeSuffix = name.replace(/[^A-Za-z0-9_$]/g, '_');
            const alias = `__m${modIndex}_${symIdx++}_${safeSuffix}`;
            aliasMap.set(name, alias);
            const fmt = formatExportName(name);
            entrySpecs.push(`${fmt} as ${alias}`);
            shimSpecs.push(`${alias} as ${fmt}`);
        }

        lines.push(`export { ${entrySpecs.join(', ')} } from ${JSON.stringify(absPath)};`);
        shimsByWebPath.set(webPath, `export { ${shimSpecs.join(', ')} } from ${JSON.stringify(bundleWebUrl)};\n`);
        aliasTableByAbsPath.set(absPath, aliasMap);
        modIndex++;
    }

    return {
        entryCode: lines.join('\n') + '\n',
        shimsByWebPath,
        aliasTableByAbsPath,
    };
}

/**
 * Recursively collects all .html template files under a root directory.
 * @param {string} publicDir Absolute path to public/
 * @param {string} dirAbs Absolute directory to scan
 * @param {Map<string, string>} outMap Map of leading-slash webPath -> HTML string
 * @param {Set<string>} trackedInputs Collects relative file paths
 * @param {Map<string, string[]>} trackedDirs Collects scanned directory entry lists
 */
function collectHtmlTemplatesRecursive(publicDir, dirAbs, outMap, trackedInputs, trackedDirs) {
    if (!fs.existsSync(dirAbs)) {
        return;
    }
    const dirRel = path.relative(publicDir, dirAbs).split(path.sep).join('/');
    const entries = fs.readdirSync(dirAbs, { withFileTypes: true })
        .filter(e => !(dirRel === 'scripts/extensions' && e.name === 'third-party'))
        .sort((a, b) => a.name.localeCompare(b.name));
    trackedDirs.set(dirRel, entries.map(e => `${e.isDirectory() ? 'd' : 'f'}:${e.name}`));

    for (const entry of entries) {
        if (entry.name === 'third-party' && dirRel === 'scripts/extensions') {
            continue;
        }
        const fullPath = path.join(dirAbs, entry.name);
        if (entry.isDirectory()) {
            collectHtmlTemplatesRecursive(publicDir, fullPath, outMap, trackedInputs, trackedDirs);
        } else if (entry.isFile() && entry.name.endsWith('.html')) {
            const rel = path.relative(publicDir, fullPath).split(path.sep).join('/');
            trackedInputs.add(rel);
            outMap.set('/' + rel, fs.readFileSync(fullPath, 'utf8'));
        }
    }
}

/**
 * Discovers built-in extensions under public/scripts/extensions (excluding third-party/).
 * @param {string} publicDir Absolute path to public/
 * @param {Set<string>} trackedInputs Collects manifest paths
 * @param {Map<string, string[]>} trackedDirs Collects directory listing
 * @returns {{ name: string, jsRel: string | null, cssRel: string | null }[]}
 */
function discoverBuiltinExtensions(publicDir, trackedInputs, trackedDirs) {
    const extRoot = path.join(publicDir, 'scripts', 'extensions');
    if (!fs.existsSync(extRoot)) {
        return [];
    }
    const entries = fs.readdirSync(extRoot, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    trackedDirs.set('scripts/extensions', entries.filter(e => e.name !== 'third-party').map(e => `${e.isDirectory() ? 'd' : 'f'}:${e.name}`));

    /** @type {{ name: string, jsRel: string | null, cssRel: string | null }[]} */
    const result = [];
    for (const entry of entries) {
        if (!entry.isDirectory() || entry.name === 'third-party') {
            continue;
        }
        const manifestRel = `scripts/extensions/${entry.name}/manifest.json`;
        const manifestAbs = path.join(publicDir, manifestRel);
        if (!fs.existsSync(manifestAbs)) {
            continue;
        }
        trackedInputs.add(manifestRel);
        try {
            const manifest = JSON.parse(fs.readFileSync(manifestAbs, 'utf8'));
            const jsRel = typeof manifest.js === 'string' && manifest.js.trim()
                ? `scripts/extensions/${entry.name}/${manifest.js.replace(/^\/+/, '')}`
                : null;
            const cssRel = typeof manifest.css === 'string' && manifest.css.trim()
                ? `scripts/extensions/${entry.name}/${manifest.css.replace(/^\/+/, '')}`
                : null;
            result.push({
                name: entry.name,
                jsRel: jsRel && fs.existsSync(path.join(publicDir, jsRel)) ? jsRel : null,
                cssRel: cssRel && fs.existsSync(path.join(publicDir, cssRel)) ? cssRel : null,
            });
        } catch {
            // Skip malformed manifest
        }
    }
    return result;
}

/**
 * Rewrites public/index.html in memory to reference the versioned bundled CSS, vendor JS, and core ESM bundle,
 * while preserving css/user.css and every DOM element, ID, and inline script untouched.
 * @param {string} rawHtml Raw public/index.html text
 * @param {string} cacheVersion Content-addressed cache version hash
 * @returns {string} Transformed HTML
 */
export function transformIndexHtml(rawHtml, cacheVersion) {
    const appCssHref = `dist/app.${cacheVersion}.css`;
    const vendorJsSrc = `dist/vendor.${cacheVersion}.js`;
    const appJsSrc = `dist/app.${cacheVersion}.js`;

    let html = rawHtml;

    // 1. Replace <link rel="preload" as="style" href="style.css"> with full bundle preloads at top of <head>
    html = html.replace(
        /<link\s+rel="preload"\s+as="style"\s+href="style\.css"\s*\/?>/i,
        `<link rel="preload" as="style" href="${appCssHref}">\n    <link rel="preload" as="script" href="${vendorJsSrc}">\n    <link rel="modulepreload" href="${appJsSrc}">\n    <link rel="modulepreload" href="lib.js">`,
    );

    // 2. Remove <noscript> fallback block for bright.min.css / cropper.min.css (now inside app.css)
    html = html.replace(
        /\s*<noscript>\s*<link\s+href="css\/bright\.min\.css"[^>]*>\s*<link\s+href="css\/cropper\.min\.css"[^>]*>\s*<\/noscript>/i,
        '',
    );

    // 3. Remove all 36 bundled core CSS <link> tags and insert the single bundled stylesheet right before css/user.css
    const cssSet = new Set(CORE_CSS_FILES);
    html = html.replace(/^[ \t]*<link\b[^>]*href="([^"]+)"[^>]*>\r?\n?/gim, (line, href) => {
        if (cssSet.has(href)) {
            return '';
        }
        return line;
    });

    html = html.replace(
        /([ \t]*)(<link\b[^>]*href="css\/user\.css"[^>]*>)/i,
        `$1<link rel="stylesheet" type="text/css" href="${appCssHref}">\n$1$2`,
    );

    // 4. Replace the 14 classic vendor scripts + 5 core ESM scripts with vendor.js + app.js
    const bundledScriptsSet = new Set([...CLASSIC_VENDOR_JS_FILES, ...CORE_ESM_ENTRIES]);
    let insertedBundles = false;
    html = html.replace(/^[ \t]*<script\b[^>]*src="([^"]+)"[^>]*><\/script>\r?\n?/gim, (line, src) => {
        if (!bundledScriptsSet.has(src)) {
            return line;
        }
        if (!insertedBundles) {
            insertedBundles = true;
            const indent = line.match(/^[ \t]*/)?.[0] ?? '    ';
            return `${indent}<script defer src="${vendorJsSrc}"></script>\n${indent}<script type="module" src="${appJsSrc}"></script>\n`;
        }
        return '';
    });

    return html;
}

/**
 * Compresses a raw buffer into Brotli Q11 and Gzip L9 in parallel.
 * @param {Buffer} raw Raw asset buffer
 * @returns {Promise<{ raw: Buffer, br: Buffer, gz: Buffer }>}
 */
async function precompressAsset(raw) {
    const [br, gz] = await Promise.all([
        brotliCompressAsync(raw, BROTLI_OPTIONS),
        gzipAsync(raw, GZIP_OPTIONS),
    ]);
    return { raw, br, gz };
}

/**
 * Computes the fast-stat validation signature check against latest.json.
 * @param {string} publicDir Absolute path to public/
 * @param {string} cacheRoot Absolute path to DATA_ROOT/_frontend-bundle
 * @returns {{ cacheVersion: string, bundleDir: string } | null} Valid cache pointer or null if stale
 */
function checkFastStatCache(publicDir, cacheRoot) {
    const latestPath = path.join(cacheRoot, 'latest.json');
    if (!fs.existsSync(latestPath)) {
        return null;
    }

    try {
        const latest = JSON.parse(fs.readFileSync(latestPath, 'utf8'));
        if (
            !latest?.cacheVersion
            || latest.formatVersion !== BUNDLE_FORMAT_VERSION
            || !Array.isArray(latest.files)
            || !Array.isArray(latest.dirs)
        ) {
            return null;
        }

        // Verify directory listings first (detects added/removed templates or built-in extensions)
        for (const dirEntry of latest.dirs) {
            const absDir = path.join(publicDir, dirEntry.relPath);
            if (!fs.existsSync(absDir)) {
                return null;
            }
            const current = fs.readdirSync(absDir, { withFileTypes: true })
                .filter(e => !(dirEntry.relPath === 'scripts/extensions' && e.name === 'third-party'))
                .sort((a, b) => a.name.localeCompare(b.name))
                .map(e => `${e.isDirectory() ? 'd' : 'f'}:${e.name}`);
            if (current.length !== dirEntry.entries.length) {
                return null;
            }
            for (let i = 0; i < current.length; i++) {
                if (current[i] !== dirEntry.entries[i]) {
                    return null;
                }
            }
        }

        // Verify exact mtimeMs and size of every tracked source file
        for (const fileEntry of latest.files) {
            const absFile = path.join(publicDir, fileEntry.relPath);
            const stat = fs.statSync(absFile);
            if (!stat.isFile() || stat.mtimeMs !== fileEntry.mtimeMs || stat.size !== fileEntry.size) {
                return null;
            }
        }

        const bundleDir = path.join(cacheRoot, `frontend-${latest.cacheVersion}`);
        const manifestPath = path.join(bundleDir, 'manifest.json');
        if (!fs.existsSync(manifestPath)) {
            return null;
        }

        return { cacheVersion: latest.cacheVersion, bundleDir };
    } catch {
        return null;
    }
}

/**
 * Loads a verified pre-compressed bundle set from single packed bundle.bin into RAM (1 readFile syscall).
 * @param {string} bundleDir Absolute path to frontend-<hash>/
 * @returns {Promise<{
 *   cacheVersion: string,
 *   assets: Map<string, { contentType: string, cacheControl: string, etagBase: string, raw: Buffer, br: Buffer | null, gz: Buffer | null }>,
 *   indexHtml: { etagBase: string, raw: Buffer, br: Buffer | null, gz: Buffer | null }
 * } | null>}
 */
async function loadBundleFromDisk(bundleDir) {
    try {
        const [manifestRaw, packBuf] = await Promise.all([
            fs.promises.readFile(path.join(bundleDir, 'manifest.json'), 'utf8'),
            fs.promises.readFile(path.join(bundleDir, 'bundle.bin')),
        ]);
        const manifest = JSON.parse(manifestRaw);
        if (
            !manifest?.cacheVersion
            || manifest.formatVersion !== BUNDLE_FORMAT_VERSION
            || !Array.isArray(manifest.assets)
            || !manifest.indexHtml
            || packBuf.length !== manifest.packSize
        ) {
            return null;
        }

        const sliceRange = (range) => {
            if (!range || range.len <= 0) return null;
            return packBuf.subarray(range.off, range.off + range.len);
        };

        const assets = new Map();
        for (const item of manifest.assets) {
            const raw = sliceRange(item.raw);
            if (!raw) throw new Error(`Missing raw slice for ${item.webPath}`);
            assets.set(item.webPath, {
                contentType: item.contentType,
                cacheControl: item.cacheControl,
                etagBase: item.etagBase,
                raw,
                br: sliceRange(item.br),
                gz: sliceRange(item.gz),
            });
        }

        // Load shims (tiny uncompressed JS strings stored directly in manifest)
        if (manifest.shims && typeof manifest.shims === 'object') {
            for (const [webPath, code] of Object.entries(manifest.shims)) {
                assets.set(webPath, {
                    contentType: 'application/javascript; charset=utf-8',
                    cacheControl: 'public, no-cache',
                    etagBase: manifest.cacheVersion,
                    raw: Buffer.from(code, 'utf8'),
                    br: null,
                    gz: null,
                });
            }
        }

        const indexRaw = sliceRange(manifest.indexHtml.raw);
        const indexBr = sliceRange(manifest.indexHtml.br);
        const indexGz = sliceRange(manifest.indexHtml.gz);
        if (!indexRaw || !indexBr || !indexGz) {
            throw new Error('Missing indexHtml slices in bundle.bin');
        }

        return {
            cacheVersion: manifest.cacheVersion,
            assets,
            indexHtml: {
                etagBase: manifest.cacheVersion,
                raw: indexRaw,
                br: indexBr,
                gz: indexGz,
            },
        };
    } catch {
        return null;
    }
}

/**
 * Removes outdated frontend-<hash> cache directories under cacheRoot.
 * @param {string} cacheRoot Absolute path to DATA_ROOT/_frontend-bundle
 * @param {string} activeDirName Active directory name to keep
 */
function pruneOldFrontendCaches(cacheRoot, activeDirName) {
    try {
        if (!fs.existsSync(cacheRoot)) {
            return;
        }
        for (const entry of fs.readdirSync(cacheRoot, { withFileTypes: true })) {
            if (entry.isDirectory() && entry.name.startsWith('frontend-') && entry.name !== activeDirName) {
                fs.rmSync(path.join(cacheRoot, entry.name), { recursive: true, force: true });
            }
        }
    } catch {
        // Non-fatal cleanup error
    }
}

/**
 * Creates the esbuild resolve plugin that handles SillyTavern public/ root imports,
 * keeps /lib.js external, normalizes dynamic import() targets to root-absolute web paths,
 * and optionally rewrites imports to core-bundled modules directly into live re-exports from appWebUrl.
 * @param {object} params
 * @param {string} params.publicDir Absolute path to public/
 * @param {string} [params.coreAppWebUrl] If set, imports hitting coreAliasTable resolve via virtual live shims
 * @param {Map<string, Map<string, string>>} [params.coreAliasTable] Map of absPath -> Map<exportName, aliasName>
 * @returns {import('esbuild').Plugin}
 */
function createStEsbuildPlugin({ publicDir, coreAppWebUrl = '', coreAliasTable = null }) {
    return {
        name: 'st-frontend-resolve',
        setup(build) {
            build.onResolve({ filter: /(?:^|\/)lib\.js$/ }, () => ({
                path: '/lib.js',
                external: true,
            }));

            build.onResolve({ filter: /.*/ }, (args) => {
                if (args.kind === 'entry-point' || args.namespace === 'st-core-shim') {
                    return null;
                }

                // Preserve dynamic import() laziness and normalize relative specifiers to root-absolute web paths
                if (args.kind === 'dynamic-import') {
                    if (/^(?:https?:|data:|blob:)/i.test(args.path)) {
                        return { path: args.path, external: true };
                    }
                    const fromDir = args.resolveDir
                        ? '/' + path.relative(publicDir, args.resolveDir).split(path.sep).join('/')
                        : '/';
                    const normalized = args.path.startsWith('/')
                        ? path.posix.normalize(args.path)
                        : path.posix.normalize(path.posix.join(fromDir, args.path));
                    return { path: normalized.startsWith('/') ? normalized : '/' + normalized, external: true };
                }

                // Resolve static imports inside public/
                let candidate = null;
                if (args.path.startsWith('/')) {
                    if (args.path.startsWith(publicDir)) {
                        candidate = args.path;
                    } else {
                        const mapped = path.resolve(publicDir, args.path.slice(1));
                        if (fs.existsSync(mapped) && fs.statSync(mapped).isFile()) {
                            candidate = mapped;
                        } else {
                            return { path: args.path, external: true };
                        }
                    }
                } else if (args.path.startsWith('./') || args.path.startsWith('../')) {
                    if (args.resolveDir) {
                        const mapped = path.resolve(args.resolveDir, args.path);
                        if (fs.existsSync(mapped) && fs.statSync(mapped).isFile()) {
                            candidate = mapped;
                        }
                    }
                }

                if (candidate && coreAliasTable && coreAliasTable.has(candidate)) {
                    return { path: candidate, namespace: 'st-core-shim' };
                }

                if (candidate) {
                    return { path: candidate };
                }
                return null;
            });

            if (coreAliasTable && coreAppWebUrl) {
                build.onLoad({ filter: /.*/, namespace: 'st-core-shim' }, (args) => {
                    const aliasMap = coreAliasTable.get(args.path);
                    if (!aliasMap || aliasMap.size === 0) {
                        return { contents: `import ${JSON.stringify(coreAppWebUrl)};\n`, loader: 'js' };
                    }
                    const specs = [];
                    for (const [exportName, alias] of aliasMap.entries()) {
                        specs.push(`${alias} as ${formatExportName(exportName)}`);
                    }
                    return {
                        contents: `export { ${specs.join(', ')} } from ${JSON.stringify(coreAppWebUrl)};\n`,
                        loader: 'js',
                    };
                });

                build.onResolve({ filter: /.*/, namespace: 'st-core-shim' }, (args) => {
                    if (args.path === coreAppWebUrl) {
                        return { path: coreAppWebUrl, external: true };
                    }
                    return null;
                });
            }
        },
    };
}

/**
 * Builds (or loads from content-addressed cache) all frontend bundles, pre-compressed sidecars,
 * live ESM compatibility shims, and the rewritten in-memory index.html.
 * @param {object} params
 * @param {string} params.publicDir Absolute path to public/
 * @param {string} params.cacheRoot Absolute path to DATA_ROOT/_frontend-bundle
 * @param {boolean} [params.forceRebuild=false] Bypass cache check and rebuild
 * @param {boolean} [params.pruneCache=true] Prune older cache directories
 * @returns {Promise<{
 *   skipped: boolean,
 *   elapsedMs: number,
 *   cacheVersion: string,
 *   assets: Map<string, { contentType: string, cacheControl: string, etagBase: string, raw: Buffer, br: Buffer | null, gz: Buffer | null }>,
 *   indexHtml: { etagBase: string, raw: Buffer, br: Buffer | null, gz: Buffer | null }
 * }>}
 */
export async function buildFrontendBundles({
    publicDir,
    cacheRoot,
    forceRebuild = false,
    pruneCache = true,
}) {
    const startedAt = performance.now();

    // Fast path: stat-only cache validation (~3-5 ms on warm restart)
    if (!forceRebuild) {
        const fastHit = checkFastStatCache(publicDir, cacheRoot);
        if (fastHit) {
            const loaded = await loadBundleFromDisk(fastHit.bundleDir);
            if (loaded) {
                return {
                    skipped: true,
                    elapsedMs: Math.max(1, Math.round(performance.now() - startedAt)),
                    ...loaded,
                };
            }
        }
    }

    const [esbuild, acorn] = await Promise.all([
        import('esbuild'),
        import('acorn'),
    ]);

    /** @type {Set<string>} */
    const trackedInputs = new Set(['index.html']);
    /** @type {Map<string, string[]>} */
    const trackedDirs = new Map();

    // 1. Collect core ESM graph
    const coreEntryAbs = CORE_ESM_ENTRIES.map(rel => path.resolve(publicDir, rel));
    const coreGraph = walkEsmGraph(acorn, publicDir, coreEntryAbs);
    const coreModuleSet = new Set(coreGraph.orderedModules);
    for (const abs of coreGraph.orderedModules) {
        trackedInputs.add(path.relative(publicDir, abs).split(path.sep).join('/'));
    }

    // 2. Collect built-in extensions (JS graphs + CSS)
    const builtinExts = discoverBuiltinExtensions(publicDir, trackedInputs, trackedDirs);
    /** @type {{ name: string, jsRel: string, jsAbs: string, graph: { orderedModules: string[], exportsByModule: Map<string, string[]> } }[]} */
    const builtinExtJsBuilds = [];
    for (const ext of builtinExts) {
        if (ext.jsRel) {
            const jsAbs = path.resolve(publicDir, ext.jsRel);
            if (!coreModuleSet.has(jsAbs)) {
                const graph = walkEsmGraph(acorn, publicDir, [jsAbs], coreModuleSet);
                for (const abs of graph.orderedModules) {
                    trackedInputs.add(path.relative(publicDir, abs).split(path.sep).join('/'));
                }
                builtinExtJsBuilds.push({ name: ext.name, jsRel: ext.jsRel, jsAbs, graph });
            }
        }
    }

    // 3. Collect HTML templates
    /** @type {Map<string, string>} */
    const templatesMap = new Map();
    collectHtmlTemplatesRecursive(publicDir, path.join(publicDir, 'scripts', 'templates'), templatesMap, trackedInputs, trackedDirs);
    collectHtmlTemplatesRecursive(publicDir, path.join(publicDir, 'scripts', 'extensions'), templatesMap, trackedInputs, trackedDirs);

    // 4. Collect core CSS and built-in extension CSS
    const coreCssVisited = new Set();
    const coreCssParts = [];
    for (const cssRel of CORE_CSS_FILES) {
        const part = inlineCssFile(publicDir, cssRel, coreCssVisited, trackedInputs);
        if (part) {
            coreCssParts.push(part);
        }
    }

    /** @type {Map<string, string>} */
    const builtinExtCssRaw = new Map();
    for (const ext of builtinExts) {
        if (ext.cssRel) {
            const inlined = inlineCssFile(publicDir, ext.cssRel, new Set(), trackedInputs);
            builtinExtCssRaw.set('/' + ext.cssRel, inlined);
        }
    }

    // 5. Track classic vendor JS files
    for (const rel of CLASSIC_VENDOR_JS_FILES) {
        if (fs.existsSync(path.join(publicDir, rel))) {
            trackedInputs.add(rel);
        }
    }

    // 6. Compute full content-addressed SHA-256 hash over every tracked input
    const sortedRelPaths = Array.from(trackedInputs).sort();
    const hasher = crypto.createHash('sha256');
    hasher.update(`fmt:${BUNDLE_FORMAT_VERSION}|esbuild:${esbuild.version}\n`);
    /** @type {{ relPath: string, mtimeMs: number, size: number }[]} */
    const fileStatsList = [];
    for (const relPath of sortedRelPaths) {
        const absPath = path.join(publicDir, relPath);
        if (!fs.existsSync(absPath)) continue;
        const stat = fs.statSync(absPath);
        const content = fs.readFileSync(absPath);
        hasher.update(relPath);
        hasher.update('\0');
        hasher.update(content);
        hasher.update('\0');
        fileStatsList.push({ relPath, mtimeMs: stat.mtimeMs, size: stat.size });
    }
    const cacheVersion = hasher.digest('hex').slice(0, 16);
    const activeDirName = `frontend-${cacheVersion}`;
    const bundleDir = path.join(cacheRoot, activeDirName);

    const latestPayload = {
        cacheVersion,
        formatVersion: BUNDLE_FORMAT_VERSION,
        esbuildVersion: esbuild.version,
        files: fileStatsList,
        dirs: Array.from(trackedDirs.entries())
            .sort((a, b) => a[0].localeCompare(b[0]))
            .map(([relPath, entries]) => ({ relPath, entries })),
    };

    // Content-hash cache hit (e.g. git checkout updated mtime without changing contents)
    if (!forceRebuild && fs.existsSync(path.join(bundleDir, 'manifest.json'))) {
        const loaded = await loadBundleFromDisk(bundleDir);
        if (loaded) {
            fs.mkdirSync(cacheRoot, { recursive: true });
            await writeFileAtomic(path.join(cacheRoot, 'latest.json'), JSON.stringify(latestPayload), 'utf8');
            if (pruneCache) {
                pruneOldFrontendCaches(cacheRoot, activeDirName);
            }
            return {
                skipped: true,
                elapsedMs: Math.max(1, Math.round(performance.now() - startedAt)),
                ...loaded,
            };
        }
    }

    // === FULL BUILD ===
    fs.mkdirSync(bundleDir, { recursive: true });

    const appCssWebPath = `/dist/app.${cacheVersion}.css`;
    const vendorJsWebPath = `/dist/vendor.${cacheVersion}.js`;
    const appJsWebPath = `/dist/app.${cacheVersion}.js`;

    // A. Minify core CSS and built-in extension CSS in parallel
    const [coreCssMinResult, extCssEntries] = await Promise.all([
        esbuild.transform(`@charset "UTF-8";\n${coreCssParts.join('\n')}`, {
            loader: 'css',
            minify: true,
        }),
        Promise.all(Array.from(builtinExtCssRaw.entries()).map(async ([webPath, css]) => {
            const res = await esbuild.transform(css, { loader: 'css', minify: true });
            return [webPath, res.code];
        })),
    ]);

    const bundledTemplatesObj = Object.fromEntries(templatesMap.entries());
    const bundledExtCssObj = Object.fromEntries(extCssEntries);

    // B. Build core app ESM bundle + live re-export shims
    const preambleCode = [
        `globalThis.__ST_BUNDLED_TEMPLATES__ = Object.assign(globalThis.__ST_BUNDLED_TEMPLATES__ || {}, ${JSON.stringify(bundledTemplatesObj)});`,
        `globalThis.__ST_BUNDLED_EXT_CSS__ = Object.assign(globalThis.__ST_BUNDLED_EXT_CSS__ || {}, ${JSON.stringify(bundledExtCssObj)});`,
    ].join('\n');

    const coreVirtual = buildVirtualEntryAndShims({
        publicDir,
        orderedEntryImports: coreEntryAbs,
        allModules: coreGraph.orderedModules,
        exportsByModule: coreGraph.exportsByModule,
        bundleWebUrl: appJsWebPath,
        preambleCode,
        emitEntryDirectExports: false,
    });

    const coreBuildPromise = esbuild.build({
        stdin: {
            contents: coreVirtual.entryCode,
            resolveDir: publicDir,
            sourcefile: '__st_app_entry__.js',
            loader: 'js',
        },
        bundle: true,
        format: 'esm',
        target: ['es2022'],
        minify: true,
        write: false,
        logLevel: 'silent',
        plugins: [createStEsbuildPlugin({ publicDir })],
    });

    // C. Build all 14 built-in extensions in parallel (importing core live bindings directly from appJsWebPath!)
    const extBuildsPromise = Promise.all(builtinExtJsBuilds.map(async (ext) => {
        const extWebUrl = '/' + ext.jsRel;
        const extVirtual = buildVirtualEntryAndShims({
            publicDir,
            orderedEntryImports: [ext.jsAbs],
            allModules: ext.graph.orderedModules,
            exportsByModule: ext.graph.exportsByModule,
            bundleWebUrl: extWebUrl,
            emitEntryDirectExports: true,
        });

        const built = await esbuild.build({
            stdin: {
                contents: extVirtual.entryCode,
                resolveDir: path.dirname(ext.jsAbs),
                sourcefile: `__st_ext_${ext.name}__.js`,
                loader: 'js',
            },
            bundle: true,
            format: 'esm',
            target: ['es2022'],
            minify: true,
            write: false,
            logLevel: 'silent',
            plugins: [createStEsbuildPlugin({
                publicDir,
                coreAppWebUrl: appJsWebPath,
                coreAliasTable: coreVirtual.aliasTableByAbsPath,
            })],
        });

        return {
            name: ext.name,
            webPath: extWebUrl,
            raw: Buffer.from(built.outputFiles[0].contents),
            shims: extVirtual.shimsByWebPath,
        };
    }));

    // D. Concatenate classic vendor JS scripts in exact order
    const vendorChunks = [];
    for (const rel of CLASSIC_VENDOR_JS_FILES) {
        const abs = path.join(publicDir, rel);
        if (!fs.existsSync(abs)) continue;
        const text = fs.readFileSync(abs, 'utf8')
            .replace(/^\uFEFF/, '')
            .replace(/\/\/[#@]\s*sourceMappingURL=[^\r\n]*/g, '')
            .replace(/\/\*[#@]\s*sourceMappingURL=[^*]*\*\//g, '');
        vendorChunks.push(text);
    }
    const vendorRaw = Buffer.from(vendorChunks.join('\n;\n'), 'utf8');

    // E. Transform public/index.html in memory
    const rawIndexHtml = fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8');
    const transformedIndexRaw = Buffer.from(transformIndexHtml(rawIndexHtml, cacheVersion), 'utf8');

    const [coreBuilt, extBuiltList] = await Promise.all([coreBuildPromise, extBuildsPromise]);
    const coreAppRaw = Buffer.from(coreBuilt.outputFiles[0].contents);
    const coreCssRaw = Buffer.from(coreCssMinResult.code, 'utf8');

    // F. Pre-compress all main bundles + built-in extension bundles + index.html in parallel
    /** @type {{ file: string, webPath: string, contentType: string, cacheControl: string, raw: Buffer }[]} */
    const diskAssetsSpec = [
        {
            file: 'app.css',
            webPath: appCssWebPath,
            contentType: 'text/css; charset=utf-8',
            cacheControl: 'public, max-age=31536000, immutable',
            raw: coreCssRaw,
        },
        {
            file: 'vendor.js',
            webPath: vendorJsWebPath,
            contentType: 'application/javascript; charset=utf-8',
            cacheControl: 'public, max-age=31536000, immutable',
            raw: vendorRaw,
        },
        {
            file: 'app.js',
            webPath: appJsWebPath,
            contentType: 'application/javascript; charset=utf-8',
            cacheControl: 'public, max-age=31536000, immutable',
            raw: coreAppRaw,
        },
    ];

    for (const ext of extBuiltList) {
        diskAssetsSpec.push({
            file: `ext-${ext.name}.js`,
            webPath: ext.webPath,
            contentType: 'application/javascript; charset=utf-8',
            cacheControl: 'public, no-cache',
            raw: ext.raw,
        });
    }

    const [compressedAssets, compressedIndex] = await Promise.all([
        Promise.all(diskAssetsSpec.map(async (spec) => ({
            ...spec,
            ...(await precompressAsset(spec.raw)),
        }))),
        precompressAsset(transformedIndexRaw),
    ]);

    // Pack all raw/br/gz payloads into a single bundle.bin for 1-syscall warm startup loading
    /** @type {Buffer[]} */
    const packChunks = [];
    let packOffset = 0;
    const appendSlice = (buf) => {
        if (!buf || buf.length === 0) return { off: 0, len: 0 };
        const range = { off: packOffset, len: buf.length };
        packChunks.push(buf);
        packOffset += buf.length;
        return range;
    };

    const manifestAssets = compressedAssets.map(a => ({
        webPath: a.webPath,
        contentType: a.contentType,
        cacheControl: a.cacheControl,
        etagBase: cacheVersion,
        raw: appendSlice(a.raw),
        br: appendSlice(a.br),
        gz: appendSlice(a.gz),
    }));

    const manifestIndexHtml = {
        raw: appendSlice(compressedIndex.raw),
        br: appendSlice(compressedIndex.br),
        gz: appendSlice(compressedIndex.gz),
    };

    const packBuf = Buffer.concat(packChunks, packOffset);

    // Merge all live re-export shims (core modules + built-in extension sub-modules)
    /** @type {Record<string, string>} */
    const allShimsObj = {};
    for (const [webPath, code] of coreVirtual.shimsByWebPath.entries()) {
        allShimsObj[webPath] = code;
    }
    for (const ext of extBuiltList) {
        for (const [webPath, code] of ext.shims.entries()) {
            if (!Object.hasOwn(allShimsObj, webPath)) {
                allShimsObj[webPath] = code;
            }
        }
    }

    const manifest = {
        cacheVersion,
        formatVersion: BUNDLE_FORMAT_VERSION,
        packSize: packBuf.length,
        assets: manifestAssets,
        indexHtml: manifestIndexHtml,
        shims: allShimsObj,
    };

    await Promise.all([
        writeFileAtomic(path.join(bundleDir, 'bundle.bin'), packBuf),
        writeFileAtomic(path.join(bundleDir, 'manifest.json'), JSON.stringify(manifest), 'utf8'),
    ]);
    await writeFileAtomic(path.join(cacheRoot, 'latest.json'), JSON.stringify(latestPayload), 'utf8');

    if (pruneCache) {
        pruneOldFrontendCaches(cacheRoot, activeDirName);
    }

    // Build in-memory asset map
    const assetsMap = new Map();
    for (const asset of compressedAssets) {
        assetsMap.set(asset.webPath, {
            contentType: asset.contentType,
            cacheControl: asset.cacheControl,
            etagBase: cacheVersion,
            raw: asset.raw,
            br: asset.br,
            gz: asset.gz,
        });
    }
    for (const [webPath, code] of Object.entries(allShimsObj)) {
        assetsMap.set(webPath, {
            contentType: 'application/javascript; charset=utf-8',
            cacheControl: 'public, no-cache',
            etagBase: cacheVersion,
            raw: Buffer.from(code, 'utf8'),
            br: null,
            gz: null,
        });
    }

    return {
        skipped: false,
        elapsedMs: Math.max(1, Math.round(performance.now() - startedAt)),
        cacheVersion,
        assets: assetsMap,
        indexHtml: {
            etagBase: cacheVersion,
            raw: compressedIndex.raw,
            br: compressedIndex.br,
            gz: compressedIndex.gz,
        },
    };
}
