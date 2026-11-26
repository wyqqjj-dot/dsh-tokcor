/**
 * dsh-tokcor — host half types.
 * @module dsh-tokcor
 */
/** Stable Cordis plugin name. */
export declare const name: string;
/** Services required before this plugin activates. */
export declare const inject: string[];
/** Cordis plugin apply function. */
export declare function apply(ctx: any, rawConfig?: any, deps?: any): Promise<void>;
