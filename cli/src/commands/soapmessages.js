import { deferredFamilyDefinition } from '../command-families.js';
import { buildDevCmd } from './_generic.js';
import { showChildren } from './_show-children.js';
import { getStringField } from '../helpers.js';

export const soapmessagesCmd = (wrap) => buildDevCmd('soapmessages', 'sys_soap_message', [],
  ['name', 'active', 'sys_scope'], wrap, {
    definition: deferredFamilyDefinition('soapmessages'),
    singular: 'SOAP message',
    scopeValidation: true,
    onShow: showChildren({
      key: '_functions', title: 'Functions', table: 'sys_soap_message_function', parent: 'soap_message', orderBy: 'function_name', fields: 'function_name',
      line: (f) => getStringField(f, 'function_name'),
    }),
  });
