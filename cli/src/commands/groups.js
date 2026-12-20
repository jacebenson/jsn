import { formatRecordForDisplay, getStringField, interactiveList, resolveFieldsParam, assertSafeExactMatch, buildRecordPayload, FIELD_PAIR_HELP, DATE_TIME_WRITE_HELP, confirmDelete, lookaheadLimit, cutList, quoteShellArg, verifyWriteBack, reportNotPersisted } from '../helpers.js';
import { resolveRecord, resolveSysId, unwrapSysId } from '../resolve-record.js';
import { listRecords, writeZoneMeta } from '../records-engine.js';
import { detailCount } from './_detail-count.js';
import { enrichEssentialRecords } from '../essential-records.js';
import { deferredFamilyDefinition } from '../command-families.js';
import { checkWriteFields } from '../field-check.js';
import { errUsage } from '../errors.js';

const FLAGS = ['name', 'manager', 'description', 'email'];

const GROUP_CHILDREN = [
  { name: 'members', table: 'sys_user_grmember', foreignKey: 'group', orderBy: 'user.user_name', columns: ['user.user_name', 'user'] },
  { name: 'roles', table: 'sys_group_has_role', foreignKey: 'group', orderBy: 'role', columns: ['role', 'inherits'] },
];

export function groupsCmd(wrap) {
  return {
    ...deferredFamilyDefinition('groups'),
    builder: (yargs) => {
      return yargs
        .command({
          command: 'list',
          aliases: ['ls'],
          describe: 'List groups',
          builder: (y) => y
            .option('query', { type: 'string', describe: 'Encoded query (e.g. "nameLIKEincident" or "active=true")' })
            .option('columns', { alias: ['c', 'fields'], type: 'string', describe: 'Comma-separated columns (e.g. "number,short_description")' })
            .option('limit', { alias: 'l', type: 'number', default: 20, describe: 'Max records' }),
          handler: wrap(async (argv, app) => {
            const columns = argv.columns ? argv.columns.split(',') : ['name', 'manager', 'email'];
            const query = argv.query || '';

            const picked = await interactiveList({
              app, table: 'sys_user_group', singular: 'group', columns, limit: argv.limit, query, labelField: 'name',
              formatLabel: r => `${getStringField(r, 'name')} ${getStringField(r, 'manager') ? '→ ' + getStringField(r, 'manager') : ''}`,
            });
            if (picked) {
              const sysID = getStringField(picked, 'sys_id') || '';
              // The fixed pair bounds independent detail counts to two requests.
              const count = async (table) => {
                try {
                  return await detailCount(app.sdk, table, `group=${sysID}`);
                } catch (error) {
                  if (error.code === 'invalid_aggregate_count') throw error;
                  return 0; // non-critical, as with the previous Table lookup
                }
              };
              const [memberCount, roleCount] = await Promise.all([
                count('sys_user_grmember'), count('sys_group_has_role'),
              ]);

              picked._context = { instance_url: app.getEffectiveInstance(), table: 'sys_user_group' };
              return app.ok(picked, {
                summary: `Group: ${getStringField(picked, 'name')}`,
                breadcrumbs: [
                  memberCount > 0 ? { action: 'members', cmd: `jsn records list --table sys_user_grmember --query "group=${sysID}"`, description: `${memberCount} member(s)` } : null,
                  roleCount > 0 ? { action: 'roles', cmd: `jsn records list --table sys_group_has_role --query "group=${sysID}"`, description: `${roleCount} role(s)` } : null,
                ].filter(Boolean),
              });
            }

            const params = new URLSearchParams();
            params.set('sysparm_limit', String(lookaheadLimit(argv.limit)));
            params.set('sysparm_display_value', 'all');
            const fields = resolveFieldsParam(columns);
            if (fields) params.set('sysparm_fields', fields);
            if (argv.query) params.set('sysparm_query', argv.query);
            const { records, cut, more } = cutList(await listRecords(app.sdk, { table: 'sys_user_group', params }), argv.limit);
            app.ok({
              table: 'sys_user_group',
              count: records.length,
              columns,
              ...cut,
              records: fields ? records.map(r => formatRecordForDisplay(r, columns)) : records,
              context: { instance_url: app.getEffectiveInstance() },
            }, { summary: `${records.length} group(s)${more}` });
          }),
        })
        .command({
          command: 'show <name>',
          aliases: ['get'],
          describe: 'Show a group by name or sys_id, with its members and roles',
          builder: (y) => y.option('essential', { type: 'boolean', default: true, describe: 'Read the first 100 members and roles; --no-essential shows the group alone' }),
          handler: wrap(async (argv, app) => {
            const id = argv.name;
            assertSafeExactMatch(id);
            const isSysID = id.length === 32 && /^[0-9a-fA-F]+$/.test(id);
            const params = new URLSearchParams();
            params.set('sysparm_query', isSysID ? `sys_id=${id}` : `name=${id}`);
            params.set('sysparm_limit', '1');
            params.set('sysparm_display_value', 'all');
            const records = await listRecords(app.sdk, { table: 'sys_user_group', params });
            if (records.length === 0) {
              throw new Error(`Group not found: ${id}`);
            }
            if (argv.essential !== false) await enrichEssentialRecords(records[0], { sdk: app.sdk, relationships: GROUP_CHILDREN,
              profileName: app.session?.profileName, instance: app.getEffectiveInstance?.() });
            records[0]._context = { instance_url: app.getEffectiveInstance(), table: 'sys_user_group' };
            app.ok(records[0], { summary: `Group ${id}` });
          }),
        })
        .command({
          command: 'create',
          describe: 'Create a new group',
          builder: (y) => y
            .option('name', { alias: 'n', type: 'string', describe: 'Group name' })
            .option('manager', { type: 'string', describe: 'Manager name or sys_id' })
            .option('data', { type: 'string', describe: 'JSON data for additional fields' })
            .option('data-file', { type: 'string', describe: 'Read JSON payload from file' })
            .option('data-stdin', { type: 'boolean', describe: 'Read JSON payload from stdin' })
            .option('field', { alias: 'f', type: 'string', array: true, describe: FIELD_PAIR_HELP })
            .epilogue(DATE_TIME_WRITE_HELP),
          handler: wrap(async (argv, app) => {
            const recordData = buildRecordPayload(argv, { required: false });
            if (argv.name) recordData.name = argv.name;
            if (argv.manager) recordData.manager = argv.manager;
            if (!recordData.name) {
              throw new Error('name is required (use --name or --data)');
            }
            await checkWriteFields(app, 'sys_user_group', recordData, { action: 'create' });
            const record = await app.sdk.create('sys_user_group', recordData);
            const sysId = getStringField(record, 'sys_id');
            reportNotPersisted(await verifyWriteBack(app, 'sys_user_group', sysId, recordData, record), { action: 'create', table: 'sys_user_group', sysId, app });
            app.ok(record, {
              summary: `Created group ${getStringField(record, 'name')}`,
              breadcrumbs: [
                { action: 'view', cmd: `jsn groups show ${quoteShellArg(getStringField(record, 'name'))}`, description: `View the new group` },
              ],
              ...writeZoneMeta(recordData),
            });
          }),
        })
        .command({
          command: 'update <identifier>',
          describe: 'Update a group by name or sys_id',
          builder: (y) => y
            .option('name', { alias: 'n', type: 'string', describe: 'New group name' })
            .option('manager', { type: 'string', describe: 'Manager user_name or sys_id; "" clears it' })
            .option('description', { type: 'string', describe: 'Description' })
            .option('email', { type: 'string', describe: 'Group email' })
            .option('data', { type: 'string', describe: 'JSON data to update' })
            .option('data-file', { type: 'string', describe: 'Read JSON payload from file' })
            .option('data-stdin', { type: 'boolean', describe: 'Read JSON payload from stdin' })
            .option('field', { alias: 'f', type: 'string', array: true, describe: FIELD_PAIR_HELP })
            .epilogue(DATE_TIME_WRITE_HELP),
          handler: wrap(async (argv, app) => {
            const id = argv.identifier;
            assertSafeExactMatch(id);
            const recordData = buildRecordPayload(argv, { required: false });
            for (const flag of FLAGS) if (argv[flag] !== undefined) recordData[flag] = argv[flag];
            if (!Object.keys(recordData).length) throw errUsage('Nothing to update: pass --name, --manager, --description, --email, -f name=value or --data. Nothing written.');
            if (recordData.name !== undefined && !String(recordData.name).trim()) throw errUsage('--name cannot be empty; a group needs a name. Nothing written.');
            if (argv.manager) assertSafeExactMatch(argv.manager);
            const isSysID = id.length === 32 && /^[0-9a-fA-F]+$/.test(id);
            const params = new URLSearchParams();
            params.set('sysparm_query', isSysID ? `sys_id=${id}` : `name=${id}`);
            params.set('sysparm_limit', '1');
            params.set('sysparm_fields', 'sys_id');
            const records = await app.sdk.list('sys_user_group', params);
            if (records.length === 0) {
              throw new Error(`Group not found: ${id}`);
            }
            const sysID = getStringField(records[0], 'sys_id');
            // Validate the arbitrary payload before writing: an all-unknown
            // update would otherwise be a silently verified no-op.
            await checkWriteFields(app, 'sys_user_group', recordData, { action: 'update' });
            // The manager reference takes a raw sys_id; a user_name is looked up exactly and two matches are refused.
            if (argv.manager) recordData.manager = await resolveSysId(app.sdk, { table: 'sys_user', identifier: argv.manager, matchField: 'user_name', fieldOption: null, resource: 'User', partial: false });
            const updated = await app.sdk.update('sys_user_group', sysID, recordData);
            // A field write ACL skips a field and still answers 200, so the named flags must read back as written.
            const unapplied = FLAGS.filter(flag => argv[flag] !== undefined && (!updated || getStringField(updated, flag) !== String(recordData[flag])));
            if (unapplied.length) {
              process.exitCode = 1;
              return app.ok({ group: sysID, requested: recordData, record: updated, verified: false, unapplied }, {
                summary: `Update of group ${id} unconfirmed: ${unapplied.join(', ')} did not read back as written (a field write ACL can skip a field)`,
              });
            }
            app.ok(updated, {
              summary: `Updated group ${id}`,
              breadcrumbs: [
                { action: 'view', cmd: `jsn groups show ${quoteShellArg(recordData.name ?? id)}`, description: `View the updated group` },
              ],
              ...writeZoneMeta(recordData),
            });
          }),
        })
        .command({
          command: 'delete <name>',
          describe: 'Delete a group by name or sys_id',
          builder: (y) => y.option('force', { type: 'boolean', default: false, describe: 'Skip confirmation' }),
          handler: wrap(async (argv, app) => {
            const id = argv.name;
            // Names are unique on current instances, but older data can hold two; resolveRecord refuses that instead of deleting the first.
            const group = await resolveRecord(app.sdk, { table: 'sys_user_group', identifier: id, matchField: 'name', resource: 'Group', fields: ['name'], partial: false });
            const sysID = unwrapSysId(group);
            if (!sysID) throw new Error('The matched group has no readable sys_id; nothing deleted.');
            const name = getStringField(group, 'name') || id;
            await confirmDelete(app, argv, `Delete group ${name}${name === id ? '' : ` (${id})`}`, { rerun: ['groups', 'delete', id] });
            await app.sdk.delete('sys_user_group', sysID);
            app.ok({ identifier: id, message: 'Group deleted' }, {
              summary: `Deleted group ${id}`,
            });
          }),
        });
    },
    handler: () => {
      console.log('Manage ServiceNow groups from the sys_user_group table.');
      console.log('');
      console.log('Available subcommands:');
      console.log('  list                  List groups');
      console.log('  show <name or sys_id>  Show a group with its members and roles');
      console.log('  create                Create a new group');
      console.log('  update <identifier>   Update a group');
      console.log('  delete <identifier>   Delete a group');
      console.log('');
      console.log('Run "jsn groups <command> --help" for details.');
    },
  };
}
