import type { EngineServices } from '../engine-plugins';
import { gfm } from '../plugins/gfm';
import { html } from '../plugins/html';
import { math } from '../plugins/math';
import { planner } from '../plugins/planner';

/** Shared language services. The view and backend entries add their own adapters. */
export const standardServices = Object.freeze({ gfm, html, math, planner }) satisfies EngineServices;
