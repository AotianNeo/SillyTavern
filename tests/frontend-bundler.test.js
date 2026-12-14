import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import * as acorn from 'acorn';
import {
    buildFrontendBundles,
    inlineCssFile,
    parseModuleBindings,
    rebaseCssUrls,
    transformIndexHtml,
} from '../src/frontend-bundler.js';

describe('Frontend esbuild bundling architecture', () => {
    let tempDir;

    beforeEach(() => {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-frontend-bundler-'));
    });

    afterEach(() => {
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    test('rebases relative CSS url() paths while preserving absolute, data, hash, and external URLs', () => {
        const css = [
            '.a { src: url(../webfonts/fa-solid-900.woff2) format("woff2"); }',
            '.b { background: url("images/ui.png?v=1#top"); }',
            '.c { background: url(\'/img/already-root.svg\'); }',
            '.d { background: url(data:image/png;base64,AAA); }',
            '.e { clip-path: url(#my-clip); }',
            '.f { background: url(https://example.com/a.png); }',
        ].join('\n');

        const rebased = rebaseCssUrls(css, '/css/jquery-ui.min.css');
        expect(rebased).toContain('url(/webfonts/fa-solid-900.woff2)');
        expect(rebased).toContain('url("/css/images/ui.png?v=1#top")');
        expect(rebased).toContain('url(\'/img/already-root.svg\')');
        expect(rebased).toContain('url(data:image/png;base64,AAA)');
        expect(rebased).toContain('url(#my-clip)');
        expect(rebased).toContain('url(https://example.com/a.png)');
    });

    test('recursively inlines local @import CSS rules and rebases nested font URLs', () => {
        fs.mkdirSync(path.join(tempDir, 'css'), { recursive: true });
        fs.mkdirSync(path.join(tempDir, 'lib'), { recursive: true });
        fs.writeFileSync(path.join(tempDir, 'lib', 'dialog.css'), '.dlg { background: url(icon.svg); }');
        fs.writeFileSync(path.join(tempDir, 'css', 'sub.css'), '.sub { background: url(../img/x.png); }');
        fs.writeFileSync(
            path.join(tempDir, 'css', 'popup.css'),
            '@charset "UTF-8";\n@import url(\'/lib/dialog.css\');\n@import url(\'./sub.css\');\n.pop { color: red; }\n',
        );

        const tracked = new Set();
        const combined = inlineCssFile(tempDir, 'css/popup.css', new Set(), tracked);
        expect(combined).toContain('url(/lib/icon.svg)');
        expect(combined).toContain('url(/img/x.png)');
        expect(combined).toContain('.pop { color: red; }');
        expect(combined).not.toContain('@import');
        expect(tracked.has('css/popup.css')).toBe(true);
        expect(tracked.has('lib/dialog.css')).toBe(true);
        expect(tracked.has('css/sub.css')).toBe(true);
    });

    test('extracts direct, destructured, renamed, default, and export-all ESM bindings', () => {
        const src = `
            import { x } from './dep.js';
            export let mutableState = 1;
            export const { alpha, beta: renamedBeta } = obj;
            export function run() {}
            export class Widget {}
            export { x as forwardedX };
            export * from './reexport.js';
            export * as ns from './ns.js';
            export default function main() {}
        `;
        const parsed = parseModuleBindings(acorn, src);
        expect(parsed.staticImports).toEqual(['./dep.js', './reexport.js', './ns.js']);
        expect(parsed.exportAllSources).toEqual(['./reexport.js']);
        expect(Array.from(parsed.directExports).sort()).toEqual([
            'Widget',
            'alpha',
            'default',
            'forwardedX',
            'mutableState',
            'ns',
            'renamedBeta',
            'run',
        ]);
    });

    test('transformIndexHtml swaps core CSS/JS to versioned bundles while keeping css/user.css live', () => {
        const sampleHtml = [
            '<head>',
            '    <link rel="preload" as="style" href="style.css">',
            '    <link href="css/fontawesome.min.css" rel="stylesheet">',
            '    <link href="css/bright.min.css" rel="stylesheet" media="print" onload="this.media=\'all\'">',
            '    <noscript>',
            '        <link href="css/bright.min.css" rel="stylesheet">',
            '        <link href="css/cropper.min.css" rel="stylesheet">',
            '    </noscript>',
            '    <link rel="stylesheet" type="text/css" href="style.css">',
            '    <link rel="stylesheet" type="text/css" href="css/user.css">',
            '</head>',
            '<body>',
            '    <script defer src="lib/polyfill.js"></script>',
            '    <script defer src="lib/jquery-3.5.1.min.js"></script>',
            '    <script type="module" src="lib/structured-clone/monkey-patch.js"></script>',
            '    <script type="module" src="script.js"></script>',
            '</body>',
        ].join('\n');

        const out = transformIndexHtml(sampleHtml, 'abc12345');
        expect(out).toContain('<link rel="preload" as="style" href="dist/app.abc12345.css">');
        expect(out).toContain('<link rel="preload" as="script" href="dist/vendor.abc12345.js">');
        expect(out).toContain('<link rel="modulepreload" href="dist/app.abc12345.js">');
        expect(out).toContain('<link rel="stylesheet" type="text/css" href="dist/app.abc12345.css">');
        expect(out).toContain('<link rel="stylesheet" type="text/css" href="css/user.css">');
        expect(out.indexOf('dist/app.abc12345.css')).toBeLessThan(out.indexOf('css/user.css'));
        expect(out).not.toContain('href="css/fontawesome.min.css"');
        expect(out).not.toContain('href="style.css"');
        expect(out).toContain('<script defer src="dist/vendor.abc12345.js"></script>');
        expect(out).toContain('<script type="module" src="dist/app.abc12345.js"></script>');
        expect(out).not.toContain('src="lib/jquery-3.5.1.min.js"');
        expect(out).not.toContain('src="script.js"');
    });

    test('builds bundles with live export let bindings across cycles, caches via fast-stat, invalidates on edit, and prunes stale dirs', async () => {
        const pubDir = path.join(tempDir, 'public');
        const cacheRoot = path.join(tempDir, 'cache');
        fs.mkdirSync(path.join(pubDir, 'lib', 'structured-clone'), { recursive: true });
        fs.mkdirSync(path.join(pubDir, 'scripts', 'templates'), { recursive: true });
        fs.mkdirSync(path.join(pubDir, 'scripts', 'extensions', 'demo-ext', 'sub'), { recursive: true });
        fs.mkdirSync(path.join(pubDir, 'css'), { recursive: true });

        fs.writeFileSync(path.join(pubDir, 'style.css'), 'body { color: #fff; background: url(./img/bg.png); }');
        fs.writeFileSync(path.join(pubDir, 'css', 'user.css'), '');
        fs.writeFileSync(path.join(pubDir, 'lib', 'polyfill.js'), 'globalThis.__vendorLoaded = true;\n//# sourceMappingURL=polyfill.map');
        fs.writeFileSync(path.join(pubDir, 'lib', 'structured-clone', 'monkey-patch.js'), 'export const patched = true;');
        fs.writeFileSync(path.join(pubDir, 'lib', 'swiped-events.js'), 'export const swiped = true;');
        fs.writeFileSync(path.join(pubDir, 'lib', 'eventemitter.js'), 'export class EventEmitter {}');
        fs.writeFileSync(path.join(pubDir, 'scripts', 'i18n.js'), 'export const t = (s) => s;');
        fs.writeFileSync(path.join(pubDir, 'scripts', 'state.js'), `
            import { bumpFromScript } from '/script.js';
            export let selected = [];
            export function setSelected(v) { selected = v; }
            export function ping() { return bumpFromScript(); }
        `);
        fs.writeFileSync(path.join(pubDir, 'script.js'), `
            import { selected, setSelected } from './scripts/state.js';
            export let this_chid = undefined;
            export function bumpFromScript() { this_chid = '7'; setSelected(['W1']); return selected; }
            export function setChid(v) { this_chid = v; }
        `);
        fs.writeFileSync(path.join(pubDir, 'scripts', 'templates', 'welcome.html'), '<div>Welcome</div>');
        fs.writeFileSync(path.join(pubDir, 'scripts', 'extensions', 'demo-ext', 'manifest.json'), JSON.stringify({
            display_name: 'Demo',
            js: 'index.js',
            css: 'style.css',
        }));
        fs.writeFileSync(path.join(pubDir, 'scripts', 'extensions', 'demo-ext', 'style.css'), '.demo { color: red; }');
        fs.writeFileSync(path.join(pubDir, 'scripts', 'extensions', 'demo-ext', 'sub', 'helper.js'), 'export let extFlag = 1; export function incExt() { extFlag++; }');
        fs.writeFileSync(path.join(pubDir, 'scripts', 'extensions', 'demo-ext', 'index.js'), `
            import { this_chid, setChid } from '../../../script.js';
            import { extFlag, incExt } from './sub/helper.js';
            export function init() { setChid('99'); incExt(); return { chid: this_chid, extFlag }; }
        `);
        fs.writeFileSync(path.join(pubDir, 'index.html'), [
            '<head>',
            '    <link rel="preload" as="style" href="style.css">',
            '    <link rel="stylesheet" type="text/css" href="style.css">',
            '    <link rel="stylesheet" type="text/css" href="css/user.css">',
            '</head>',
            '<body>',
            '    <script defer src="lib/polyfill.js"></script>',
            '    <script type="module" src="lib/structured-clone/monkey-patch.js"></script>',
            '    <script type="module" src="lib/swiped-events.js"></script>',
            '    <script type="module" src="lib/eventemitter.js"></script>',
            '    <script type="module" src="scripts/i18n.js"></script>',
            '    <script type="module" src="script.js"></script>',
            '</body>',
        ].join('\n'));

        // Plant a stale cache directory to verify pruning
        const staleDir = path.join(cacheRoot, 'frontend-stale00000000000');
        fs.mkdirSync(staleDir, { recursive: true });
        fs.writeFileSync(path.join(staleDir, 'manifest.json'), '{}');

        // 1. Cold build
        const first = await buildFrontendBundles({ publicDir: pubDir, cacheRoot, pruneCache: true });
        expect(first.skipped).toBe(false);
        expect(fs.existsSync(staleDir)).toBe(false);

        const appUrl = `/dist/app.${first.cacheVersion}.js`;
        const cssUrl = `/dist/app.${first.cacheVersion}.css`;
        const vendorUrl = `/dist/vendor.${first.cacheVersion}.js`;
        expect(first.assets.has(appUrl)).toBe(true);
        expect(first.assets.has(cssUrl)).toBe(true);
        expect(first.assets.has(vendorUrl)).toBe(true);
        expect(first.assets.has('/script.js')).toBe(true);
        expect(first.assets.has('/scripts/state.js')).toBe(true);
        expect(first.assets.has('/scripts/extensions/demo-ext/index.js')).toBe(true);
        expect(first.assets.has('/scripts/extensions/demo-ext/sub/helper.js')).toBe(true);

        // Verify Brotli decompression matches raw payload
        const appAsset = first.assets.get(appUrl);
        expect(zlib.brotliDecompressSync(appAsset.br).equals(appAsset.raw)).toBe(true);
        expect(first.assets.get(vendorUrl).raw.toString('utf8')).not.toContain('sourceMappingURL');
        expect(first.assets.get(cssUrl).raw.toString('utf8')).toContain('/img/bg.png');

        // Verify REAL live ESM bindings by executing compiled app.js + shims in Node ESM!
        const execDir = path.join(tempDir, 'exec-live');
        fs.mkdirSync(path.join(execDir, 'dist'), { recursive: true });
        fs.mkdirSync(path.join(execDir, 'scripts'), { recursive: true });
        fs.writeFileSync(path.join(execDir, 'dist', `app.${first.cacheVersion}.mjs`), appAsset.raw);
        const scriptShimCode = first.assets.get('/script.js').raw.toString('utf8')
            .replace(appUrl, `./dist/app.${first.cacheVersion}.mjs`);
        const stateShimCode = first.assets.get('/scripts/state.js').raw.toString('utf8')
            .replace(appUrl, `../dist/app.${first.cacheVersion}.mjs`);
        fs.writeFileSync(path.join(execDir, 'script.mjs'), scriptShimCode);
        fs.writeFileSync(path.join(execDir, 'scripts', 'state.mjs'), stateShimCode);

        const liveScript = await import(path.join(execDir, 'script.mjs'));
        const liveState = await import(path.join(execDir, 'scripts', 'state.mjs'));
        expect(liveScript.this_chid).toBeUndefined();
        expect(liveState.selected).toEqual([]);
        liveState.ping();
        expect(liveScript.this_chid).toBe('7');
        expect(liveState.selected).toEqual(['W1']);
        liveScript.setChid('42');
        expect(liveScript.this_chid).toBe('42');

        // 2. Warm fast-stat cache hit
        const second = await buildFrontendBundles({ publicDir: pubDir, cacheRoot, pruneCache: true });
        expect(second.skipped).toBe(true);
        expect(second.cacheVersion).toBe(first.cacheVersion);

        // 3. Edit a template -> cache version changes and old bundle dir is pruned
        fs.writeFileSync(path.join(pubDir, 'scripts', 'templates', 'welcome.html'), '<div>Updated Welcome</div>');
        const third = await buildFrontendBundles({ publicDir: pubDir, cacheRoot, pruneCache: true });
        expect(third.skipped).toBe(false);
        expect(third.cacheVersion).not.toBe(first.cacheVersion);
        expect(fs.existsSync(path.join(cacheRoot, `frontend-${first.cacheVersion}`))).toBe(false);
    });
});
