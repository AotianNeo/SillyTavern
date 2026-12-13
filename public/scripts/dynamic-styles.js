/** @type {HTMLStyleElement|null} */
let dynamicStyleElement = null;
/** @type {HTMLStyleElement|null} */
let dynamicExtensionStyleElement = null;
let dynamicStylesStarted = false;

const VENDOR_STYLESHEET_PATTERNS = [
    'fontawesome',
    'brands',
    'solid',
    'jquery-ui',
    'select2',
    'cropper',
    'bright',
];

/**
 * Checks whether a stylesheet should be skipped (vendor libraries or our own dynamic styles).
 * @param {CSSStyleSheet|null|undefined} styleSheet Stylesheet to inspect
 * @returns {boolean} True if the stylesheet should be skipped
 */
function shouldSkipStyleSheet(styleSheet) {
    if (!styleSheet) {
        return true;
    }

    const ownerId = styleSheet.ownerNode instanceof Element ? styleSheet.ownerNode.id : '';
    if (ownerId === 'dynamic-styles' || ownerId === 'dynamic-extension-styles') {
        return true;
    }

    const href = styleSheet.href?.toLowerCase() || '';
    if (href && VENDOR_STYLESHEET_PATTERNS.some(pattern => href.includes(pattern))) {
        return true;
    }

    return false;
}

/**
 * Checks whether a link element href matches a skipped vendor stylesheet.
 * @param {string} href Stylesheet URL
 * @returns {boolean}
 */
function isVendorHref(href) {
    const lowerHref = href?.toLowerCase() || '';
    return lowerHref.length > 0 && VENDOR_STYLESHEET_PATTERNS.some(pattern => lowerHref.includes(pattern));
}

/**
 * An observer that will check if any new stylesheets are added to the head
 * @type {MutationObserver}
 */
const observer = new MutationObserver(mutations => {
    for (const mutation of mutations) {
        if (mutation.type !== 'childList') continue;

        for (const node of mutation.addedNodes) {
            if (node instanceof HTMLLinkElement && node.tagName === 'LINK' && node.rel === 'stylesheet') {
                if (isVendorHref(node.href)) {
                    continue;
                }
                const fromExtension = node.href?.toLowerCase().includes('scripts/extensions') === true;
                node.addEventListener('load', () => {
                    try {
                        const rules = collectDynamicFocusRules(node.sheet);
                        injectDynamicRules(rules, { fromExtension });
                    } catch (e) {
                        console.warn('Failed to process new stylesheet:', e);
                    }
                }, { once: true });
            }
        }
    }
});

/**
 * Collects synthesized dynamic focus CSS rules for a stylesheet based on its hover rules.
 *
 * @param {CSSStyleSheet} styleSheet - The stylesheet to process
 * @returns {string[]} Array of synthesized CSS rule strings
 */
