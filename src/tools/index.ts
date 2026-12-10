import { closureTools } from './closures.js';
import { incidentTools } from './incidents.js';
import { routeTools } from './route.js';
import { signTools } from './signs.js';
import { statusTools } from './status.js';
import type { ToolModule } from './types.js';

/** Every tool module, in README order. */
export const defaultToolModules: readonly ToolModule[] = [
  routeTools,
  incidentTools,
  closureTools,
  signTools,
  statusTools,
];

export type { ToolModule } from './types.js';
