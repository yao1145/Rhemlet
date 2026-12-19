import { parsePayload } from './payload-core';
import { standardStandalone } from './standard-services';

export type { MountPayloadParseResult } from './payload-core';
export function parseMountPayload(value: unknown) {
  return parsePayload(standardStandalone, value);
}
