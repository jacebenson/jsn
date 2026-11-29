// Table API reads omit reference URLs by default. Explicit provider parameters
// take precedence, including inspection callers that require a particular shape.
// Ordinary reads also skip the platform's `select count(*)`: jsn only reads
// X-Total-Count when a caller asks for responseMetadata. A caller that already
// set sysparm_no_count keeps its choice.
export function tableReadParams(params, { includeReferenceLinks = false } = {}) {
  const query = new URLSearchParams(params);
  if (!includeReferenceLinks && !query.has('sysparm_exclude_reference_link')) {
    query.set('sysparm_exclude_reference_link', 'true');
  }
  if (!query.has('sysparm_no_count')) {
    query.set('sysparm_no_count', 'true');
  }
  return query;
}
