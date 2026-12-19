import { prepareWithServices } from './prepare-core';
import { standardStandalone } from './standard-services';

export type { PreparedStandaloneDocument } from './prepare-core';
export const prepareStandaloneDocument = prepareWithServices.bind(undefined, standardStandalone);
