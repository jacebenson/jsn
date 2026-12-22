import { listClassifiers } from '../../discovery-classifiers.js';
import { listCommand } from './shared.js';

export const classifiersNouns = () => [{ noun: 'classifiers', aliases: ['classifier'], describe: 'Classifiers (discovery_classy): which class a scanned device gets, and what runs next', subcommands: [
  listCommand('classifiers', 'classifier', 'List classifiers with their kind, target table, order and state', listClassifiers,
    r => `${r.name} [${r.sys_id}] ${r.kind ?? '-'} -> ${r.table ?? '-'}, order ${r.order ?? '-'}${r.active ? '' : ', inactive'}`),
] }];
