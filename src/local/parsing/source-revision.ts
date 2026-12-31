// Source headers are on disk in .reactive.md files and may be bound to a saved state's digest.
export const SOURCE_REVISION_PREFIX = /^<!--\s*(?:rhemlet|reactive-md)(?=[\s:]|-->|$)/i;
export const SOURCE_REVISION = /^<!--[ \t]*(?:rhemlet|reactive-md):[ \t]*((?:v|local-draft-)[1-9][0-9]*)(?:[ \t]+\+[ \t]+([a-z][a-z0-9-]*))?[ \t]*-->$/;
