import { inheritedTableList } from '../inherited-table-list.js';
import { buildProfileCommand } from '../record-profiles.js';

export const datapoliciesCmd = wrap => buildProfileCommand('datapolicies', wrap, inheritedTableList('datapolicies', 'sys_data_policy2', 'model_table'));
