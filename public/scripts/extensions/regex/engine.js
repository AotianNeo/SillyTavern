import { characters, saveSettingsDebounced, substituteParams, substituteParamsExtended, this_chid } from '../../../script.js';
import { extension_settings, writeExtensionField } from '../../extensions.js';
import { MacroEngine } from '../../macros/engine/MacroEngine.js';
import { getPresetManager } from '../../preset-manager.js';
import { regexFromString } from '../../utils.js';
import { lodash } from '../../../lib.js';

/**
 * @readonly
 * @enum {number} Regex scripts types
 */
export const SCRIPT_TYPES = {
    // ORDER MATTERS: defines the regex script priority
    GLOBAL: 0,
    PRESET: 2,
    SCOPED: 1,
};

/**
 * Special type for unknown/invalid script types.
 */
export const SCRIPT_TYPE_UNKNOWN = -1;

/**
 * @typedef {import('../../char-data.js').RegexScriptData} RegexScript
 */

/**
 * @typedef {object} GetRegexScriptsOptions
 * @property {boolean} allowedOnly Only return allowed scripts
 */

/**
 * Fixed execution order matching Object.values(SCRIPT_TYPES): GLOBAL (0) -> PRESET (2) -> SCOPED (1).
 * @type {ReadonlyArray<SCRIPT_TYPES>}
 */
const ORDERED_SCRIPT_TYPES = Object.freeze([
    SCRIPT_TYPES.GLOBAL,
    SCRIPT_TYPES.PRESET,
    SCRIPT_TYPES.SCOPED,
]);

/**
 * @type {Readonly<GetRegexScriptsOptions>}
 */
const DEFAULT_GET_REGEX_SCRIPTS_OPTIONS = Object.freeze({ allowedOnly: false });

/**
 * @type {Readonly<GetRegexScriptsOptions>}
 */
const ALLOWED_ONLY_GET_REGEX_SCRIPTS_OPTIONS = Object.freeze({ allowedOnly: true });

const MATCH_MACRO_RE = /{{match}}/gi;
const GROUP_REF_RE = /\$(\d+)|\$<([^>]+)>/g;

/**
 * Manages the compiled regex cache with LRU eviction.
 */
export class RegexProvider {
    /** @type {Map<string, RegExp>} */
    #cache = new Map();
    /** @type {number} */
    #maxSize = 1024;

    static instance = new RegexProvider();

    /**
     * Gets a regex instance by its string representation.
     * @param {string} regexString The regex string to retrieve
     * @returns {RegExp?} Compiled regex or null if invalid
     */
    get(regexString) {
        let regex = this.#cache.get(regexString);
        if (regex !== undefined) {
            // LRU: Move to end by re-inserting
            this.#cache.delete(regexString);
            this.#cache.set(regexString, regex);
        } else {
            regex = regexFromString(regexString);
            if (!regex) {
                return null;
            }
            // Evict oldest if at capacity
            if (this.#cache.size >= this.#maxSize) {
                const firstKey = this.#cache.keys().next().value;
                this.#cache.delete(firstKey);
            }
            this.#cache.set(regexString, regex);
        }

        // Reset lastIndex for global/sticky regexes
        if (regex.global || regex.sticky) {
            regex.lastIndex = 0;
        }

        return regex;
    }

    /**
     * Clears the entire cache.
     */
    clear() {
        this.#cache.clear();
    }
}

/**
 * Retrieves the list of regex scripts by combining the scripts from the extension settings and the character data
 *
 * @param {GetRegexScriptsOptions} options Options for retrieving the regex scripts
 * @returns {RegexScript[]} An array of regex scripts, where each script is an object containing the necessary information.
 */
export function getRegexScripts(options = DEFAULT_GET_REGEX_SCRIPTS_OPTIONS) {
    /** @type {RegexScript[]} */
    const result = [];
    for (let i = 0; i < ORDERED_SCRIPT_TYPES.length; i++) {
        const scripts = getScriptsByType(ORDERED_SCRIPT_TYPES[i], options);
        for (let j = 0; j < scripts.length; j++) {
            result.push(scripts[j]);
        }
    }
    return result;
}

/**
 * Retrieves the regex scripts for a specific type.
 * @param {SCRIPT_TYPES} scriptType The type of regex scripts to retrieve.
 * @param {GetRegexScriptsOptions} options Options for retrieving the regex scripts
 * @returns {RegexScript[]} An array of regex scripts for the specified type.
 */