function collectDynamicFocusRules(styleSheet) {
    if (shouldSkipStyleSheet(styleSheet)) {
        return [];
    }

    /** @typedef {{ type: 'media'|'supports'|'container', conditionText: string }} WrapperCond */
    /** @type {{baseSelector: string, rule: CSSStyleRule, wrappers: WrapperCond[]}[]} */
    const hoverRules = [];
    /** @type {Set<string>} */
    const focusRules = new Set();

    const PLACEHOLDER = ':__PLACEHOLDER__';

    /**
     * Builds a stable signature string for a chain of wrapper conditions so we can distinguish
     * identical selectors under different contexts (e.g., different @media queries)
     * @param {WrapperCond[]} wrappers
     * @returns {string}
     */
    function wrapperSignature(wrappers) {
        return wrappers.map(w => `${w.type}:${w.conditionText}`).join(';');
    }

    /**
     * Processes the CSS rules and separates selectors for hover and focus
     * @param {CSSRuleList} rules - The CSS rules to process
     * @param {WrapperCond[]} wrappers - Current chain of wrapper conditions (@media/@supports/etc.)
     */
    function processRules(rules, wrappers = []) {
        const ContainerRuleCtor = window.CSSContainerRule;
        for (let i = 0; i < rules.length; i++) {
            const rule = rules[i];
            if (rule instanceof CSSImportRule) {
                // Make sure that @import rules are processed recursively
                // If the @import has media conditions, treat them as wrappers as well
                /** @type {WrapperCond[]} */
                const extra = (rule.media && rule.media.mediaText) ? [{ type: 'media', conditionText: rule.media.mediaText }] : [];
                processImportedStylesheet(rule.styleSheet, [...wrappers, ...extra]);
            } else if (rule instanceof CSSStyleRule) {
                const selectorText = rule.selectorText;
                if (!selectorText.includes(':hover') && !selectorText.includes(':focus')) {
                    continue;
                }

                // Separate multiple selectors on a rule
                const selectors = selectorText.split(',').map(s => s.trim());

                // We collect all hover and focus rules to be able to later decide which hover rules don't have a matching focus rule
                for (let j = 0; j < selectors.length; j++) {
                    const selector = selectors[j];
                    const isHover = selector.includes(':hover');
                    const isFocus = selector.includes(':focus');
                    if (isHover && isFocus) {
                        // We currently do nothing here. Rules containing both hover and focus are very specific and should never be automatically touched
                    } else if (isHover) {
                        const baseSelector = selector.replace(/:hover/g, PLACEHOLDER).trim();
                        hoverRules.push({ baseSelector, rule, wrappers: [...wrappers] });
                    } else if (isFocus) {
                        // We need to make sure that we remember all existing :focus, :focus-within and :focus-visible rules
                        const baseSelector = selector.replace(/:focus(-within|-visible)?/g, PLACEHOLDER).trim();
                        focusRules.add(`${baseSelector}|${wrapperSignature(wrappers)}`);
                    }
                }
            } else if (rule instanceof CSSMediaRule) {
                // Recursively process nested @media rules
                processRules(rule.cssRules, [...wrappers, { type: 'media', conditionText: rule.conditionText }]);
            } else if (rule instanceof CSSSupportsRule) {
                // Recursively process nested @supports rules
                processRules(rule.cssRules, [...wrappers, { type: 'supports', conditionText: rule.conditionText }]);
            } else if (ContainerRuleCtor && rule instanceof ContainerRuleCtor) {
                // Recursively process nested @container rules (if supported by the browser)
                // Note: conditionText contains the query like "(min-width: 300px)" or "style(color)"
                // Using 'container' as the type ensures uniqueness separate from @media/@supports
                processRules(rule.cssRules, [...wrappers, { type: 'container', conditionText: rule.conditionText }]);
            }
        }
    }

    /**
     * Processes the CSS rules of an imported stylesheet recursively
     * @param {CSSStyleSheet} sheet - The imported stylesheet to process
     * @param {WrapperCond[]} wrappers - Wrapper conditions inherited from (at)import media
     */
    function processImportedStylesheet(sheet, wrappers = []) {
        if (sheet && !shouldSkipStyleSheet(sheet) && sheet.cssRules) {
            processRules(sheet.cssRules, wrappers);
        }
    }

    processRules(styleSheet.cssRules, []);

    /** @type {string[]} */
    const generatedRules = [];

    // Collect all dynamic focus rules into an array for batched injection
    for (let i = 0; i < hoverRules.length; i++) {
        const { baseSelector, rule, wrappers } = hoverRules[i];
        if (!focusRules.has(`${baseSelector}|${wrapperSignature(wrappers)}`)) {
            // The closest keyboard-equivalent to :hover styling is utilizing the :focus-visible rule from modern browsers.
            // It lets the browser decide whether a focus highlighting is expected and makes sense.
            // So we take all :hover rules that don't have a manually defined focus rule yet, and create their
            // :focus-visible counterpart, which will make the styling work the same for keyboard and mouse.
            // If something like :focus-within or a more specific selector like `.blah:has(:focus-visible)` for elements inside,
            // it should be manually defined in CSS.
            const focusSelector = rule.selectorText.replace(/:hover/g, ':focus-visible');

            // Skip pseudo-elements (::before, ::after, ::-webkit-scrollbar, etc.)
            // as they cannot have :focus-visible appended (invalid CSS syntax)
            if (focusSelector.includes('::')) {
                continue;
            }
            let focusRule = `${focusSelector} { ${rule.style.cssText} }`;

            // Wrap the generated rule into the same @media/@supports/@container chain (if any)
            if (wrappers.length > 0) {
                // Build nested blocks from outermost to innermost
                // Example: @media (x) { @supports (y) { <rule> } }
                focusRule = wrappers.reduceRight((inner, w) => {
                    if (w.type === 'media') return `@media ${w.conditionText} { ${inner} }`;
                    if (w.type === 'supports') return `@supports ${w.conditionText} { ${inner} }`;
                    if (w.type === 'container') return `@container ${w.conditionText} { ${inner} }`;
                    return inner;
                }, focusRule);
            }

            generatedRules.push(focusRule);
        }
    }

    return generatedRules;
}

