import { inheritedTableList } from '../inherited-table-list.js';
import { buildProfileCommand } from '../record-profiles.js';

export const uipoliciesCmd = wrap => buildProfileCommand('uipolicies', wrap, inheritedTableList('uipolicies', 'sys_ui_policy', 'table'));