export function getScriptsByType(scriptType, { allowedOnly } = DEFAULT_GET_REGEX_SCRIPTS_OPTIONS) {
    switch (scriptType) {
        case SCRIPT_TYPE_UNKNOWN:
            return [];
        case SCRIPT_TYPES.GLOBAL:
            return extension_settings.regex ?? [];
        case SCRIPT_TYPES.SCOPED: {
            if (allowedOnly && !extension_settings?.character_allowed_regex?.includes(characters?.[this_chid]?.avatar)) {
                return [];
            }
            const scopedScripts = characters[this_chid]?.data?.extensions?.regex_scripts;
            return Array.isArray(scopedScripts) ? scopedScripts : [];
        }
        case SCRIPT_TYPES.PRESET: {
            const presetManager = getPresetManager();
            if (!presetManager) {
                return [];
            }
            if (allowedOnly) {
                const allowedPresets = extension_settings?.preset_allowed_regex?.[presetManager.apiId];
                if (!Array.isArray(allowedPresets) || allowedPresets.length === 0) {
                    return [];
                }
                const presetName = presetManager.getSelectedPresetName();
                if (!allowedPresets.includes(presetName)) {
                    return [];
                }
                const presetScripts = presetManager.readPresetExtensionField({ name: presetName, path: 'regex_scripts', selectedName: presetName });
                return Array.isArray(presetScripts) ? presetScripts : [];
            }
            const presetScripts = presetManager.readPresetExtensionField({ path: 'regex_scripts' });
            return Array.isArray(presetScripts) ? presetScripts : [];
        }
        default:
            console.warn(`getScriptsByType: Invalid script type ${scriptType}`);
            return [];
    }
}

/**
 * Saves an array of regex scripts for a specific type.
 * @param {RegexScript[]} scripts An array of regex scripts to save.
 * @param {SCRIPT_TYPES} scriptType The type of regex scripts to save.
 * @returns {Promise<void>}
 */
export async function saveScriptsByType(scripts, scriptType) {
    switch (scriptType) {
        case SCRIPT_TYPES.GLOBAL:
            extension_settings.regex = scripts;
            saveSettingsDebounced();
            break;
        case SCRIPT_TYPES.SCOPED:
            await writeExtensionField(this_chid, 'regex_scripts', scripts);
            break;
        case SCRIPT_TYPES.PRESET: {
            const presetManager = getPresetManager();
            await presetManager.writePresetExtensionField({ path: 'regex_scripts', value: scripts });
            break;
        }
        default:
            console.warn(`saveScriptsByType: Invalid script type ${scriptType}`);
            break;
    }
}

/**
 * Check if character's regexes are allowed to be used; if character is undefined, returns false
 * @param {Character|undefined} character
 * @returns {boolean}
 */
export function isScopedScriptsAllowed(character) {
    return !!extension_settings?.character_allowed_regex?.includes(character?.avatar);
}

/**
 * Allow character's regexes to be used; if character is undefined, do nothing
 * @param {Character|undefined} character
 * @returns {void}
 */
export function allowScopedScripts(character) {
    const avatar = character?.avatar;
    if (!avatar) {
        return;
    }
    if (!Array.isArray(extension_settings?.character_allowed_regex)) {
        extension_settings.character_allowed_regex = [];
    }
    if (!extension_settings.character_allowed_regex.includes(avatar)) {
        extension_settings.character_allowed_regex.push(avatar);
        saveSettingsDebounced();
    }
}

/**
 * Disallow character's regexes to be used; if character is undefined, do nothing
 * @param {Character|undefined} character
 * @returns {void}
 */
export function disallowScopedScripts(character) {
    const avatar = character?.avatar;
    if (!avatar) {
        return;
    }
    if (!Array.isArray(extension_settings?.character_allowed_regex)) {
        return;
    }
    const index = extension_settings.character_allowed_regex.indexOf(avatar);
    if (index !== -1) {
        extension_settings.character_allowed_regex.splice(index, 1);
        saveSettingsDebounced();
    }
}

/**
 * Check if preset's regexes are allowed to be used
 * @param {string} apiId API ID
 * @param {string} presetName Preset name
 * @returns {boolean} True if allowed, false if not
 */
export function isPresetScriptsAllowed(apiId, presetName) {
    if (!apiId || !presetName) {
        return false;
    }
    return !!extension_settings?.preset_allowed_regex?.[apiId]?.includes(presetName);
}

/**
 * Allow preset's regexes to be used
 * @param {string} apiId API ID
 * @param {string} presetName Preset name
 * @returns {void}
 */
