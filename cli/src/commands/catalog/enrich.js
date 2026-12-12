// Catalog item enrichment — one place that reads a catalog item and shapes it
// for output. `catalogitems show` owns the user-facing view (and the
// describe/inputs aliases); `catalogitems order` reuses the same request-side
// read, so both agree on what a question is.
//
// The Service Catalog API is the authority for a requester: it answers with the
// item this account can actually order and the questions a submission must
// answer. The Table API definition is only an admin/definition fallback when the
// requester API cannot answer for a non-denial reason; a 401/403 from the
// requester API is reported and never bypassed through the Table API.
//
// When the catalog API answers, its questions are kept with their provider
// metadata (id, order, default, help text, choices, reference guidance) and
// their container nesting. Layout entries draw the form; they are never
// reported as answerable questions, but their children are still walked, even
// when the layout parent is inactive (a live "Optional Software" container is
// inactive while its checkbox children are active).

import { getStringField } from '../../helpers.js';
import { resolveRecord, unwrapSysId } from '../../resolve-record.js';
import { AppError, CodeAmbiguous, CodeAPI, CodeNotFound, errUsage } from '../../errors.js';

export const CATALOG_API = '/api/sn_sc/servicecatalog/items';

// Layout entries draw the form; they are not values a caller can send.
// Codes are item_option_new.type on a live instance (11 label, 14 macro,
// 17 macro with label, 19/20/24 containers, 23 html, 32 rich text label).
export const LAYOUT_CODES = new Set([11, 14, 17, 19, 20, 23, 24, 32]);
const LAYOUT_TYPES = new Set([
  'container_start', 'container_end', 'container_split', 'checkbox_container', 'radio_container',
  'label', 'rich_text_label', 'html', 'break', 'formatter',
  'macro', 'macro_with_abel', 'ui_macro',
]);
// "Requested for" (type 31) is mandatory in the API payload but is not a value
// the caller builds: the instance fills it from the session and --requested-for
// overrides it. It is reported separately so it never blocks an order.
export const REQUESTED_FOR = 31;
// item_option_new.type code → the same friendly word the catalog API uses, so
// the definition fallback and the API payload render identically. Codes taken
// from this instance's type choices; unknown codes fall back to null.
export const TYPE_NAMES = {
  1: 'yes_no', 2: 'multi_line_text', 3: 'multiple_choice', 4: 'numeric_scale',
  5: 'select_box', 6: 'single_line_text', 7: 'check_box', 8: 'reference',
  9: 'date', 10: 'date_time', 11: 'label', 14: 'macro', 16: 'wide_single_line_text',
  17: 'macro_with_abel', 18: 'lookup_select_box', 19: 'container_start',
  20: 'container_end', 21: 'list_collector', 23: 'html', 24: 'container_split',
  25: 'masked', 26: 'email', 28: 'ip', 29: 'duration', 31: 'requested_for',
  32: 'rich_text_label', 33: 'attachment', 40: 'table_name',
};

const SYS_ID = /^[a-f0-9]{32}$/i;
const object = v => v && typeof v === 'object' && !Array.isArray(v);

/** Raw value of a field: list rows come back as {value, display_value}. */
function rawValue(row, field) {
  const v = row?.[field];
  return v && typeof v === 'object' ? v.value : v;
}

export const isInstanceSupplied = v => v?.friendly_type === 'requested_for' || Number(v?.type) === REQUESTED_FOR;

function numberValue(v) {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function booleanValue(v) {
  return v === true || v === 'true';
}

function firstString(...values) {
  for (const value of values) if (typeof value === 'string' && value !== '') return value;
  return '';
}

/** One provider choice, keeping the submitted value distinct from its label. */
function choiceFromApi(entry, index) {
  if (!object(entry)) return null;
  const value = entry.value === undefined || entry.value === null ? '' : String(entry.value);
  return {
    value,
    label: firstString(entry.label, entry.text, typeof entry.display_value === 'string' ? entry.display_value : '', value),
    index: Number.isFinite(Number(entry.index)) ? Number(entry.index) : index,
  };
}

function isLayoutEntry(entry, friendly) {
  return LAYOUT_TYPES.has(friendly) || LAYOUT_CODES.has(numberValue(entry?.type));
}

/** Provider labels can be strings or objects such as {sys_id, title}. */
function catalogText(value) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  if (object(value)) return firstString(value.title, value.display_value, value.name, value.value, value.sys_id);
  return String(value);
}

