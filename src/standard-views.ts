import { standardServices } from './assemblies/standard-services';
import { highlight } from './plugins/highlight';

export const standardViews = Object.freeze({ math: standardServices.math, html: standardServices.html, highlight });
