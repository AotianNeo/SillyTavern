import { MacroParser } from './MacroParser.js';
import { MacroCstWalker } from './MacroCstWalker.js';
import { MacroRegistry, MacroValueType } from './MacroRegistry.js';
import { logMacroGeneralError, logMacroInternalError, logMacroRuntimeWarning, logMacroSyntaxWarning } from './MacroDiagnostics.js';
import { ELSE_MARKER } from '../definitions/core-macros.js';

/** @typedef {import('./MacroCstWalker.js').MacroCall} MacroCall */
/** @typedef {import('./MacroEnv.types.js').MacroEnv} MacroEnv */
/** @typedef {import('./MacroRegistry.js').MacroDefinitionOptions} MacroDefinitionOptions */
/** @typedef {import('./MacroRegistry.js').MacroDefinition} MacroDefinition */

/**
 * A processor function that transforms text before or after macro evaluation.
 *
 * @callback MacroProcessor
 * @param {string} text - The text to process.
 * @param {MacroEnv} env - The macro environment.
 * @returns {string} The processed text.
 */

/**
 * Matches legacy angle-bracket macros handled by the core:legacy-markers pre-processor.
 * Non-global so `.test()` is stateless and safe for fast-path checks.
 */
const LEGACY_ANGLE_TAG_RE = /<(?:USER|BOT|CHAR|GROUP|CHARIFNOTGROUP)>/i;

/**
 * Creates a shallow frozen copy of env while preserving lazy property getters
 * (such as env.contentHash) without triggering them prematurely.
 *
 * @param {MacroEnv} env
 * @returns {Readonly<MacroEnv>}
 */
function freezeEnvPreservingGetters(env) {
    if (!env || typeof env !== 'object') {
        return /** @type {Readonly<MacroEnv>} */ (Object.freeze({}));
    }

    const copy = {};
    const descriptors = Object.getOwnPropertyDescriptors(env);
    for (const key of Object.keys(descriptors)) {
        const desc = descriptors[key];
        if (!desc.enumerable) continue;
        if (desc.get) {
            Object.defineProperty(copy, key, {
                get: desc.get,
                enumerable: true,
                configurable: false,
            });
        } else {
            Object.defineProperty(copy, key, {
                value: desc.value,
                writable: false,
                enumerable: true,
                configurable: false,
            });
        }
    }

    return /** @type {Readonly<MacroEnv>} */ (Object.freeze(copy));
}

/**
 * @typedef {Object} RegisteredProcessor
 * @property {MacroProcessor} handler - The processor function.
 * @property {number} priority - Execution priority (lower = earlier).
 * @property {string} source - Identifier for debugging/tracking.
 * @property {boolean} [isCore] - Whether this processor is a built-in core processor.
 */

/**
 * The singleton instance of the MacroEngine.
 *
 * @type {MacroEngine}
 */
let instance;
export { instance as MacroEngine };

class MacroEngine {
    /** @type {MacroEngine} */ static #instance;
    /** @type {MacroEngine} */ static get instance() { return MacroEngine.#instance ?? (MacroEngine.#instance = new MacroEngine()); }

    /** @type {RegisteredProcessor[]} */
    #preProcessors = [];
    /** @type {RegisteredProcessor[]} */
    #postProcessors = [];
    /** @type {boolean} */
    #isRegisteringCore = false;
    /** @type {boolean} */
    #hasCustomProcessors = false;
    /** @type {(call: MacroCall) => string} */
    #boundResolveMacro;
    /** @type {(content: string, options?: { trimIndent?: boolean }) => string} */
    #boundTrimScopedContent;

    constructor() {
        this.#boundResolveMacro = this.#resolveMacro.bind(this);
        this.#boundTrimScopedContent = this.trimScopedContent.bind(this);
        this.#isRegisteringCore = true;
        this.#registerCorePreProcessors();
        this.#registerCorePostProcessors();
        this.#isRegisteringCore = false;
    }

    /**
     * Recomputes whether any non-core custom pre/post processor is registered.
     */
    #updateHasCustomProcessors() {
        this.#hasCustomProcessors = this.#preProcessors.some(p => !p.isCore) || this.#postProcessors.some(p => !p.isCore);
    }

    /**
     * Registers a pre-processor to run before macro evaluation.
     *
     * @param {MacroProcessor} handler - The processor function.
     * @param {Object} [options] - Configuration options.
     * @param {number} [options.priority=100] - Execution priority (lower = earlier).
     * @param {string} [options.source='unknown'] - Identifier for debugging.
     */
    addPreProcessor(handler, { priority = 100, source = 'unknown' } = {}) {
        const isCore = this.#isRegisteringCore;
        this.#preProcessors.push({ handler, priority, source, isCore });
        this.#preProcessors.sort((a, b) => a.priority - b.priority);
        if (!isCore) {
            this.#hasCustomProcessors = true;
        }
    }

