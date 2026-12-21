import { deferredFamilyDefinition } from '../command-families.js';
import { formatCertificate, formatCertificates, left, listCertificates, showCertificate } from '../certificates.js';
import { auditCertificates, formatAudit } from '../certs-audit.js';

const paging = (sub, limit) => sub.option('limit', { type: 'number', default: limit, describe: 'Page size (1-200)' })
  .option('offset', { type: 'number', default: 0, describe: 'Nonnegative page offset' });

export function certsCmd(wrap) {
  const respond = (app, data, format, summary) => {
    Object.defineProperty(data, '_formatted', { value: format(data), enumerable: false });
    app.ok(data, { summary });
  };
  return {
    ...deferredFamilyDefinition('certs'),
    builder: y => y.strict().command({ command: 'list', describe: 'X.509 certificates and keystores with subject, issuer, expiry, days left and where each is used, soonest expiry first (read-only)',
      discoveryTasks: [{ phrases: ['certificate', 'certificates', 'x509 certificate', 'certificate expiry', 'expiring certificates', 'keystore', 'where is this certificate used', 'mutual tls certificate'], args: [], description: 'List certificates with their expiry and uses' }],
      builder: sub => paging(sub.option('type', { type: 'string', describe: 'Only this type: trust_store, key_store, pkcs12_key_store, private_key, ...' })
        .option('active', { type: 'boolean', describe: 'Only active certificates (--no-active: only inactive)' }), 50)
        .epilogue('Uses are the records that reference a certificate: JWT signing keys and verifier maps, SAML assertion keystores, protocol profiles (mutual TLS) and the connections, REST messages and methods, SOAP messages and functions and OAuth registries on them, email accounts, SOAP functions, WS-Security profiles, Azure service principals and push applications. Days left count from this machine\'s clock. Key store passwords are never read.'),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const data = await listCertificates(app.sdk, { type: argv.type, active: argv.active, limit: argv.limit, offset: argv.offset });
        const c = data.counts;
        respond(app, data, formatCertificates, `${c.certificates} certificate(s): ${c.expired} expired, ${c.expiring_30_days} expiring within 30 days, ${c.expired_in_use} expired and in use${data.pagination.has_more ? ', more available' : ''}`);
      }),
    }).command({ command: 'show <certificate>', describe: 'One certificate: validity, subject, issuer, thumbprints and key from its PEM, expiry notice, and every record that uses it (read-only)',
      builder: sub => sub.positional('certificate', { type: 'string', describe: 'Certificate sys_id or name' })
        .epilogue('The PEM is parsed on this machine for its thumbprints (SHA-1, its base64url x5t, and SHA-256) and key type. A keystore keeps its certificates in an attachment, which is not read.'),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const data = await showCertificate(app.sdk, argv.certificate);
        const c = data.certificate;
        respond(app, data, formatCertificate, `${c.name}: expires ${c.expires || 'never'} UTC${c.days_left === null ? '' : ` (${left(c)})`}; used by ${c.uses.length} record(s)`);
      }),
    }).command({ command: 'audit', describe: 'Certificates expiring soon, expired ones still used, JWT keys with a missing or keyless keystore, OIDC providers whose metadata does not answer, and OIDC claim validations that check nothing (read-only)',
      discoveryTasks: [{ phrases: ['certificate audit', 'expiring certificates', 'expired certificate still used', 'jwt key missing keystore', 'oidc metadata unreachable', 'audit oauth keys'], args: [], description: 'Audit certificates, JWT keys and OIDC providers' }],
      builder: sub => sub.option('days', { type: 'number', default: 30, describe: 'Expiring means within this many days (1-3650)' })
        .option('all', { type: 'boolean', default: false, describe: 'Fetch inactive OIDC providers\' metadata too' })
        .option('fetch', { type: 'boolean', default: true, describe: 'Fetch OIDC metadata URLs (--no-fetch: skip)' })
        .epilogue('Active OIDC providers\' metadata URLs and JWKS are fetched from this machine, with no credentials, as jsn oidc check does. A table that cannot be read is named, not taken as clean.'),
      handler: wrap(async (argv, app) => {
        app.requireInstance();
        const data = await auditCertificates(app.sdk, { days: argv.days, all: argv.all, fetch: argv.fetch });
        respond(app, data, formatAudit, `${data.findings.length} finding(s)${Object.keys(data.by_kind).length ? `: ${Object.entries(data.by_kind).map(([kind, n]) => `${n} ${kind}`).join(', ')}` : ''}${data.unread.length ? `; ${data.unread.length} table(s) unread` : ''}`);
      }),
    }),
  };
}
