import { deferredFamilyDefinition } from '../command-families.js';
import { buildDevCmd } from './_generic.js';
import { showChildren } from './_show-children.js';
import { getStringField } from '../helpers.js';

export const aliasesCmd = (wrap) => buildDevCmd('aliases', 'sys_alias', [],
  ['name', 'type', 'connection_type', 'sys_scope'], wrap, {
    definition: deferredFamilyDefinition('aliases'),
    singular: 'alias',
    scopeValidation: true,
    onShow: showChildren({
      key: '_connections', title: 'Connections', table: 'sys_connection', parent: 'connection_alias', orderBy: 'name', fields: 'name,active,credential',
      line: (c) => {
        const credential = getStringField(c, 'credential');
        return `${getStringField(c, 'name')}${credential ? ` → ${credential}` : ''}`;
      },
    }),
  });