    /**
     * Removes a previously registered pre-processor.
     *
     * @param {MacroProcessor} handler - The processor function to remove.
     * @returns {boolean} True if the processor was found and removed.
     */
    removePreProcessor(handler) {
        const index = this.#preProcessors.findIndex(p => p.handler === handler);
        if (index !== -1) {
            this.#preProcessors.splice(index, 1);
            this.#updateHasCustomProcessors();
            return true;
        }
        return false;
    }

    /**
     * Registers a post-processor to run after macro evaluation.
     *
     * @param {MacroProcessor} handler - The processor function.
     * @param {Object} [options] - Configuration options.
     * @param {number} [options.priority=100] - Execution priority (lower = earlier).
     * @param {string} [options.source='unknown'] - Identifier for debugging.
     */
    addPostProcessor(handler, { priority = 100, source = 'unknown' } = {}) {
        const isCore = this.#isRegisteringCore;
        this.#postProcessors.push({ handler, priority, source, isCore });
        this.#postProcessors.sort((a, b) => a.priority - b.priority);
        if (!isCore) {
            this.#hasCustomProcessors = true;
        }
    }

    /**
     * Removes a previously registered post-processor.
     *
     * @param {MacroProcessor} handler - The processor function to remove.
     * @returns {boolean} True if the processor was found and removed.
     */
    removePostProcessor(handler) {
        const index = this.#postProcessors.findIndex(p => p.handler === handler);
        if (index !== -1) {
            this.#postProcessors.splice(index, 1);
            this.#updateHasCustomProcessors();
            return true;
        }
        return false;
    }

    /**
     * Checks whether an input string can safely bypass full macro evaluation.
     * Returns true only when no custom pre/post processors are registered and the input
     * contains no macro syntax, escaped braces, legacy angle-bracket tags, or internal markers.
     *
     * @param {string} input - The input string to check.
     * @returns {boolean} True if input is guaranteed to pass through evaluation unchanged.
     */
    canBypass(input) {
        if (typeof input !== 'string' || this.#hasCustomProcessors) {
            return false;
        }
        if (input.includes('{{')) {
            return false;
        }
        if (input.includes('\\') && (input.includes('\\{') || input.includes('\\}'))) {
            return false;
        }
        if (input.includes('<') && LEGACY_ANGLE_TAG_RE.test(input)) {
            return false;
        }
        if (input.includes(ELSE_MARKER)) {
            return false;
        }
        return true;
    }

    /**
     * Evaluates a string containing macros and resolves them.
     *
     * @param {string} input - The input string to evaluate.
     * @param {MacroEnv} env - The environment to pass to the macro handler.
     * @param {Object} [options={}] - Optional evaluation settings.
     * @param {number} [options.contextOffset=0] - Base offset from the original top-level document.
     *        Used when evaluating nested content (via resolve() in handlers) to preserve global
     *        positioning for macros like {{pick}} that seed on position.
     * @returns {string} The resolved string.
     */
    evaluate(input, env, { contextOffset = 0 } = {}) {
        if (!input) {
            return '';
        }
        if (this.canBypass(input)) {
            return input;
        }
        const safeEnv = freezeEnvPreservingGetters(env);

        const preProcessed = this.#runPreProcessors(input, safeEnv);

        const { cst, lexingErrors, parserErrors } = MacroParser.parseDocument(preProcessed);

        // For now, we log and still try to process what we can.
        if (lexingErrors && lexingErrors.length > 0) {
            logMacroSyntaxWarning({ phase: 'lexing', input, errors: lexingErrors });
        }
        if (parserErrors && parserErrors.length > 0) {
            logMacroSyntaxWarning({ phase: 'parsing', input, errors: parserErrors });
        }

        // If the parser did not produce a valid CST, fall back to the original input.
        if (!cst || typeof cst !== 'object' || !cst.children) {
            logMacroGeneralError({ message: 'Macro parser produced an invalid CST. Returning original input.', error: { input, lexingErrors, parserErrors } });
            return input;
        }

        let evaluated;
        try {
            evaluated = MacroCstWalker.evaluateDocument({
                text: preProcessed,
                contextOffset,
                cst,
                env: safeEnv,
                resolveMacro: this.#boundResolveMacro,
                trimContent: this.#boundTrimScopedContent,
            });
        } catch (error) {
            logMacroGeneralError({ message: 'Macro evaluation failed. Returning original input.', error: { input, error } });
            return input;
        }

        const result = this.#runPostProcessors(evaluated, safeEnv);

        return result;
    }

