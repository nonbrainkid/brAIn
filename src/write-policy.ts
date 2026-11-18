export interface ProposedWrite {
  subscriptionActive: boolean;
  senderAuthorized: boolean;
  origin: 'direct' | 'forwarded' | 'workspace';
  intent: 'clear-user-command' | 'ambiguous';
  validatedFieldsAndTarget: boolean;
  operation: 'create' | 'update' | 'complete' | 'cancel' | 'undo' | 'delete';
  recordCount: number;
}

export type WriteDecision = 'execute' | 'clarify' | 'confirm' | 'deny';

export function decideWrite(proposal: ProposedWrite): WriteDecision {
  if (!proposal.subscriptionActive || !proposal.senderAuthorized || proposal.origin !== 'direct') {
    return 'deny';
  }
  if (proposal.operation === 'delete') return 'deny';
  if (proposal.intent === 'ambiguous' || !proposal.validatedFieldsAndTarget) return 'clarify';
  if (!Number.isSafeInteger(proposal.recordCount) || proposal.recordCount < 1) return 'deny';
  if (proposal.operation === 'cancel' || proposal.recordCount > 1) return 'confirm';
  return 'execute';
}
