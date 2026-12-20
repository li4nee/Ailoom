// SPDX-License-Identifier: AGPL-3.0-only
import {
  createHash,
  createSign,
  generateKeyPairSync,
  randomUUID,
  type KeyObject,
} from 'node:crypto';
import { inflateRawSync } from 'node:zlib';

export interface TestIdpKeys {
  certificatePem: string;
  privateKey: KeyObject;
}

export interface SignedSamlResponseOptions {
  keys: TestIdpKeys;
  idpIssuer: string;
  audience: string;
  recipient: string;
  inResponseTo: string;
  email: string;
  name: string;
  roles: string[];
  /** Override Assertion ID (defaults to a fresh UUID-prefixed ID). */
  assertionId?: string;
  /** Offset in ms from `now` for `NotOnOrAfter` (default +120_000 ms). */
  expiresInMs?: number;
  /** Override `NotBefore` offset in ms from `now` (default -30_000 ms). */
  notBeforeOffsetMs?: number;
  /** Sign with a mismatched private key to simulate an invalid signature. */
  wrongPrivateKey?: KeyObject;
  /** Tamper the Assertion email after signing to invalidate the digest/signature. */
  tamperEmailAfterSign?: boolean;
}

/**
 * Generates a fresh, non-production RSA-2048 keypair and self-signed X.509 certificate
 * at runtime so no static private key material is stored in the repository.
 */
export function createTestIdpKeys(): TestIdpKeys {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const certDer = buildSelfSignedX509Cert(spki, privateKey);
  const b64 = certDer
    .toString('base64')
    .replace(/(.{64})/g, '$1\n')
    .trim();
  const certificatePem = `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`;
  return { certificatePem, privateKey };
}

/** Extracts the `ID` attribute from a Redirect-binding `SAMLRequest` query parameter. */
export function extractAuthnRequestId(samlRequestParam: string): string {
  const xml = inflateRawSync(Buffer.from(samlRequestParam, 'base64')).toString('utf8');
  const match = /\bID="([^"]+)"/.exec(xml);
  if (match?.[1] === undefined) {
    throw new Error('Could not extract AuthnRequest ID from SAMLRequest.');
  }
  return match[1];
}

/**
 * Builds a base64-encoded SAML 2.0 Response with both the Assertion and outer Response
 * signed using RSA-SHA256 and Exclusive XML Canonicalization (`xml-exc-c14n#`), matching
 * `@node-saml/node-saml` strict verification (`wantAssertionsSigned` & `wantAuthnResponseSigned`).
 */