    /**
     * Resolves a macro call.
     *
     * @param {MacroCall} call - The macro call to resolve.
     * @returns {string} The resolved macro.
     */
    #resolveMacro(call) {
        const { name, env } = call;

        const raw = `{{${call.rawInner}}}`;
        if (!name) return raw;

        // First check if this is a dynamic macro to use. If so, we will create a temporary macro definition for it and use that over any registered macro.
        // Dynamic macro keys are normalized to lowercase for case-insensitive matching.
        /** @type {MacroDefinition|null} */
        let defOverride = null;
        const nameLower = name.toLowerCase();
        if (Object.hasOwn(env.dynamicMacros, nameLower)) {
            const impl = env.dynamicMacros[nameLower];

            // Dynamic macros support three formats:
            // 1. string - direct value, no args allowed
            // 2. function - handler function, no args allowed (legacy behavior)
            // 3. MacroDefinitionOptions object - full definition with handler, args, type validation, etc.

            // Check if this looks like a MacroDefinitionOptions object (has handler property)
            const looksLikeOptions = impl && typeof impl === 'object' &&
                'handler' in impl && typeof impl.handler === 'function';

            if (looksLikeOptions) {
                // Case 3: MacroDefinitionOptions - use the full definition builder
                try {
                    const options = /** @type {MacroDefinitionOptions} */ (impl);
                    defOverride = MacroRegistry.buildMacroDefFromOptions(name, options);
                } catch (error) {
                    // If building fails, log warning and fall through to check registered macros
                    logMacroRuntimeWarning({ message: `Dynamic macro "${name}" has invalid options: ${error.message}`, call });
                }
            } else if (['string', 'number', 'boolean', 'function'].includes((typeof impl))) {
                // Case 1 & 2: string or handler function
                if (['number', 'boolean'].includes(typeof impl)) {
                    logMacroRuntimeWarning({ message: `Dynamic macro "${name}" uses unsupported number/boolean format.`, call });
                }
                defOverride = MacroRegistry.buildMacroDefFromOptions(name, {
                    handler: typeof impl === 'function' ? impl : () => String(impl ?? ''),
                    category: 'dynamic',
                    description: 'Dynamic macro',
                    returnType: MacroValueType.STRING,
                });
            } else {
                logMacroRuntimeWarning({ message: `Dynamic macro "${name}" is not defined correctly (must be string, a handler function, or a macro def options object with handler property).`, call });
            }
        }

        // If not, check if the macro exists and is registered
        if (!defOverride && !MacroRegistry.hasMacro(name)) {
            return raw; // Unknown macro: keep macro syntax, but nested macros inside rawInner are already resolved.
        }

