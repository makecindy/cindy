import { verifyCertificate, type DeviceCertificate } from '@cindy/agent-net-relay';
import { verifyTransportModeProof } from '@cindy/agent-net-relay/client';

export type TransportStatementRejectReason =
  | 'no-certificate'
  | 'missing-proof'
  | 'invalid-proof'
  | 'expired-or-revoked-enabled'
  | 'device-not-accepted'
  | 'certificate-invalid';

export type TransportStatementEvaluation =
  | { accepted: true }
  | { accepted: false; reason: TransportStatementRejectReason };

interface TransportStatementOptions {
  offOnly?: boolean;
  proofReceivedAt?: number;
}

export function evaluateTransportStatement(rootPublicKey: string, certificate: DeviceCertificate | undefined, to: string,
  requestId: string, proof: unknown, accepted = true, options: TransportStatementOptions = {}): TransportStatementEvaluation {
  if (!certificate) return { accepted: false, reason: 'no-certificate' };
  if (proof === undefined || proof === null) return { accepted: false, reason: 'missing-proof' };
  if (!verifyTransportModeProof(certificate, to, requestId, proof, options.proofReceivedAt)) return { accepted: false, reason: 'invalid-proof' };
  const issuedAt = certificate.issuedAt;
  if (!options.offOnly && verifyCertificate(rootPublicKey, certificate)) return { accepted: true };
  if (proof.enabled !== false) return { accepted: false, reason: 'expired-or-revoked-enabled' };
  if (!accepted) return { accepted: false, reason: 'device-not-accepted' };
  if (!verifyCertificate(rootPublicKey, certificate, issuedAt)) return { accepted: false, reason: 'certificate-invalid' };
  return { accepted: true };
}

export function acceptTransportStatement(rootPublicKey: string, certificate: DeviceCertificate | undefined, to: string,
  requestId: string, proof: unknown, accepted = true, options: TransportStatementOptions = {}): boolean {
  return evaluateTransportStatement(rootPublicKey, certificate, to, requestId, proof, accepted, options).accepted;
}