export function buildSignedSamlResponse(opts: SignedSamlResponseOptions): string {
  const now = Date.now();
  const issueInstant = new Date(now).toISOString();
  const notBefore = new Date(now + (opts.notBeforeOffsetMs ?? -30_000)).toISOString();
  const notOnOrAfter = new Date(now + (opts.expiresInMs ?? 120_000)).toISOString();
  const responseId = `_${randomUUID()}`;
  const assertionId = opts.assertionId ?? `_${randomUUID()}`;
  const signingKey = opts.wrongPrivateKey ?? opts.keys.privateKey;
  const certBody = opts.keys.certificatePem
    .replace(/-----BEGIN CERTIFICATE-----/g, '')
    .replace(/-----END CERTIFICATE-----/g, '')
    .replace(/\s+/g, '');

  const roleValuesXml = opts.roles
    .map((role) => `<saml:AttributeValue>${escapeXml(role)}</saml:AttributeValue>`)
    .join('');

  const assertionContent =
    `<saml:Issuer>${escapeXml(opts.idpIssuer)}</saml:Issuer>` +
    `__ASSERTION_SIG__` +
    `<saml:Subject>` +
    `<saml:NameID Format="urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress">${escapeXml(opts.email)}</saml:NameID>` +
    `<saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer">` +
    `<saml:SubjectConfirmationData InResponseTo="${escapeXml(opts.inResponseTo)}" NotOnOrAfter="${notOnOrAfter}" Recipient="${escapeXml(opts.recipient)}"></saml:SubjectConfirmationData>` +
    `</saml:SubjectConfirmation>` +
    `</saml:Subject>` +
    `<saml:Conditions NotBefore="${notBefore}" NotOnOrAfter="${notOnOrAfter}">` +
    `<saml:AudienceRestriction>` +
    `<saml:Audience>${escapeXml(opts.audience)}</saml:Audience>` +
    `</saml:AudienceRestriction>` +
    `</saml:Conditions>` +
    `<saml:AuthnStatement AuthnInstant="${issueInstant}" SessionIndex="${assertionId}">` +
    `<saml:AuthnContext>` +
    `<saml:AuthnContextClassRef>urn:oasis:names:tc:SAML:2.0:ac:classes:PasswordProtectedTransport</saml:AuthnContextClassRef>` +
    `</saml:AuthnContext>` +
    `</saml:AuthnStatement>` +
    `<saml:AttributeStatement>` +
    `<saml:Attribute Name="email"><saml:AttributeValue>${escapeXml(opts.email)}</saml:AttributeValue></saml:Attribute>` +
    `<saml:Attribute Name="name"><saml:AttributeValue>${escapeXml(opts.name)}</saml:AttributeValue></saml:Attribute>` +
    `<saml:Attribute Name="groups">${roleValuesXml}</saml:Attribute>` +
    `</saml:AttributeStatement>`;

  // Canonical form of <saml:Assertion> without <ds:Signature> (enveloped-signature transform)
  const assertionAttrs =
    `xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ` +
    `ID="${escapeXml(assertionId)}" ` +
    `IssueInstant="${issueInstant}" ` +
    `Version="2.0"`;
  const canonicalAssertionForDigest = `<saml:Assertion ${assertionAttrs}>${assertionContent.replace('__ASSERTION_SIG__', '')}</saml:Assertion>`;
  const assertionSignature = signXmlElement(
    canonicalAssertionForDigest,
    assertionId,
    signingKey,
    certBody,
  );
  let signedAssertion = `<saml:Assertion ${assertionAttrs}>${assertionContent.replace('__ASSERTION_SIG__', assertionSignature)}</saml:Assertion>`;
  if (opts.tamperEmailAfterSign === true) {
    signedAssertion = signedAssertion.replace(escapeXml(opts.email), 'tampered@acme.test');
  }

  // Canonical form of <samlp:Response> without its own <ds:Signature>
  const responseAttrs =
    `xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" ` +
    `Destination="${escapeXml(opts.recipient)}" ` +
    `ID="${escapeXml(responseId)}" ` +
    `InResponseTo="${escapeXml(opts.inResponseTo)}" ` +
    `IssueInstant="${issueInstant}" ` +
    `Version="2.0"`;
  const responseInnerBeforeSig =
    `<saml:Issuer xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion">${escapeXml(opts.idpIssuer)}</saml:Issuer>` +
    `__RESPONSE_SIG__` +
    `<samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"></samlp:StatusCode></samlp:Status>` +
    signedAssertion;

  const canonicalResponseForDigest = `<samlp:Response ${responseAttrs}>${responseInnerBeforeSig.replace('__RESPONSE_SIG__', '')}</samlp:Response>`;
  const responseSignature = signXmlElement(
    canonicalResponseForDigest,
    responseId,
    signingKey,
    certBody,
  );
  const fullResponse = `<samlp:Response ${responseAttrs}>${responseInnerBeforeSig.replace('__RESPONSE_SIG__', responseSignature)}</samlp:Response>`;
  return Buffer.from(fullResponse, 'utf8').toString('base64');
}

function signXmlElement(
  canonicalXmlWithoutSig: string,
  referenceId: string,
  privateKey: KeyObject,
  certBody: string,
): string {
  const digest = createHash('sha256').update(canonicalXmlWithoutSig, 'utf8').digest('base64');
  const signedInfoInner =
    `<ds:CanonicalizationMethod Algorithm="http://www.w3.org/2001/10/xml-exc-c14n#"></ds:CanonicalizationMethod>` +
    `<ds:SignatureMethod Algorithm="http://www.w3.org/2001/04/xmldsig-more#rsa-sha256"></ds:SignatureMethod>` +
    `<ds:Reference URI="#${escapeXml(referenceId)}">` +
    `<ds:Transforms>` +
    `<ds:Transform Algorithm="http://www.w3.org/2000/09/xmldsig#enveloped-signature"></ds:Transform>` +
    `<ds:Transform Algorithm="http://www.w3.org/2001/10/xml-exc-c14n#"></ds:Transform>` +
    `</ds:Transforms>` +
    `<ds:DigestMethod Algorithm="http://www.w3.org/2001/04/xmlenc#sha256"></ds:DigestMethod>` +
    `<ds:DigestValue>${digest}</ds:DigestValue>` +
    `</ds:Reference>`;

  const canonicalSignedInfo = `<ds:SignedInfo xmlns:ds="http://www.w3.org/2000/09/xmldsig#">${signedInfoInner}</ds:SignedInfo>`;
  const signatureValue = createSign('RSA-SHA256')
    .update(canonicalSignedInfo, 'utf8')
    .sign(privateKey, 'base64');

  return (
    `<ds:Signature xmlns:ds="http://www.w3.org/2000/09/xmldsig#">` +
    `<ds:SignedInfo>${signedInfoInner}</ds:SignedInfo>` +
    `<ds:SignatureValue>${signatureValue}</ds:SignatureValue>` +
    `<ds:KeyInfo><ds:X509Data><ds:X509Certificate>${certBody}</ds:X509Certificate></ds:X509Data></ds:KeyInfo>` +
    `</ds:Signature>`
  );
}

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

