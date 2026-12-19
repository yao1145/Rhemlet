import { scanMarkdownStructure } from '../local/parsing/parser-planner';

export const planner = Object.freeze({ engine: 'planner', scan: scanMarkdownStructure });
export default planner;
