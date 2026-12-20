import type { EngineServices } from '../engine-plugins';
import { gfm } from '../plugins/gfm';
import { math } from '../plugins/math';

/** Streamlined language services for the minimal entry: GFM and KaTeX math. */
export const minimalServices = Object.freeze({ gfm, math }) satisfies EngineServices;
