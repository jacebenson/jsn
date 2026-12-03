import { buildProfileCommand } from '../record-profiles.js';
import { catalogScriptFlags, catalogScriptHelp, createCatalogScript, updateCatalogScript } from '../catalog-scripts.js';

export const catalogscriptsCmd = wrap => buildProfileCommand('catalogscripts', wrap, {
  fieldFlags: catalogScriptFlags, createHelp: catalogScriptHelp, create: createCatalogScript, update: updateCatalogScript,
});