/** Answerable provider question, with the metadata callers need to answer it. */
function questionFromApi(entry, group = null) {
  const name = typeof entry.name === 'string' ? entry.name : '';
  const choices = Array.isArray(entry.choices) ? entry.choices.map(choiceFromApi).filter(Boolean) : [];
  const reference = firstString(entry.reference, entry.reference_table, entry.ref_table);
  const referenceQualifier = firstString(entry.reference_qualifier, entry.reference_qual, entry.dynamic_ref_qual);
  const attributes = firstString(entry.attributes);
  return {
    name,
    label: firstString(entry.label, entry.question_text, name),
    type: numberValue(entry.type),
    friendly_type: firstString(entry.friendly_type) || null,
    mandatory: booleanValue(entry.mandatory),
    instance_supplied: isInstanceSupplied(entry),
    active: entry.active === undefined ? null : booleanValue(entry.active),
    read_only: booleanValue(entry.read_only),
    order: numberValue(entry.order),
    default_value: entry.value === undefined ? null : entry.value,
    display_value: entry.displayvalue === undefined ? null : entry.displayvalue,
    ...(firstString(entry.help_text) ? { help_text: firstString(entry.help_text) } : {}),
    ...(numberValue(entry.max_length) ? { max_length: numberValue(entry.max_length) } : {}),
    ...(firstString(entry.id) ? { id: firstString(entry.id) } : {}),
    ...(reference ? { reference } : {}),
    ...(referenceQualifier ? { reference_qualifier: referenceQualifier } : {}),
    ...(attributes ? { attributes } : {}),
    ...(group ? { group } : {}),
    ...(choices.length ? { choices } : {}),
  };
}

/**
 * Flatten a catalog API `variables` tree into the questions a caller can
 * answer. Containers are walked for their children; every other layout entry
 * is dropped. A name is reported once — the API can repeat a variable inside a
 * container. `group` is the nearest layout/container name, so callers can still
 * see variable-set nesting without treating the container as an answer.
 */
export function shapeVariables(list, out = [], seen = new Set(), group = null) {
  if (!Array.isArray(list)) return out;
  for (const entry of list) {
    if (!object(entry)) continue;
    const friendly = typeof entry.friendly_type === 'string' ? entry.friendly_type : '';
    const name = typeof entry.name === 'string' ? entry.name : '';
    const layout = isLayoutEntry(entry, friendly);
    const nextGroup = layout ? (name || group) : group;
    if (!layout && name && !seen.has(name)) {
      seen.add(name);
      out.push(questionFromApi(entry, group));
    }
    if (Array.isArray(entry.children)) shapeVariables(entry.children, out, seen, nextGroup);
  }
  return out;
}

/**
 * Nested provider tree, including layout nodes, for `show`'s variable_tree.
 * It preserves container children even when the container itself is inactive or
 * not answerable.
 */
export function shapeVariableTree(list, group = null) {
  if (!Array.isArray(list)) return [];
  return list.filter(object).map(entry => {
    const friendly = typeof entry.friendly_type === 'string' ? entry.friendly_type : '';
    const name = typeof entry.name === 'string' ? entry.name : '';
    const layout = isLayoutEntry(entry, friendly);
    const children = Array.isArray(entry.children) ? shapeVariableTree(entry.children, layout ? (name || group) : group) : [];
    return {
      name,
      label: firstString(entry.label, entry.question_text, name),
      type: numberValue(entry.type),
      friendly_type: friendly || null,
      layout,
      ...(firstString(entry.containerType) ? { container_type: firstString(entry.containerType) } : {}),
      active: entry.active === undefined ? null : booleanValue(entry.active),
      order: numberValue(entry.order),
      ...(layout ? {} : questionFromApi(entry, group)),
      ...(children.length ? { children } : {}),
    };
  });
}

/** Shape one item_option_new row into the same question shape. */
function questionFromRow(row) {
  const code = numberValue(rawValue(row, 'type'));
  const name = getStringField(row, 'name');
  if (!name || LAYOUT_CODES.has(code)) return null;
  return {
    name,
    label: getStringField(row, 'question_text') || name,
    type: Number.isFinite(code) ? code : null,
    friendly_type: TYPE_NAMES[code] ?? null,
    mandatory: String(rawValue(row, 'mandatory')) === 'true',
    instance_supplied: code === REQUESTED_FOR,
    active: String(rawValue(row, 'active')) === 'true',
    read_only: false,
    order: numberValue(rawValue(row, 'order')),
    default_value: null,
    display_value: null,
  };
}

