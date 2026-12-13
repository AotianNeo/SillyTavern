import { power_user } from './power-user.js';
import { substituteParams } from '../script.js';

/** @type {string|null} */
let cachedRawEscapeStrings = null;
/** @type {string|null} */
let cachedSubstitutedStrings = null;
/** @type {RegExp|null} */
let cachedReplaceRegex = null;

/**
 * Showdown extension to make chat separators (dinkuses) ignore markdown formatting
 * @returns {import('showdown').ShowdownExtension[]} An array of Showdown extensions
 */
export const markdownExclusionExt = () => {
    if (!power_user) {
        console.log('Showdown-dinkus extension: power_user wasn\'t found! Returning.');
        return [];
    }

    // The extension will only be applied if the user has non-empty "Non-markdown strings"
    // Changing the string in the UI reloads the processor, so we don't need to worry about it
    if (!power_user.markdown_escape_strings) {
        return [];
    }

    // Escape the strings to be excluded from markdown parsing
    // Cache compiled RegExp keyed by (rawEscapeStrings, substitutedStrings) to avoid per-makeHtml recompilation
    return [{
        type: 'lang',
        filter: (text) => {
            const rawEscapeStrings = power_user.markdown_escape_strings;
            if (!rawEscapeStrings) {
                return text;
            }

            const hasMacros = rawEscapeStrings.includes('{{');
            let replaceRegex;

            if (!hasMacros && rawEscapeStrings === cachedRawEscapeStrings && rawEscapeStrings === cachedSubstitutedStrings) {
                replaceRegex = cachedReplaceRegex;
            } else {
                const substitutedStrings = hasMacros ? substituteParams(rawEscapeStrings) : rawEscapeStrings;
                if (rawEscapeStrings === cachedRawEscapeStrings && substitutedStrings === cachedSubstitutedStrings) {
                    replaceRegex = cachedReplaceRegex;
                } else {
                    const escapedExclusions = substitutedStrings
                        .split(',')
                        .filter((element) => element.length > 0)
                        .map((element) => `(${element.split('').map((char) => `\\${char}`).join('')})`);

                    replaceRegex = escapedExclusions.length > 0
                        ? new RegExp(`^(${escapedExclusions.join('|')})\n`, 'gm')
                        : null;
                    cachedRawEscapeStrings = rawEscapeStrings;
                    cachedSubstitutedStrings = substitutedStrings;
                    cachedReplaceRegex = replaceRegex;
                }
            }

            // No exclusions? No extension!
            if (!replaceRegex) {
                return text;
            }

            replaceRegex.lastIndex = 0;
            return text.replace(replaceRegex, ((match) => match.replace(replaceRegex, `\u0000${match} \n`)));
        },
    }];
};
