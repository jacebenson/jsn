// OIDC provider configurations (oidc_provider_configuration), read-only: the metadata URL, issuer, the claim matched to a
// user field, how long the metadata and JWKS are cached, JTI verification, the claim validations, and the OAuth OIDC
// registries (oauth_oidc_entity, an oauth_entity child) and protected resources that use each one. Client secrets and
// other password fields are never read. Registry writes belong to the OAuth client commands, not here.
import { AppError, CodeAmbiguous, CodeAPI, errNotFoundHint, errUsage, errUsageHint } from './errors.js';
import { assertSafeExactMatch } from './helpers.js';
import { isSysId } from './resolve-record.js';
import { bounds, children, page, readMain } from './certificates.js';

export const OIDC_TABLE = 'oidc_provider_configuration';
const raw = value => String(value && typeof value === 'object' ? value.value ?? '' : value ?? '');
const isOn = value => ['true', '1'].includes(raw(value));
const int = value => /^-?\d+$/.test(raw(value)) ? Number(raw(value)) : null;
export const OIDC_FIELDS = 'sys_id,name,active,oidc_url,issuer_uri,user_claim,user_field,oidc_config_cache_life_span,enable_jti_verification,jti_claim,restrict_to_sso,sys_scope,sys_updated_on';
const REGISTRY_FIELDS = 'name,client_id,active,type,clock_skew,oidc_provider_configuration';
const REGISTRY_DETAIL = `${REGISTRY_FIELDS},client_type,login_prompt,automatically_import_users,provision_source,update_user_on_login,update_time_interval,end_session_endpoint`;
export const CLAIM_FIELDS = 'name,claim_value,claim_value_type,is_standard_claim,lookup_field_path,jwt_provider,oidc_provider';
// A metadata URL still holding a template placeholder such as {tenant} cannot answer.
export const isTemplateUrl = url => /[{}]/.test(url);

export const providerView = row => ({ sys_id: raw(row.sys_id), name: raw(row.name), active: isOn(row.active), metadata_url: raw(row.oidc_url), issuer: raw(row.issuer_uri),
  user_claim: raw(row.user_claim), user_field: raw(row.user_field), cache_hours: int(row.oidc_config_cache_life_span), jti_verification: isOn(row.enable_jti_verification), jti_claim: raw(row.jti_claim),
  sso_only: isOn(row.restrict_to_sso), scope: raw(row.sys_scope) });
export const claimView = row => ({ sys_id: raw(row.sys_id), name: raw(row.name), value: raw(row.claim_value), value_type: raw(row.claim_value_type), standard: isOn(row.is_standard_claim), lookup_field_path: raw(row.lookup_field_path) });
const registryView = row => ({ sys_id: raw(row.sys_id), name: raw(row.name), client_id: raw(row.client_id), active: isOn(row.active), clock_skew: int(row.clock_skew) });

function providerNotes(provider, registries) {
  const notes = [];
  if (isTemplateUrl(provider.metadata_url)) notes.push('Its metadata URL still holds a template placeholder, so it cannot be fetched.');
  else if (!provider.metadata_url) notes.push('It has no metadata URL.');
  if (!provider.user_claim || !provider.user_field) notes.push('It does not say which claim identifies the user, or which user field that claim matches.');
  if (registries && !registries.length) notes.push('No OAuth OIDC registry uses it.');
  if (provider.jti_verification && !provider.jti_claim) notes.push('JTI verification is on with no JTI claim named.');
  return notes;
}