/**
 * Retrieves the <style> element that should be used for dynamic rules.
 *
 * @param {object} [options] - The options object
 * @param {boolean} [options.fromExtension=false] - Indicates whether the rules are coming from extensions
 * @returns {HTMLStyleElement} The dynamic style element
 */
function getDynamicStyleElement({ fromExtension = false } = {}) {
    if (fromExtension) {
        if (!dynamicExtensionStyleElement) {
            const styleSheetElement = document.createElement('style');
            styleSheetElement.setAttribute('id', 'dynamic-extension-styles');
            document.head.appendChild(styleSheetElement);
            dynamicExtensionStyleElement = styleSheetElement;
        }
        return dynamicExtensionStyleElement;
    } else {
        if (!dynamicStyleElement) {
            const styleSheetElement = document.createElement('style');
            styleSheetElement.setAttribute('id', 'dynamic-styles');
            document.head.appendChild(styleSheetElement);
            dynamicStyleElement = styleSheetElement;
        }
        return dynamicStyleElement;
    }
}

/**
 * Injects a batch of CSS rule strings into the target dynamic <style> element in one write.
 * @param {string[]} rules Synthesized CSS rules
 * @param {object} [options] Options
 * @param {boolean} [options.fromExtension=false] Whether the rules belong to extensions
 */
function injectDynamicRules(rules, { fromExtension = false } = {}) {
    if (!rules.length) {
        return;
    }
    const styleEl = getDynamicStyleElement({ fromExtension });
    const cssBlock = rules.join('\n');
    styleEl.textContent = styleEl.textContent ? `${styleEl.textContent}\n${cssBlock}` : cssBlock;
}

/**
 * Processes all loaded stylesheets and starts observing for newly added ones.
 */
function startDynamicStyles() {
    if (dynamicStylesStarted) {
        return;
    }
    dynamicStylesStarted = true;

    // Start observing the head for any new added stylesheets
    observer.observe(document.head, {
        childList: true,
        subtree: true,
    });

    /** @type {string[]} */
    const coreRules = [];
    /** @type {string[]} */
    const extensionRules = [];

    // Process all stylesheets on initial load and inject in a single batch per target <style>
    for (const sheet of Array.from(document.styleSheets)) {
        try {
            const fromExtension = sheet.href?.toLowerCase().includes('scripts/extensions') === true;
            const rules = collectDynamicFocusRules(sheet);
            if (rules.length > 0) {
                if (fromExtension) {
                    extensionRules.push(...rules);
                } else {
                    coreRules.push(...rules);
                }
            }
        } catch (e) {
            console.warn('Failed to process stylesheet on initial load:', e);
        }
    }

    injectDynamicRules(coreRules, { fromExtension: false });
    injectDynamicRules(extensionRules, { fromExtension: true });
}

/**
 * Initializes dynamic styles for ST.
 * Defers CSS rule synthesis to idle time on desktop and until first keyboard Tab on touch-only devices.
 */
export function initDynamicStyles() {
    if (dynamicStylesStarted) {
        return;
    }

    const isTouchOnly = window.matchMedia?.('(hover: none) and (pointer: coarse)').matches;
    if (isTouchOnly) {
        const onFirstTab = (event) => {
            if (event.key === 'Tab') {
                window.removeEventListener('keydown', onFirstTab, true);
                startDynamicStyles();
            }
        };
        window.addEventListener('keydown', onFirstTab, { capture: true });
        return;
    }

    if (typeof window.requestIdleCallback === 'function') {
        window.requestIdleCallback(() => startDynamicStyles(), { timeout: 1000 });
    } else {
        setTimeout(() => startDynamicStyles(), 150);
    }
}