export function allowPresetScripts(apiId, presetName) {
    if (!apiId || !presetName) {
        return;
    }
    if (!Array.isArray(extension_settings?.preset_allowed_regex?.[apiId])) {
        lodash.set(extension_settings, ['preset_allowed_regex', apiId], []);
    }
    if (!extension_settings.preset_allowed_regex[apiId].includes(presetName)) {
        extension_settings.preset_allowed_regex[apiId].push(presetName);
        saveSettingsDebounced();
    }
}

/**
 * Disallow preset's regexes to be used
 * @param {string} apiId API ID
 * @param {string} presetName Preset name
 * @returns {void}
 */
export function disallowPresetScripts(apiId, presetName) {
    if (!apiId || !presetName) {
        return;
    }
    if (!Array.isArray(extension_settings?.preset_allowed_regex?.[apiId])) {
        return;
    }
    const index = extension_settings.preset_allowed_regex[apiId].indexOf(presetName);
    if (index !== -1) {
        extension_settings.preset_allowed_regex[apiId].splice(index, 1);
        saveSettingsDebounced();
    }
}

/**
 * Gets the current API ID from the preset manager.
 * @returns {string|null} Current API ID, or null if no preset manager
 */
export function getCurrentPresetAPI() {
    return getPresetManager()?.apiId ?? null;
}

/**
 * Gets the name of the currently selected preset.
 * @returns {string|null} The name of the currently selected preset, or null if no preset manager
 */
export function getCurrentPresetName() {
    return getPresetManager()?.getSelectedPresetName() ?? null;
}

/**
 * @readonly
 * @enum {number} Where the regex script should be applied
 */
export const regex_placement = {
    /**
     * @deprecated MD Display is deprecated. Do not use.
     */
    MD_DISPLAY: 0,
    USER_INPUT: 1,
    AI_OUTPUT: 2,
    SLASH_COMMAND: 3,
    // 4 - sendAs (legacy)
    WORLD_INFO: 5,
    REASONING: 6,
};

/**
 * @readonly
 * @enum {number} How to substitute parameters in the find regex
 */
export const substitute_find_regex = {
    NONE: 0,
    RAW: 1,
    ESCAPED: 2,
};

function sanitizeRegexMacro(x) {
    return (x && typeof x === 'string') ?
        x.replaceAll(/[\n\r\t\v\f\0.^$*+?{}[\]\\/|()]/gs, function (s) {
            switch (s) {
                case '\n':
                    return '\\n';
                case '\r':
                    return '\\r';
                case '\t':
                    return '\\t';
                case '\v':
                    return '\\v';
                case '\f':
                    return '\\f';
                case '\0':
                    return '\\0';
                default:
                    return '\\' + s;
            }
        }) : x;
}

/**
 * Parent function to fetch a regexed version of a raw string
 * @param {string} rawString The raw string to be regexed
 * @param {regex_placement} placement The placement of the string
 * @param {RegexParams} params The parameters to use for the regex script
 * @returns {string} The regexed string
 * @typedef {{characterOverride?: string, isMarkdown?: boolean, isPrompt?: boolean, isEdit?: boolean, depth?: number }} RegexParams The parameters to use for the regex script
 */
export function getRegexedString(rawString, placement, { characterOverride, isMarkdown, isPrompt, isEdit, depth } = {}) {
    // WTF have you passed me?
    if (typeof rawString !== 'string') {
        console.warn('getRegexedString: rawString is not a string. Returning empty string.');
        return '';
    }

    let finalString = rawString;
    if (extension_settings.disabledExtensions.includes('regex') || !rawString || placement === undefined) {
        return finalString;
    }

    for (let t = 0; t < ORDERED_SCRIPT_TYPES.length; t++) {
        const scripts = getScriptsByType(ORDERED_SCRIPT_TYPES[t], ALLOWED_ONLY_GET_REGEX_SCRIPTS_OPTIONS);
        for (let i = 0; i < scripts.length; i++) {
            const script = scripts[i];
            if (!script || script.disabled || !script.findRegex) {
                continue;
            }

            if (
                // Script applies to Markdown and input is Markdown
                (script.markdownOnly && isMarkdown) ||
                // Script applies to Generate and input is Generate
                (script.promptOnly && isPrompt) ||
                // Script applies to all cases when neither "only"s are true, but there's no need to do it when `isMarkdown`, the as source (chat history) should already be changed beforehand
                (!script.markdownOnly && !script.promptOnly && !isMarkdown && !isPrompt)
            ) {
                if (isEdit && !script.runOnEdit) {
                    continue;
                }

                // Check if the depth is within the min/max depth
                if (typeof depth === 'number') {
                    if (!isNaN(script.minDepth) && script.minDepth !== null && script.minDepth >= -1 && depth < script.minDepth) {
                        continue;
                    }

                    if (!isNaN(script.maxDepth) && script.maxDepth !== null && script.maxDepth >= 0 && depth > script.maxDepth) {
                        continue;
                    }
                }

                if (script.placement.includes(placement)) {
                    finalString = runRegexScript(script, finalString, { characterOverride });
                    if (!finalString) {
                        return finalString;
                    }
                }
            }
        }
    }

    return finalString;
}