export async function listOidcProviders(sdk, { active, limit = 50, offset = 0 } = {}) {
  bounds(limit, offset);
  const query = [...(active === undefined ? [] : [`active=${active ? 'true' : 'false'}`]), 'ORDERBYname', 'ORDERBYsys_id'].join('^');
  const { rows, pagination } = page(await readMain(sdk, OIDC_TABLE, query, OIDC_FIELDS, limit + 1, offset), limit, offset);
  const warnings = [], ids = rows.map(row => raw(row.sys_id));
  const registries = await children(sdk, 'oauth_oidc_entity', 'oidc_provider_configuration', ids, REGISTRY_FIELDS, warnings, { optional: true });
  const claims = await children(sdk, 'jwt_claim_validation', 'oidc_provider', ids, CLAIM_FIELDS, warnings, { optional: true });
  if (registries === null) warnings.push('oauth_oidc_entity could not be read, so the registries using each provider are unknown.');
  if (claims === null) warnings.push('jwt_claim_validation could not be read, so claim validations are unknown.');
  const providers = rows.map(row => {
    const provider = providerView(row), mine = registries?.filter(registry => raw(registry.oidc_provider_configuration) === provider.sys_id).map(registryView) ?? null;
    return { ...provider, registries: mine, claim_validations: claims ? claims.filter(claim => raw(claim.oidc_provider) === provider.sys_id).length : null, notes: providerNotes(provider, mine) };
  });
  const counts = { providers: providers.length, active: providers.filter(provider => provider.active).length, template_urls: providers.filter(provider => isTemplateUrl(provider.metadata_url)).length,
    unused: registries ? providers.filter(provider => !provider.registries.length).length : null };
  return { counts, providers, warnings, pagination };
}

const regText = registry => `${registry.name} (client id ${registry.client_id || 'none'}${registry.active ? '' : ', inactive'})`;
export function formatOidcProviders(data) {
  const lines = [];
  for (const p of data.providers) {
    lines.push(`${p.name} [${p.sys_id}]${p.active ? '' : ' (inactive)'}`, `  Metadata ${p.metadata_url || '-'}${p.issuer ? `; issuer ${p.issuer}` : ''}`,
      `  User claim ${p.user_claim || '-'} matches sys_user.${p.user_field || '-'}; metadata and JWKS cached ${p.cache_hours ?? '?'} hour(s); JTI ${p.jti_verification ? `verified (${p.jti_claim || 'no claim'})` : 'not verified'}${p.sso_only ? '; SSO only' : ''}`);
    lines.push(`  Registries: ${p.registries === null ? 'unknown' : p.registries.length ? p.registries.map(regText).join(', ') : 'none'}; claim validations: ${p.claim_validations ?? 'unknown'}`);
    for (const note of p.notes) lines.push(`  ${note}`);
  }
  for (const text of data.warnings) lines.push(`! ${text}`);
  const c = data.counts;
  lines.push('', `${c.providers} OIDC provider(s): ${c.active} active, ${c.template_urls} with a template URL, ${c.unused ?? 'unknown'} unused${data.pagination.has_more ? `; more from --offset ${data.pagination.next_offset}` : ''}.`);
  return lines.join('\n');
}

export async function findOidcProvider(sdk, identifier) {
  const value = String(identifier ?? '').trim();
  if (!value) throw errUsage('Name an OIDC provider by sys_id or name. jsn oidc list shows them.');
  try { assertSafeExactMatch(value); }
  catch (error) { throw errUsageHint(error.message, 'Name the provider by its sys_id instead.'); }
  const rows = await readMain(sdk, OIDC_TABLE, `${isSysId(value) ? 'sys_id' : 'name'}=${value}`, OIDC_FIELDS, 21);
  if (rows.length > 1) throw new AppError(CodeAmbiguous, `${rows.length > 20 ? 'More than 20' : rows.length} OIDC providers are named "${value}". Name one by sys_id.`, rows.slice(0, 20).map(row => `${raw(row.sys_id)}  ${raw(row.name)}`).join('\n'));
  if (!rows.length) throw errNotFoundHint('OIDC provider', value, 'jsn oidc list shows them.');
  if (isSysId(value) && raw(rows[0].sys_id) !== value) throw new AppError(CodeAPI, `${OIDC_TABLE} returned ${raw(rows[0].sys_id)} for ${value}.`);
  return rows[0];
}

