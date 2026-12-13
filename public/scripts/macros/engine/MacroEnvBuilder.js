import { name1, name2, characters, getCharacterCardFieldsLazy, getGeneratingModel } from '../../../script.js';
import { groups, selected_group } from '../../../scripts/group-chats.js';
import { logMacroGeneralError } from './MacroDiagnostics.js';
import { getStringHash } from '/scripts/utils.js';
/**
 * MacroEnvBuilder is responsible for constructing the MacroEnv object
 * that is passed to macro handlers.
 *
 * It does **not** depend on the legacy regex macro system. Instead, it
 * works from the same raw inputs that substituteParams receives plus a
 * small bundle of global helpers, so it can eventually replace the
 * environment-building block in substituteParams.
 */

/** @typedef {import('./MacroEnv.types.js').MacroEnv} MacroEnv */

/**
 * @typedef {Object} MacroEnvRawContext
 * @property {string} content
 * @property {string|null} [name1Override]
 * @property {string|null} [name2Override]
 * @property {string|null} [original]
 * @property {string|null} [groupOverride]
 * @property {boolean} [replaceCharacterCard]
 * @property {Record<string, import('./MacroEnv.types.js').DynamicMacroValue>|null} [dynamicMacros]
 * @property {(value: string) => string} [postProcessFn]
 */

/**
 * @typedef {(env: MacroEnv, ctx: MacroEnvRawContext) => void} MacroEnvProvider
 */

/**
 * @enum {number} Exposed ordering buckets for providers. Callers can use envBuilder.providerOrder.* when registering providers.
 */
export const env_provider_order = {
    EARLIEST: 0,
    EARLY: 10,
    NORMAL: 50,
    LATE: 90,
    LATEST: 100,
};

/** @type {MacroEnvBuilder} */
let instance;
export { instance as MacroEnvBuilder };

/**
 * Shared identity post-processor to avoid per-call closure allocations.
 *
 * @param {string} x
 * @returns {string}
 */
const identityPostProcess = (x) => x;

/**
 * Creates a lazy character environment object whose own enumerable keys mirror
 * the character card fields, deferring getCharacterCardFieldsLazy() until any
 * field is actually accessed.
 *
 * @returns {import('./MacroEnv.types.js').MacroEnvCharacter}
 */
function createLazyCharacterEnv() {
    let fields;
    const getFields = () => {
        if (fields === undefined) {
            fields = getCharacterCardFieldsLazy();
        }
        return fields;
    };

    return {
        get charPrompt() { return getFields()?.system || ''; },
        get charInstruction() { return getFields()?.jailbreak || ''; },
        get description() { return getFields()?.description || ''; },
        get personality() { return getFields()?.personality || ''; },
        get scenario() { return getFields()?.scenario || ''; },
        get persona() { return getFields()?.persona || ''; },
        get mesExamplesRaw() { return getFields()?.mesExamples || ''; },
        get version() { return getFields()?.version || ''; },
        get charDepthPrompt() { return getFields()?.charDepthPrompt || ''; },
        get creatorNotes() { return getFields()?.creatorNotes || ''; },
        get firstMessage() { return getFields()?.firstMessage || ''; },
        get alternateGreetings() {
            const value = getFields()?.alternateGreetings;
            return Array.isArray(value) ? value : [];
        },
    };
}

