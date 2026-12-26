import type { RhemletViewServices } from '../engine-plugins';
import { highlight } from '../plugins/highlight';
import { minimalServices } from './minimal-services';

/** View adapters for the minimal entry: KaTeX math and synchronous code highlighting. */
export const minimalViews = Object.freeze({ math: minimalServices.math, highlight }) satisfies RhemletViewServices;