export async function showOidcProvider(sdk, identifier) {
  const provider = providerView(await findOidcProvider(sdk, identifier));
  const warnings = [];
  const registryRows = await children(sdk, 'oauth_oidc_entity', 'oidc_provider_configuration', [provider.sys_id], REGISTRY_DETAIL, warnings, { optional: true });
  const registries = registryRows?.map(row => ({ ...registryView(row), client_type: raw(row.client_type), force_authentication: isOn(row.login_prompt), provision_users: isOn(row.automatically_import_users), provision_source: raw(row.provision_source),
    update_user_on_login: isOn(row.update_user_on_login), update_interval_seconds: int(row.update_time_interval), end_session_endpoint: raw(row.end_session_endpoint) })) ?? null;
  const verificationRows = registries?.length ? await children(sdk, 'oidc_token_verification', 'oauth_oidc_entity', registries.map(registry => registry.sys_id), 'name,description', warnings, { optional: true }) : [];
  if (registries) for (const registry of registries) registry.token_verifications = verificationRows === null ? null : verificationRows.filter(row => raw(row.oauth_oidc_entity) === registry.sys_id).map(row => ({ sys_id: raw(row.sys_id), name: raw(row.name) }));
  const claimRows = await children(sdk, 'jwt_claim_validation', 'oidc_provider', [provider.sys_id], CLAIM_FIELDS, warnings, { optional: true });
  const mappingRows = await children(sdk, 'oauth_protected_resource_idp_mapping', 'oidc_provider', [provider.sys_id], 'protected_resource,active,accepted_audiences,user_claim_override,user_field_override,clock_skew_seconds,order', warnings, { optional: true });
  if (registryRows === null) warnings.push('oauth_oidc_entity could not be read, so the registries using this provider are unknown.');
  if (verificationRows === null) warnings.push('oidc_token_verification could not be read, so token verifications are unknown.');
  if (claimRows === null) warnings.push('jwt_claim_validation could not be read, so claim validations are unknown.');
  if (mappingRows === null) warnings.push('oauth_protected_resource_idp_mapping could not be read, so protected resources are unknown.');
  const claim_validations = claimRows?.map(claimView) ?? null;
  const protected_resources = mappingRows?.map(row => ({ sys_id: raw(row.sys_id), protected_resource: raw(row.protected_resource), active: isOn(row.active), accepted_audiences: raw(row.accepted_audiences),
    user_claim_override: raw(row.user_claim_override), user_field_override: raw(row.user_field_override), clock_skew_seconds: int(row.clock_skew_seconds), order: int(row.order) })) ?? null;
  for (const claim of claim_validations ?? []) if (!claim.value && !claim.lookup_field_path) warnings.push(`The claim validation ${claim.name} has no value and no lookup field path, so it checks nothing.`);
  warnings.unshift(...providerNotes(provider, registries));
  return { provider, registries, claim_validations, protected_resources, warnings };
}

export function formatOidcProvider(data) {
  const p = data.provider;
  const lines = [`${p.name} [${p.sys_id}]${p.active ? '' : ' (inactive)'}`, `  Metadata URL ${p.metadata_url || '-'}`, `  Issuer ${p.issuer || '(not set)'}`,
    `  User claim ${p.user_claim || '-'} matches sys_user.${p.user_field || '-'}`, `  Metadata and JWKS cached ${p.cache_hours ?? '?'} hour(s); JTI ${p.jti_verification ? `verified (${p.jti_claim || 'no claim'})` : 'not verified'}${p.sso_only ? '; SSO only' : ''}`,
    ...data.warnings.map(text => `! ${text}`), '', `Registries (${data.registries?.length ?? 'unknown'})`];
  for (const r of data.registries ?? []) {
    lines.push(`  ${regText(r)} [${r.sys_id}]: clock skew ${r.clock_skew ?? '-'}s${r.client_type ? `, ${r.client_type}` : ''}${r.force_authentication ? ', forces authentication' : ''}`);
    if (r.provision_users) lines.push(`    Provisions users from ${r.provision_source || 'the token'}${r.update_user_on_login ? ', updates them on login' : ''}`);
    if (r.token_verifications?.length) lines.push(`    Token verification: ${r.token_verifications.map(v => v.name || v.sys_id).join(', ')}`);
  }
  lines.push(`Claim validations (${data.claim_validations?.length ?? 'unknown'})`);
  for (const c of data.claim_validations ?? []) lines.push(`  ${c.name} ${c.lookup_field_path ? `matches ${c.lookup_field_path}` : `= ${c.value || '(empty)'}`} (${c.value_type || 'string'}${c.standard ? ', standard' : ''})`);
  if (data.protected_resources?.length) {
    lines.push(`Protected resources (${data.protected_resources.length})`);
    for (const m of data.protected_resources) lines.push(`  ${m.protected_resource}${m.active ? '' : ' (inactive)'}${m.accepted_audiences ? `, audiences ${m.accepted_audiences}` : ''}${m.user_claim_override ? `, user claim ${m.user_claim_override}` : ''}`);
  }
  return lines.join('\n');
}