class MacroEnvBuilder {
    /** @type {MacroEnvBuilder} */ static #instance;
    /** @type {MacroEnvBuilder} */ static get instance() { return MacroEnvBuilder.#instance ?? (MacroEnvBuilder.#instance = new MacroEnvBuilder()); }

    /** @type {{ fn: MacroEnvProvider, order: env_provider_order }[]} */
    #providers;

    constructor() {
        this.#providers = [];
    }

    /**
     * Registers a provider that can augment the MacroEnv with additional
     * data (for extensions, extra context, etc.).
     *
     * Should be called once during initialization.
     *
     * @param {MacroEnvProvider} provider
     * @param {env_provider_order} [order=env_provider_order.NORMAL]
     * @returns {void}
     */
    registerProvider(provider, order = env_provider_order.NORMAL) {
        if (typeof provider !== 'function') throw new Error('Provider must be a function');
        this.#providers.push({ fn: provider, order });
        this.#providers.sort((a, b) => a.order - b.order);
    }

    /**
     * Builds a MacroEnv from the raw arguments that are conceptually the
     * same as substituteParams receives, plus a bundle of global helpers.
     *
     * @param {MacroEnvRawContext} ctx
     * @returns {MacroEnv}
     */
    buildFromRawEnv(ctx) {
        const userName = ctx.name1Override ?? name1 ?? '';
        const charName = ctx.name2Override ?? name2 ?? '';

        let contentHashComputed = false;
        let contentHashValue = 0;

        let groupComputed = false;
        let groupValue = '';
        let groupNotMutedComputed = false;
        let groupNotMutedValue = '';
        let notCharComputed = false;
        let notCharValue = '';

        let modelComputed = false;
        /** @type {string} */
        let modelValue = '';

        /** @type {MacroEnv} */
        const env = {
            content: ctx.content,
            get contentHash() {
                if (!contentHashComputed) {
                    contentHashValue = getStringHash(ctx.content);
                    contentHashComputed = true;
                }
                return contentHashValue;
            },
            set contentHash(value) {
                contentHashValue = value;
                contentHashComputed = true;
            },
            names: {
                user: userName,
                char: charName,
                get group() {
                    if (!groupComputed) {
                        groupValue = getGroupValue(ctx, { currentChar: charName, includeMuted: true });
                        groupComputed = true;
                    }
                    return groupValue;
                },
                set group(value) {
                    groupValue = value;
                    groupComputed = true;
                },
                get groupNotMuted() {
                    if (!groupNotMutedComputed) {
                        groupNotMutedValue = getGroupValue(ctx, { currentChar: charName, includeMuted: false });
                        groupNotMutedComputed = true;
                    }
                    return groupNotMutedValue;
                },
                set groupNotMuted(value) {
                    groupNotMutedValue = value;
                    groupNotMutedComputed = true;
                },
                get notChar() {
                    if (!notCharComputed) {
                        notCharValue = getGroupValue(ctx, { currentChar: charName, filterOutChar: true, includeUser: userName });
                        notCharComputed = true;
                    }
                    return notCharValue;
                },
                set notChar(value) {
                    notCharValue = value;
                    notCharComputed = true;
                },
            },
            character: ctx.replaceCharacterCard ? createLazyCharacterEnv() : {},
            system: {
                get model() {
                    if (!modelComputed) {
                        modelValue = getGeneratingModel();
                        modelComputed = true;
                    }
                    return modelValue;
                },
                set model(value) {
                    modelValue = value;
                    modelComputed = true;
                },
            },
            functions: { postProcess: typeof ctx.postProcessFn === 'function' ? ctx.postProcessFn : identityPostProcess },
            dynamicMacros: {},
            extra: {},
        };

        // Functions
        // original (one-shot) and arbitrary additional values
        if (typeof ctx.original === 'string') {
            let originalSubstituted = false;
            env.functions.original = () => {
                if (originalSubstituted) return '';
                originalSubstituted = true;
                return ctx.original;
            };
        }

        // Dynamic, per-call macros that should be visible only for this evaluation run.
        // Keys are normalized to lowercase for case-insensitive matching.
        if (ctx.dynamicMacros && typeof ctx.dynamicMacros === 'object') {
            for (const [key, value] of Object.entries(ctx.dynamicMacros)) {
                env.dynamicMacros[key.toLowerCase()] = value;
            }
        }

        // Let providers augment the env, if any are registered. Providers are kept pre-sorted by order.
        for (let i = 0; i < this.#providers.length; i++) {
            try {
                this.#providers[i].fn(env, ctx);
            } catch (e) {
                // Provider errors should not break macro evaluation
                logMacroGeneralError({ message: 'MacroEnvBuilder: Provider error', error: e });
            }
        }

        return env;
    }
}

instance = MacroEnvBuilder.instance;

/**
 * @param {MacroEnvRawContext} ctx
 * @param {Object} options
 * @param {string} [options.currentChar=null]
 * @param {boolean} [options.includeMuted=false]
 * @param {boolean} [options.filterOutChar=false]
 * @param {string|null} [options.includeUser=null]
 * @returns {string}
 */
function getGroupValue(ctx, { currentChar = null, includeMuted = false, filterOutChar = false, includeUser = null }) {
    if (typeof ctx.groupOverride === 'string') {
        return ctx.groupOverride;
    }

    if (!selected_group) return filterOutChar ? (includeUser || '') : (currentChar ?? '');

    const groupEntry = Array.isArray(groups) ? groups.find(x => x && x.id === selected_group) : null;
    const members = /** @type {string[]} */ (groupEntry?.members ?? []);
    const disabledMembers = /** @type {string[]} */ (groupEntry?.disabled_members ?? []);

    const names = Array.isArray(members)
        ? members
            .filter(((id) => includeMuted ? true : !disabledMembers.includes(id)))
            .map(m => Array.isArray(characters) ? characters.find(c => c && c.avatar === m) : null)
            .filter(c => !!c && typeof c.name === 'string')
            .filter(c => !filterOutChar || c.name !== currentChar)
            .map(c => c.name)
            .join(', ')
        : '';

    return names;
}