/**
 * Runs the provided regex script on the given string
 * @param {RegexScript} regexScript The regex script to run
 * @param {string} rawString The string to run the regex script on
 * @param {RegexScriptParams} params The parameters to use for the regex script
 * @returns {string} The new string
 * @typedef {{characterOverride?: string}} RegexScriptParams The parameters to use for the regex script
 */
export function runRegexScript(regexScript, rawString, { characterOverride } = {}) {
    let newString = rawString;
    if (!regexScript || !!(regexScript.disabled) || !regexScript.findRegex || !rawString) {
        return newString;
    }

    let regexString;
    switch (Number(regexScript.substituteRegex)) {
        case substitute_find_regex.NONE:
            regexString = regexScript.findRegex;
            break;
        case substitute_find_regex.RAW:
            regexString = substituteParamsExtended(regexScript.findRegex);
            break;
        case substitute_find_regex.ESCAPED:
            regexString = substituteParamsExtended(regexScript.findRegex, {}, sanitizeRegexMacro);
            break;
        default:
            console.warn(`runRegexScript: Unknown substituteRegex value ${regexScript.substituteRegex}. Using raw regex.`);
            regexString = regexScript.findRegex;
            break;
    }

    const findRegex = RegexProvider.instance.get(regexString);

    // The user skill issued. Return with nothing.
    if (!findRegex) {
        return newString;
    }

    findRegex.lastIndex = 0;

    const rawReplaceString = typeof regexScript.replaceString === 'string' ? regexScript.replaceString : '';
    const replaceString = rawReplaceString.includes('{{')
        ? rawReplaceString.replace(MATCH_MACRO_RE, '$0')
        : rawReplaceString;
    const hasGroupRefs = replaceString.includes('$');

    // Fast path when replaceString contains no capture group references ($0, $1, $<name>)
    if (!hasGroupRefs) {
        if (replaceString === '' || MacroEngine.canBypass(replaceString)) {
            return rawString.replace(findRegex, replaceString);
        }
        return rawString.replace(findRegex, () => substituteParams(replaceString));
    }

    const trimStrings = regexScript.trimStrings;
    const hasTrimStrings = Array.isArray(trimStrings) && trimStrings.length > 0;
    const trimStringsNeedSub = hasTrimStrings && trimStrings.some(
        s => typeof s !== 'string' || s.includes('{{') || s.includes('<') || !MacroEngine.canBypass(s),
    );

    // Run replacement. Currently does not support the Overlay strategy
    newString = rawString.replace(findRegex, function () {
        const args = arguments;
        const replaceWithGroups = replaceString.replaceAll(GROUP_REF_RE, (_, num, groupName) => {
            let groupMatch;
            if (num) {
                // Handle numbered capture groups ($1, $2, etc.)
                groupMatch = args[Number(num)];
            } else if (groupName) {
                // Handle named capture groups ($<name>)
                const groups = args[args.length - 1];
                groupMatch = groups && typeof groups === 'object' && groups[groupName];
            }

            // No match found - return the empty string
            if (!groupMatch) {
                return '';
            }

            // Remove trim strings from the match
            if (!hasTrimStrings) {
                return groupMatch;
            }

            return filterString(groupMatch, trimStrings, { characterOverride }, trimStringsNeedSub);
        });

        // Substitute at the end
        return MacroEngine.canBypass(replaceWithGroups)
            ? replaceWithGroups
            : substituteParams(replaceWithGroups);
    });

    return newString;
}

/**
 * Filters anything to trim from the regex match
 * @param {string} rawString The raw string to filter
 * @param {string[]} trimStrings The strings to trim
 * @param {RegexScriptParams} params The parameters to use for the regex filter
 * @param {boolean} [needsSubstitution=true] Whether trim strings require macro substitution
 * @returns {string} The filtered string
 */
function filterString(rawString, trimStrings, { characterOverride } = {}, needsSubstitution = true) {
    let finalString = rawString;
    for (let i = 0; i < trimStrings.length; i++) {
        const trimString = trimStrings[i];
        const subTrimString = needsSubstitution
            ? substituteParams(trimString, { name2Override: characterOverride })
            : trimString;
        if (subTrimString) {
            finalString = finalString.replaceAll(subTrimString, '');
        }
    }

    return finalString;
}