// ---------------------------------------------------------------------------
// Minimal DER-encoded self-signed X.509 v3 certificate builder (RSA-SHA256)
// ---------------------------------------------------------------------------

function buildSelfSignedX509Cert(spkiDer: Buffer, privateKey: KeyObject): Buffer {
  const sha256WithRsaOid = derSequence([
    derOid([1, 2, 840, 113549, 1, 1, 11]),
    Buffer.from([0x05, 0x00]),
  ]);
  const cn = derSequence([
    derSet([derSequence([derOid([2, 5, 4, 3]), derUtf8String('ailoom-e2e-test-idp.invalid')])]),
  ]);
  const now = new Date();
  const notBefore = derUtcTime(new Date(now.getTime() - 60_000));
  const notAfter = derUtcTime(new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000));

  const tbsCertificate = derSequence([
    derExplicit(0, derInteger(Buffer.from([0x02]))), // v3
    derInteger(Buffer.from([0x01])), // serialNumber
    sha256WithRsaOid,
    cn, // issuer
    derSequence([notBefore, notAfter]),
    cn, // subject
    spkiDer,
  ]);

  const signature = createSign('RSA-SHA256').update(tbsCertificate).sign(privateKey);
  return derSequence([tbsCertificate, sha256WithRsaOid, derBitString(signature)]);
}

function derLength(len: number): Buffer {
  if (len < 0x80) return Buffer.from([len]);
  const bytes: number[] = [];
  let n = len;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derWrap(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLength(content.length), content]);
}

function derSequence(items: Buffer[]): Buffer {
  return derWrap(0x30, Buffer.concat(items));
}

function derSet(items: Buffer[]): Buffer {
  return derWrap(0x31, Buffer.concat(items));
}

function derExplicit(tagNum: number, content: Buffer): Buffer {
  return derWrap(0xa0 | tagNum, content);
}

function derInteger(buf: Buffer): Buffer {
  const needsPad = (buf[0] ?? 0) >= 0x80;
  return derWrap(0x02, needsPad ? Buffer.concat([Buffer.from([0x00]), buf]) : buf);
}

function derBitString(buf: Buffer): Buffer {
  return derWrap(0x03, Buffer.concat([Buffer.from([0x00]), buf]));
}

function derUtf8String(text: string): Buffer {
  return derWrap(0x0c, Buffer.from(text, 'utf8'));
}

function derUtcTime(date: Date): Buffer {
  const yy = String(date.getUTCFullYear() % 100).padStart(2, '0');
  const mm = String(date.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(date.getUTCDate()).padStart(2, '0');
  const hh = String(date.getUTCHours()).padStart(2, '0');
  const mi = String(date.getUTCMinutes()).padStart(2, '0');
  const ss = String(date.getUTCSeconds()).padStart(2, '0');
  return derWrap(0x17, Buffer.from(`${yy}${mm}${dd}${hh}${mi}${ss}Z`, 'ascii'));
}

function derOid(arcs: number[]): Buffer {
  const [first = 0, second = 0, ...rest] = arcs;
  const out = [first * 40 + second];
  for (const arc of rest) {
    if (arc < 128) {
      out.push(arc);
    } else {
      const stack: number[] = [];
      let v = arc;
      while (v > 0) {
        stack.unshift((v & 0x7f) | (stack.length > 0 ? 0x80 : 0));
        v >>= 7;
      }
      out.push(...stack);
    }
  }
  return derWrap(0x06, Buffer.from(out));
}
