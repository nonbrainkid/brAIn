import { GoogleApiError, type GoogleWorkspace } from './google-api.js';
import type { GroupHoldApproval, GroupHoldResult } from './group-meeting-command.js';
import type { GroupMeeting, GroupMeetingIdentity, GroupMeetingStore } from './group-meeting-store.js';
import { dispatchMeetingHold, isMeetingSlotAvailable, readMeetingHold } from './meeting-coordination.js';

type Calendar = Pick<GoogleWorkspace, 'binding' | 'readPrimaryBusy' | 'createEvent' | 'findEventByOperation'>;
type Options = {
  store: Pick<GroupMeetingStore, 'get' | 'beginBooking' | 'resetBooking' | 'finishBooking'>;
  google: (beforeWrite?: () => Promise<void>) => Promise<Calendar | undefined>;
  checkLease: () => Promise<void>;
  isActive: () => Promise<boolean>;
};

class GroupHoldChangedError extends Error {}

export async function reserveGroupMeeting(identity: GroupMeetingIdentity, proposal: GroupMeeting,
  approval: GroupHoldApproval | undefined, receivedAt: string, options: Options): Promise<GroupHoldResult> {
  if (proposal.state === 'booked') return { kind: 'booked', proposal };
  const reconciling = proposal.state === 'booking';
  const selected = reconciling ? proposal.selectedSlot : approval?.slot;
  const slot = selected === undefined ? undefined : proposal.slots[selected];
  if (!slot || (!reconciling && (proposal.state !== 'open' || !approval || !canBookGroupSlot(proposal, approval)))) {
    return { kind: 'stale' };
  }
  if (!await options.isActive()) return { kind: 'inactive' };
  await options.checkLease();
  const google = await options.google();
  if (!google || google.binding !== proposal.calendarBinding || !google.readPrimaryBusy) return { kind: 'calendar' };
  const operation = `meeting-group-hold:${proposal.id}`;
  let claimVersion = proposal.version;

  if (!reconciling && approval) {
    try {
      if (!await isMeetingSlotAvailable(google, slot)) return { kind: 'busy' };
    } catch (error) {
      if (error instanceof GoogleApiError) return { kind: 'calendar' };
      throw error;
    }
    await options.checkLease();
    if (!await options.isActive()) return { kind: 'inactive' };
    const claim = await options.store.beginBooking(identity, proposal.id, approval.slot, approval.version, receivedAt);
    if (!claim) return { kind: 'stale' };
    claimVersion = claim.version;
    const stillApproved = async () => {
      await options.checkLease();
      const current = await options.store.get(identity, proposal.id);
      if (current?.state !== 'booking' || current.version !== claimVersion || current.selectedSlot !== approval.slot) {
        throw new GroupHoldChangedError();
      }
    };
    const writable = await options.google(stillApproved);
    if (!writable || writable.binding !== proposal.calendarBinding) {
      await options.store.resetBooking(identity, proposal.id, claimVersion);
      return { kind: 'calendar' };
    }
    try {
      await stillApproved();
      if (!await dispatchMeetingHold(writable, proposal, slot, operation, true)) {
        await options.checkLease();
        await options.store.resetBooking(identity, proposal.id, claimVersion);
        return { kind: 'rejected' };
      }
    } catch (error) {
      if (error instanceof GroupHoldChangedError) return { kind: 'stale' };
      throw error;
    }
  }

  const found = await readMeetingHold(google, proposal, slot, operation, true);
  if (!found) return { kind: 'pending' };
  await options.checkLease();
  if (!await options.isActive()) return { kind: 'inactive' };
  const booked = await options.store.finishBooking(identity, proposal.id, claimVersion, { id: found.id, url: found.url });
  return booked ? { kind: 'booked', proposal: booked } : { kind: 'stale' };
}

function canBookGroupSlot(proposal: GroupMeeting, approval: GroupHoldApproval): boolean {
  return proposal.version === approval.version && proposal.replied === proposal.size
    && proposal.availableBySlot[approval.slot] === proposal.size;
}