/** Required / instance-supplied names for a question list. */
export function requestDetails(variables) {
  return {
    required: variables.filter(v => v.mandatory && !v.instance_supplied).map(v => v.name),
    instanceSupplied: variables.filter(v => v.instance_supplied).map(v => v.name),
  };
}

/** Read the item from the catalog API. Throws when the instance refuses. */
export async function readCatalogApiItem(sdk, sysID) {
  const response = await sdk.request(`${sdk.baseURL}${CATALOG_API}/${sysID}`, { method: 'GET' });
  if (!object(response?.result) || response.result.sys_id !== sysID) {
    const error = new Error('Catalog API returned no readable item with the requested identity.');
    error.code = CodeAPI;
    throw error;
  }
  return response.result;
}

/** Find requestable items by text. The result is a list, not an item detail. */
export async function searchCatalogApiItems(sdk, text, limit = 100) {
  const params = new URLSearchParams({ sysparm_text: text, sysparm_limit: String(limit) });
  const response = await sdk.request(`${sdk.baseURL}${CATALOG_API}?${params}`, { method: 'GET' });
  if (!Array.isArray(response?.result) || response.result.some(entry => !object(entry) || !SYS_ID.test(entry.sys_id || ''))) {
    const error = new Error('Catalog API returned no valid item list.');
    error.code = CodeAPI;
    throw error;
  }
  return response.result;
}

function isDenial(error) {
  return error?.status === 401 || error?.status === 403 || error?.code === 'forbidden' || error?.code === 'auth_error';
}

function requesterDenial(identifier, error) {
  return new AppError(
    error?.code || 'forbidden',
    `The requester catalog API denied item inspection for ${identifier}: ${error?.message || 'HTTP 403'}.`,
    'This account cannot read the requester view of that item. jsn will not bypass the catalog API with a Table API definition read; check the identity and catalog entitlement.',
    error?.status || 403,
    error,
  );
}

function itemLabel(item) {
  const name = getStringField(item, 'name');
  if (name) return name;
  return typeof item?.short_description === 'string' ? item.short_description : '';
}

/**
 * Resolve an identifier to the item a requester can inspect.
 *
 * A full sys_id reads the catalog API directly. A name is searched through the
 * catalog API and must match exactly one display name; otherwise the definition
 * resolver is tried (admin names, ambiguous records). A catalog API denial
 * stops here — it is never reinterpreted as "not requestable" and retried
 * through the Table API.
 *
 * @returns {Promise<{sysID: string, apiItem: object|null, item: object|null, apiError: Error|null}>}
 */
export async function resolveCatalogItemForShow(sdk, identifier) {
  if (typeof identifier !== 'string' || !identifier.trim()) throw errUsage('An identifier is required.');
  let apiError;
  if (SYS_ID.test(identifier)) {
    try {
      return { sysID: identifier, apiItem: await readCatalogApiItem(sdk, identifier), item: null, apiError: null };
    } catch (error) {
      if (isDenial(error)) throw requesterDenial(identifier, error);
      apiError = error;
    }
  } else {
    try {
      const found = await searchCatalogApiItems(sdk, identifier);
      const exact = found.filter(entry => itemLabel(entry).toLowerCase() === identifier.toLowerCase());
      if (exact.length > 1) {
        throw new AppError(CodeAmbiguous, `Multiple catalog items found matching name: ${identifier}`,
          'Use the full catalog item sys_id to choose one.');
      }
      if (exact.length === 1) {
        const sysID = getStringField(exact[0], 'sys_id');
        try {
          return { sysID, apiItem: await readCatalogApiItem(sdk, sysID), item: null, apiError: null };
        } catch (error) {
          if (isDenial(error)) throw requesterDenial(identifier, error);
          apiError = error;
        }
      } else if (found.length >= 100) {
        apiError = new AppError(CodeAPI,
          `Catalog search for ${identifier} returned ${found.length} matches and may be truncated; supply the full catalog item sys_id.`);
      } else {
        apiError = new AppError(CodeNotFound, `No requestable catalog item named ${identifier} was found.`);
      }
    } catch (error) {
      if (error?.code === CodeAmbiguous) throw error;
      if (isDenial(error)) throw requesterDenial(identifier, error);
      apiError = error;
    }
  }

  try {
    const item = await resolveRecord(sdk, { table: 'sc_cat_item', identifier, matchField: 'name', resource: 'Catalog item' });
    const sysID = unwrapSysId(item);
    if (!sysID) throw errUsage('The matched record has no readable sys_id; check field ACLs before retrying.');
    return { sysID, apiItem: null, item, apiError };
  } catch (error) {
    const reason = apiError?.message ? ` ${apiError.message}` : '';
    throw new AppError(
      error?.code || CodeNotFound,
      `Could not inspect catalog item ${identifier}.${reason} Definition read also failed: ${error?.message || error}`,
      'A requester can inspect only items the catalog API exposes to this account. Check the identifier and catalog entitlement; do not substitute an admin definition read.',
      error?.status || apiError?.status || 0,
    );
  }
}