        try {
            const result = MacroRegistry.executeMacro(call, { defOverride });

            try {
                return call.env.functions.postProcess(result);
            } catch (error) {
                logMacroInternalError({ message: `Macro "${name}" postProcess function failed.`, call, error });
                return result;
            }
        } catch (error) {
            const isRuntimeError = !!(error && (error.name === 'MacroRuntimeError' || error.isMacroRuntimeError));
            if (isRuntimeError) {
                logMacroRuntimeWarning({ message: (error.message || `Macro "${name}" execution failed.`), call, error });
            } else {
                logMacroInternalError({ message: `Macro "${name}" internal execution error.`, call, error });
            }
            return raw;
        }
    }

    /**
     * Runs pre-processors on the input text, before the engine processes the input.
     *
     * @param {string} text - The input text to process.
     * @param {MacroEnv} env - The environment to pass to the macro handler.
     * @returns {string} The processed text.
     */
    #runPreProcessors(text, env) {
        let result = text;
        for (const { handler } of this.#preProcessors) {
            result = handler(result, env);
        }
        return result;
    }

    /**
     * Runs post-processors on the input text, after the engine finished processing the input.
     *
     * @param {string} text - The input text to process.
     * @param {MacroEnv} env - The environment to pass to the macro handler.
     * @returns {string} The processed text.
     */
    #runPostProcessors(text, env) {
        let result = text;
        for (const { handler } of this.#postProcessors) {
            result = handler(result, env);
        }
        return result;
    }

    /**
     * Registers the core pre/post processors that handle legacy syntax and cleanup.
     */
    #registerCorePreProcessors() {
        // Pre-processors (priority 0-50 reserved for core)

        // This legacy macro will not be supported by the new macro parser, but rather regex-replaced beforehand
        // {{time_UTC-10}}   =>   {{time::UTC-10}}
        this.addPreProcessor(
            text => text.includes('{{')
                ? text.replace(/{{time_(UTC[+-]\d+)}}/gi, (_match, utcOffset) => `{{time::${utcOffset}}}`)
                : text,
            { priority: 10, source: 'core:legacy-time-syntax' },
        );

        // Legacy non-curly markers like <USER>, <BOT>, <GROUP>, etc.
        // These are rewritten into their equivalent macro forms so they go through the normal engine pipeline.
        this.addPreProcessor(
            text => text.includes('<')
                ? text
                    .replace(/<USER>/gi, '{{user}}')
                    .replace(/<BOT>/gi, '{{char}}')
                    .replace(/<CHAR>/gi, '{{char}}')
                    .replace(/<GROUP>/gi, '{{group}}')
                    .replace(/<CHARIFNOTGROUP>/gi, '{{charIfNotGroup}}')
                : text,
            { priority: 20, source: 'core:legacy-markers' },
        );
    }

    /**
     * Registers the core post-processors that handle legacy syntax and cleanup.
     */
    #registerCorePostProcessors() {
        // Post-processors (priority 0-50 reserved for core)

        // Unescape braces: \{ → { and \} → }
        // Since \{\{ doesn't match {{ (MacroStart), it passes through as plain text.
        // We only need to remove the backslashes in post-processing.
        this.addPostProcessor(
            text => text.includes('\\') ? text.replace(/\\([{}])/g, '$1') : text,
            { priority: 10, source: 'core:unescape-braces' },
        );

        // The original trim macro is reaching over the boundaries of the defined macro. This is not something the engine supports.
        // To treat {{trim}} as it was before, we won't process it by the engine itself,
        // but doing a regex replace on {{trim}} and the surrounding area, after all other macros have been processed.
        this.addPostProcessor(
            text => text.includes('{{') ? text.replace(/(?:\r?\n)*{{trim}}(?:\r?\n)*/gi, '') : text,
            { priority: 20, source: 'core:legacy-trim' },
        );

        // Remove any wrongly placed leftover ELSE_MARKER that might have been inserted during processing
        this.addPostProcessor(
            text => text.includes(ELSE_MARKER) ? text.replaceAll(ELSE_MARKER, '') : text,
            { priority: 30, source: 'core:cleanup-else-marker' },
        );
    }

    /**
    * Normalizes macro results into a string.
    * This mirrors the behavior of the legacy macro system in a simplified way.
    *
    * @param {any} value
    * @returns {string}
    */
    normalizeMacroResult(value) {
        if (value === null || value === undefined) {
            return '';
        }
        if (value instanceof Date) {
            return value.toISOString();
        }
        if (typeof value === 'object' || Array.isArray(value)) {
            try {
                return JSON.stringify(value);
            } catch (_error) {
                return String(value);
            }
        }

        return String(value);
    }

    /**
     * Trims scoped content with optional indentation dedent.
     *
     * When trimIndent is true (default), this function:
     * 1. Trims leading and trailing whitespace (like String.trim())
     * 2. Finds the indentation of the first non-empty line
     * 3. Removes that amount of leading whitespace from all subsequent lines
     *
     * This allows neatly formatted scoped macros like:
     * ```
     * {{if condition}}
     *   # Heading
     *   Content here
     * {{/if}}
     * ```
     * To produce "# Heading\nContent here" instead of "# Heading\n  Content here"
     *
     * @param {string} content - The content to trim
     * @param {Object} options - Configuration options
     * @param {boolean} [options.trimIndent=true] - Whether to also dedent consistent indentation
     * @returns {string} The trimmed content
     */
    trimScopedContent(content, { trimIndent = true } = {}) {
        if (!content) return '';

        // If not dedenting, just do a basic trim
        if (!trimIndent) {
            return content.trim();
        }

        // Split into lines BEFORE trimming to preserve indentation info
        const lines = content.split('\n');

        // Find the first non-empty line (has non-whitespace characters)
        let baseIndent = 0;
        for (const line of lines) {
            if (line.trim() !== '') {
                // Found first non-empty line - get its indentation
                const match = line.match(/^[ \t]*/);
                baseIndent = match ? match[0].length : 0;
                break;
            }
        }

        // If no indentation to remove, just trim and return
        if (baseIndent === 0) {
            return content.trim();
        }

        // Remove the base indentation from ALL lines
        const dedentedLines = lines.map(line => {
            // Only remove indentation if the line has enough leading whitespace
            const match = line.match(/^[ \t]*/);
            const lineIndent = match ? match[0].length : 0;
            if (lineIndent >= baseIndent) {
                return line.slice(baseIndent);
            }
            // Line has less indentation than base - just trim its leading whitespace
            return line.trimStart();
        });

        // Join and trim the final result
        return dedentedLines.join('\n').trim();
    }
}

instance = MacroEngine.instance;
