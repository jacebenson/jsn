import '@servicenow/sdk/global'
import {
  BooleanColumn,
  ChoiceColumn,
  DateColumn,
  IntegerColumn,
  ReferenceColumn,
  StringColumn,
  Table,
} from '@servicenow/sdk/core'

export const x_8821_bwt_parent = Table({
  name: 'x_8821_bwt_parent',
  label: 'Bootstrap Parent',
  display: 'note',
  dbObjectId: true,
  extensible: true,
  allowWebServiceAccess: true,
  actions: { read: true, create: false, update: true, delete: false },
  schema: {
    note: StringColumn({ label: 'Note', maxLength: 40, mandatory: true }),
    code: StringColumn({ label: 'Code', maxLength: 20, unique: true }),
    category: ChoiceColumn({
      label: 'Category',
      maxLength: 40,
      dropdown: 'dropdown_without_none',
      default: 'alpha',
      choices: {
        alpha: { label: 'Alpha', sequence: 0 },
        beta: { label: 'Beta', sequence: 1 },
      },
    }),
    owner: ReferenceColumn({ label: 'Owner', maxLength: 32, referenceTable: 'sys_user', referenceQual: 'active=true' }),
    active: BooleanColumn({ label: 'Active', maxLength: 40, default: true }),
    due_on: DateColumn({ label: 'Due On', maxLength: 40 }),
    count: IntegerColumn({ label: 'Count', maxLength: 40, default: 3 }),
  },
})

export const x_8821_bwt_child = Table({
  name: 'x_8821_bwt_child',
  label: 'Bootstrap Child',
  extends: 'x_8821_bwt_parent',
  dbObjectId: true,
  actions: { read: true, create: true, update: false, delete: false },
  schema: {
    detail: StringColumn({ label: 'Detail', maxLength: 80 }),
  },
})