/**
 * Fetch a catalog item and assemble the full show envelope.
 *
 * `apiItem` may be an already-read requester payload; `item` may be an
 * already-read Table API definition row. Either avoids a duplicate read.
 *
 * @returns {Promise<{data: object, variables: Array, totalVars: number, source: string|null}>}
 */
export async function enrichCatalogItem({ sdk, instanceUrl, sysID, item, apiItem, apiError = null }) {
  let apiErr = apiError;
  if (apiItem === undefined) {
    try {
      apiItem = await readCatalogApiItem(sdk, sysID);
    } catch (error) {
      apiErr = error;
      apiItem = null;
    }
  }

  const fromApi = Array.isArray(apiItem?.variables);
  if (!fromApi && apiItem && !apiErr) {
    apiErr = new Error('Catalog API returned an item without a variables list.');
    apiErr.code = CodeAPI;
  }

  let definitionError = null;
  let fromDefinition = false;
  let definitionFieldsRead = false;
  let variables = fromApi ? shapeVariables(apiItem.variables) : [];
  const variableTree = fromApi ? shapeVariableTree(apiItem.variables) : [];

  // Optional, bounded definition enrichment for fields the requester payload
  // does not carry (flow/workflow/plans). One projected item read; a denial is
  // ignored and never blocks the requester view.
  if (fromApi && !item) {
    try {
      const p = new URLSearchParams();
      p.set('sysparm_query', `sys_id=${sysID}`);
      p.set('sysparm_limit', '1');
      p.set('sysparm_display_value', 'all');
      p.set('sysparm_fields', 'sys_id,flow_designer_flow,workflow,delivery_plan,execution_plan');
      const items = await sdk.list('sc_cat_item', p);
      item = items[0] || null;
      definitionFieldsRead = Boolean(item);
    } catch {
      item = null;
    }
  }

  if (!fromApi) {
    try {
      if (!item) {
        // Definition fallback only: read the item row and its question rows.
        const p = new URLSearchParams();
        p.set('sysparm_query', `sys_id=${sysID}`);
        p.set('sysparm_limit', '1');
        p.set('sysparm_display_value', 'all');
        const items = await sdk.list('sc_cat_item', p);
        item = items[0] || null;
      }
      if (!item) throw new Error(`Not found: ${sysID}`);
      const vp = new URLSearchParams();
      vp.set('sysparm_query', `cat_item=${sysID}^active=true^ORDERBYorder`);
      vp.set('sysparm_limit', '100');
      vp.set('sysparm_display_value', 'all');
      vp.set('sysparm_fields', 'sys_id,name,question_text,type,order,mandatory,active,variable_set');
      const rows = await sdk.list('item_option_new', vp);
      variables = rows.map(questionFromRow).filter(Boolean);
      fromDefinition = true;
    } catch (error) {
      definitionError = error;
    }
  }
  if (!item && !apiItem) throw new Error(`Not found: ${sysID}`);

  const source = fromApi ? 'catalog_api' : fromDefinition ? 'item_option_new' : null;
  const reported = fromApi || fromDefinition;

  // Resolve a flow name only from a definition row; a requester payload does
  // not promise it and the requester path must not fall back to the Table API.
  let flowName = '', flowCmd = '';
  const flowVal = item?.flow_designer_flow;
  if (flowVal?.value) {
    const fn = getStringField(item, 'flow_designer_flow');
    if (fn === flowVal.value) {
      try { const fr = await sdk.get('sys_hub_flow', flowVal.value); flowName = getStringField(fr, 'name') || ''; } catch { flowName = fn; }
    } else { flowName = fn; }
    flowCmd = `jsn flows show ${flowVal.value}`;
  }
  const details = requestDetails(variables);

  const data = {
    sys_id: sysID,
    name: catalogText(apiItem?.name) || getStringField(item, 'name'),
    short_description: catalogText(apiItem?.short_description) || getStringField(item, 'short_description'),
    category: catalogText(apiItem?.category) || getStringField(item, 'category'),
    active: apiItem && Object.hasOwn(apiItem, 'active')
      ? (apiItem.active === null || apiItem.active === '' ? null : (typeof apiItem.active === 'boolean' ? apiItem.active : catalogText(apiItem.active)))
      : (item && Object.hasOwn(item, 'active') ? getStringField(item, 'active') : null),
    url: `${instanceUrl}/sc_cat_item.do?sys_id=${sysID}`,
    flow: flowName || undefined,
    flow_cmd: flowCmd || undefined,
    workflow: getStringField(item, 'workflow') || undefined,
    execution_plan: getStringField(item, 'delivery_plan') || getStringField(item, 'execution_plan') || undefined,
    definition_fields_read: definitionFieldsRead,
    variables,
    variable_tree: variableTree,
    variables_source: source,
    variables_reported: reported,
    required_variables: details.required,
    instance_supplied_variables: details.instanceSupplied,
    ...(apiErr ? { variables_api_error: apiErr.message || String(apiErr) } : {}),
    ...(definitionError ? { variables_definition_error: definitionError.message || String(definitionError) } : {}),
  };

  return { data, variables, totalVars: variables.length, source };
}

