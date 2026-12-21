// A self-signed X.509 certificate built in memory for tests, so no key or certificate file is kept in the repository.
import { generateKeyPairSync, sign } from 'node:crypto';

const length = n => n < 128 ? Buffer.from([n]) : n < 256 ? Buffer.from([0x81, n]) : Buffer.from([0x82, n >> 8, n & 255]);
const tlv = (tag, ...parts) => { const body = Buffer.concat(parts); return Buffer.concat([Buffer.from([tag]), length(body.length), body]); };
const seq = (...parts) => tlv(0x30, ...parts);
function oid(text) {
  const [a, b, ...rest] = text.split('.').map(Number);
  const bytes = [40 * a + b];
  for (const arc of rest) {
    const chunk = [arc & 127];
    for (let value = arc >> 7; value; value >>= 7) chunk.unshift((value & 127) | 128);
    bytes.push(...chunk);
  }
  return tlv(0x06, Buffer.from(bytes));
}
const time = date => tlv(0x17, Buffer.from(date.toISOString().replace(/[-:T]/g, '').slice(2, 14) + 'Z'));
const name = cn => seq(tlv(0x31, seq(oid('2.5.4.3'), tlv(0x0c, Buffer.from(cn)))));

// kind 'rsa' or 'ec' (P-256). Returns the key pair and the PEM certificate.
export function selfSignedCertificate({ cn = 'jsn test', kind = 'rsa', from = new Date(Date.now() - 86400000), to = new Date(Date.now() + 365 * 86400000), serial = 7 } = {}) {
  const keys = kind === 'ec' ? generateKeyPairSync('ec', { namedCurve: 'P-256' }) : generateKeyPairSync('rsa', { modulusLength: 2048 });
  const algorithm = kind === 'ec' ? seq(oid('1.2.840.10045.4.3.2')) : seq(oid('1.2.840.113549.1.1.11'), Buffer.from([5, 0]));
  const tbs = seq(tlv(0xa0, tlv(0x02, Buffer.from([2]))), tlv(0x02, Buffer.from([serial])), algorithm, name(cn), seq(time(from), time(to)), name(cn), keys.publicKey.export({ type: 'spki', format: 'der' }));
  const der = seq(tbs, algorithm, tlv(0x03, Buffer.from([0]), sign('sha256', tbs, keys.privateKey)));
  const pem = `-----BEGIN CERTIFICATE-----\n${der.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----\n`;
  return { ...keys, pem };
}
