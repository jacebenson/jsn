// What every discovery noun's commands share: the list options, and the reply with its human text.
export const respond = (app, data, format, summary, breadcrumbs) => {
  Object.defineProperty(data, '_formatted', { value: format(data), enumerable: false, configurable: true });
  app.ok(data, { summary, ...(breadcrumbs?.length ? { breadcrumbs } : {}) });
};
export const more = data => data.pagination?.has_more ? `\n(more: --offset ${data.pagination.next_offset})` : '';

/** `list` for one noun: read(sdk, options) returns { records, pagination }; line(record) is its human row. */
export function listCommand(noun, what, describe, read, line, extra = y => y) {
  return { command: 'list', aliases: ['ls'], describe,
    builder: y => extra(y.option('name', { type: 'string', describe: 'Only names containing this text' }).option('query', { type: 'string', describe: 'Extra encoded query on the table' })
      .option('limit', { alias: 'l', type: 'number', default: 20, describe: 'Page size, 1 to 100' }).option('offset', { type: 'number', default: 0, describe: 'Rows to skip' })),
    handler: async (argv, app) => {
      const data = await read(app.sdk, argv);
      respond(app, data, d => `${d.records.length ? d.records.map(line).join('\n') : `No ${what}s.`}${more(d)}`,
        `${data.records.length} ${what}(s)${data.pagination.has_more ? ', more available' : ''}`,
        data.records.slice(0, 3).map(r => ({ action: 'show', cmd: `jsn discovery ${noun} show ${r.sys_id}`, description: `Show ${r.name}` })));
    } };
}

/** One line per related list: none is an answer, and a table the instance does not have is not. */
export const section = (title, rows, line) => rows === null ? `${title}: not read, the table is not on this instance`
  : rows.length ? `${title}:\n${rows.map(row => `  ${line(row)}`).join('\n')}` : `${title}: none`;
const notes = data => [...(data.truncated ? [`Cut at --limit: ${data.truncated.join(', ')}.`] : []), ...(data.missing_tables ? [`Tables not on this instance: ${data.missing_tables.join(', ')}.`] : [])];

/** `show` for one noun: read(sdk, input, options) returns the record; lines(data) is its human text, a line or section each. */
export function showCommand(noun, what, describe, read, lines, breadcrumbs = () => []) {
  return { command: 'show <identifier>', aliases: ['get'], describe,
    builder: y => y.positional('identifier', { type: 'string', describe: `Name or sys_id of the ${what}` })
      .option('limit', { alias: 'l', type: 'number', default: 10, describe: 'Most rows to read for each related list, 1 to 100' }),
    handler: async (argv, app) => {
      const data = await read(app.sdk, argv.identifier, argv);
      respond(app, data, d => [...lines(d), ...notes(d)].join('\n'), `${what} ${data.name}${data.missing_tables ? ', some related tables are not on this instance' : ''}`, breadcrumbs(data));
    } };
}