/**
 * Styled-mode rendering of an enriched catalog item.
 */
export function buildCatalogFormatted(data, variables = data.variables || [], source = data.variables_source) {
  const lines = [];
  lines.push(`${data.name} (sc_cat_item)`);
  lines.push('');
  lines.push('─ Details ─');
  if (data.short_description) lines.push(`  short_description:  ${data.short_description}`);
  if (data.category) lines.push(`  category:  ${data.category}`);
  lines.push(`  active:  ${data.active}`);
  if (data.url) lines.push(`  url:  ${data.url}`);
  if (data.execution_plan) lines.push(`  execution_plan:  ${data.execution_plan}`);
  lines.push('');
  if (data.flow) {
    lines.push('─ Flow ─');
    lines.push(`  ${data.flow}`);
    if (data.flow_cmd) lines.push(`  → ${data.flow_cmd}`);
    lines.push('');
  }
  if (data.workflow) {
    lines.push('─ Workflow ─');
    lines.push(`  ${data.workflow}`);
    lines.push('');
  }
  if (variables.length) {
    const heading = source === 'catalog_api' ? 'catalog API' : source === 'item_option_new' ? 'item_option_new' : 'unknown';
    lines.push(`─ Catalog Questions (${heading}) ─`);
    for (const v of variables) {
      const type = v.friendly_type || (v.type === null ? '?' : String(v.type));
      const flags = [v.mandatory ? 'required' : '', v.instance_supplied ? 'instance-supplied' : '', v.read_only ? 'read-only' : ''].filter(Boolean);
      const where = v.group ? `  [${v.group}]` : '';
      lines.push(`  ${v.name}  ${v.label}  [${type}]${flags.length ? `  (${flags.join(', ')})` : ''}${where}`);
      if (v.help_text) lines.push(`      help:  ${v.help_text}`);
      const marked = v.default_value !== null && v.default_value !== undefined && v.default_value !== '';
      if (marked) {
        const display = v.display_value !== null && v.display_value !== undefined && v.display_value !== '' && String(v.display_value) !== String(v.default_value)
          ? ` (${v.display_value})` : '';
        lines.push(`      default:  ${v.default_value}${display}`);
      }
      if (v.reference) lines.push(`      reference:  ${v.reference}${v.reference_qualifier ? ` where ${v.reference_qualifier}` : ''}`);
      if (v.choices?.length) lines.push(`      choices:  ${v.choices.map(c => `${c.value} (${c.label})`).join(', ')}`);
    }
    if (data.required_variables?.length) lines.push(`  required:  ${data.required_variables.join(', ')}`);
    if (data.instance_supplied_variables?.length) lines.push(`  instance-supplied:  ${data.instance_supplied_variables.join(', ')}`);
    lines.push('');
  }
  if (data.variables_api_error || data.variables_definition_error) {
    lines.push('─ Question Metadata ─');
    if (data.variables_api_error) lines.push(`  catalog API:  ${data.variables_api_error}`);
    if (data.variables_definition_error) lines.push(`  definitions:  ${data.variables_definition_error}`);
    if (!data.variables_reported) lines.push('  unavailable:  no question list could be read; this is not proof the item has no questions.');
    lines.push('');
  }
  return lines.join('\n');
}
