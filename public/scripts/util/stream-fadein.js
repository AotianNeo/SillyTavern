import { morphdom } from '../../lib.js';

/** @type {Map<string, Intl.Segmenter>} Cached Intl.Segmenter instances keyed by granularity */
const segmenterCache = new Map();
/** @type {WeakMap<Element, { html: string, firstChild: ChildNode|null }>} Last applied HTML per element */
const lastAppliedHtml = new WeakMap();
const WHITESPACE_ONLY_REGEX = /^\s*$/;

/**
 * Check if the current browser supports native segmentation function.
 * @returns {boolean} True if the Segmenter is supported by the current browser.
 */
export function isSegmenterSupported() {
    return typeof Intl.Segmenter === 'function';
}

/**
 * Returns a cached Intl.Segmenter instance for the requested granularity.
 * @param {'word'|'grapheme'|'sentence'} granularity Text split granularity
 * @returns {Intl.Segmenter}
 */
function getSegmenter(granularity) {
    let segmenter = segmenterCache.get(granularity);
    if (!segmenter) {
        // TODO: Support more locales, make granularity configurable.
        segmenter = new Intl.Segmenter('en-US', { granularity });
        segmenterCache.set(granularity, segmenter);
    }
    return segmenter;
}

/**
 * Collects non-whitespace text nodes outside `<pre>` and `<code>` subtrees.
 * @param {Node} node Root node to traverse
 * @param {boolean} inCode Whether the current subtree is inside `<pre>` or `<code>`
 * @param {Text[]} textNodes Accumulator for collected text nodes
 */
function collectSegmentableTextNodes(node, inCode, textNodes) {
    if (inCode) {
        return;
    }

    for (let child = node.firstChild; child !== null; child = child.nextSibling) {
        if (child.nodeType === Node.TEXT_NODE) {
            const textNode = /** @type {Text} */ (child);
            if (!WHITESPACE_ONLY_REGEX.test(textNode.data)) {
                textNodes.push(textNode);
            }
        } else if (child.nodeType === Node.ELEMENT_NODE) {
            const localName = /** @type {Element} */ (child).localName;
            const childInCode = localName === 'pre' || localName === 'code';
            if (!childInCode) {
                collectSegmentableTextNodes(child, false, textNodes);
            }
        }
    }
}

/**
 * Segment text in the given HTML content using Intl.Segmenter.
 * @param {HTMLElement} htmlElement Target HTML element
 * @param {string} htmlContent HTML content to segment
 * @param {'word'|'grapheme'|'sentence'} [granularity='word'] Text split granularity
 */
export function segmentTextInElement(htmlElement, htmlContent, granularity = 'word') {
    if (!htmlContent) {
        htmlElement.textContent = '';
        return;
    }

    htmlElement.innerHTML = htmlContent;

    if (!isSegmenterSupported()) {
        return;
    }

    const rootLocalName = htmlElement.localName;
    if (rootLocalName === 'pre' || rootLocalName === 'code') {
        return;
    }

    const segmenter = getSegmenter(granularity);
    /** @type {Text[]} */
    const textNodes = [];
    collectSegmentableTextNodes(htmlElement, false, textNodes);

    // Split every text node into segments using spans
    for (let i = 0; i < textNodes.length; i++) {
        const textNode = textNodes[i];
        const fragment = document.createDocumentFragment();
        const segments = segmenter.segment(textNode.data);
        for (const segment of segments) {
            // TODO: Apply a different class for different segment length/content?
            // For now, just use a single class for all segments.
            const span = document.createElement('span');
            span.textContent = segment.segment;
            span.className = 'text_segment';
            fragment.appendChild(span);
        }
        textNode.replaceWith(fragment);
    }
}

/**
 * Apply stream fade-in effect to the given message text element by morphing its content.
 * @param {HTMLElement} messageTextElement Message text element
 * @param {string} htmlContent New HTML content to apply
 */
export function applyStreamFadeIn(messageTextElement, htmlContent) {
    const normalizedHtml = htmlContent || '';
    if (!normalizedHtml) {
        if (messageTextElement.firstChild !== null) {
            messageTextElement.textContent = '';
        }
        lastAppliedHtml.set(messageTextElement, { html: '', firstChild: null });
        return;
    }

    const cached = lastAppliedHtml.get(messageTextElement);
    if (cached && cached.html === normalizedHtml && cached.firstChild !== null && messageTextElement.firstChild === cached.firstChild) {
        return;
    }

    const targetElement = /** @type {HTMLElement} */ (messageTextElement.cloneNode());
    segmentTextInElement(targetElement, normalizedHtml);
    morphdom(messageTextElement, targetElement);
    lastAppliedHtml.set(messageTextElement, { html: normalizedHtml, firstChild: messageTextElement.firstChild });
}
