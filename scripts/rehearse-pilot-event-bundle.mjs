import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const releasePattern = /^[a-z0-9](?:[a-z0-9-]{0,47}[a-z0-9])?$/u;
const imageIdPattern = /^sha256:[a-f0-9]{64}$/u;
const resourceIdPattern = /^[a-f0-9]{64}$/u;
const ownershipLabel = 'org.brain.event-rehearsal';
const supplierHarness = {
  files: ['rehearse-event-status.mjs', 'rehearse-event-reminder-queue.mjs', 'supplier-live-calendar.mjs'],
  user: 'qa_event', database: 'brain_event', port: '55226',
  migration: { proof: 'verifiedMigration044', dataType: 'uuid',
    columns: ['event_booking_issue_alert_preferences.consent_id', 'event_booking_issue_alerts.issue_id'] },
  required: {
    normalTelegramWorker: true, telegram: 'simulated', calendar: 'simulated', postgres: 'real disposable', boundSuppliers: 2,
    currentQuotesBeforeRevision: 2, bookingReviewButtonsPinnedBothQuotes: true, bookingReviewDidNotDispatch: true,
    bookingReviewReplayDidNotSync: true, bookingReviewForeignForwardedStaleDenied: true, approvedCounteroffers: 1, overBudgetBlocked: true,
    bookingPendingAndVerified: true, calendarWrites: 1, runSheetAgreed: true, deliveryAndOwnerReceiptRecorded: true,
    deliveryReferencePrivate: true, deliveryAndReceiptReplayPreserved: true, deliveryIssueBlocksAcknowledgement: true,
    multiplePartyReportsRetained: true, exactIssueReviewedAndResolved: true, staleForeignAndForwardedIssueActionsDenied: true,
    openIssuesVisibleToBothRoles: true, reportedIssuesDoNotAccessCalendarOrContactCounterparty: true,
    receiptPinnedAgreedDeadline: true, statusReadOnlyAndOwnerScoped: true,
  },
};
const invitationHarness = {
  files: ['rehearse-group-invitations.mjs'], user: 'qa_group_invites', database: 'brain_group_invites', port: '55242',
  migration: { proof: 'verifiedMigration042', columns: ['group_meeting_guests.sealed_invite_consent', 'group_meetings.sealed_invitation'] },
  required: {
    realWorker: true, disposablePostgres: true, telegram: 'simulated', calendar: 'simulated',
    guestAccounts: 3, consentingRecipients: 2, optedOutRecipientExcluded: true, consentChangeInvalidatedApproval: true,
    foreignForwardedStaleApprovalsDenied: true, hiddenGuestsVerified: true, lostResponseReconciled: true,
    wrongPrivacyAndRecipientReadbackRejected: true, verifiedReplayReadOnly: true, guestViewsPrivateAndReadOnly: true,
    calendarHolds: 1, invitations: 1, oauth: 1,
  },
};
const groupChangeHarness = {
  files: ['rehearse-group-meeting-changes.mjs'], user: 'qa_group_changes', database: 'brain_group_changes', port: '55243',
  migration: { proof: 'verifiedMigration043', columns: ['group_meetings.sealed_calendar_change'] },
  required: {
    realWorker: true, disposablePostgres: true, verifiedMigration043: true, telegram: 'simulated', calendar: 'simulated',
    guests: 3, invitedGuests: 2, sameCalendarHoldAndGuestSet: true, staleForeignAndForwardedDenied: true,
    lateBusyAndProviderEditBlocked: true, lostMoveAndCancellationReconciled: true, verifiedReplayReadOnly: true,
    privateGuestStatus: true, authenticatedCancellationProof: true, oauth: 1, holds: 1, invitations: 1,
    moves: 2, cancellations: 1, cancellationListings: 2,
  },
};
const eventAvHarness = {
  files: ['rehearse-event-av.mjs'], user: 'qa_event_av', database: 'brain_event_av', port: '55245',
  required: {
    realWorker: true, disposablePostgres: true, telegram: 'simulated', calendar: 'simulated',
    explicitAndNaturalAvSearch: true, officialContacts: 3, otherCityAndRolesExcluded: true, crossRoleBriefEditDenied: true,
    roleAwarePrivateDraft: true, separateOptInIntroduction: true, supplierRequests: 2, consentBindingAndApprovalRequired: true,
    structuredQuotesCompared: 2, oneApprovedCounteroffer: true, overBudgetCounterBlocked: true,
    onePrivateCalendarBookingVerified: true, ownerBookingReceiptExactlyOnce: true, externalProviderRequests: 0,
  },
};
const supplierDirectoryHarness = {
  ...eventAvHarness,
  workflowArgs: ['--supplier-directory'],
  migration: { proof: 'verifiedMigration045',
    columns: ['event_provider_listings.scope_key', 'event_provider_listings.sealed_payload'] },
  required: {
    ...eventAvHarness.required,
    supplierDirectoryPublished: true, directorySearchReadOnly: true,
    naturalAstanaDirectorySearch: true,
    publishedLinksUsedForBooking: true, unlistScopedToDiscovery: true,
    publishedDirectoryOrderCompleted: true,
  },
};
const naturalGroupPollHarness = {
  files: ['rehearse-natural-group-poll.mjs'],
  user: 'qa_natural_group', database: 'brain_natural_group', port: '55246',
  required: {
    normalTelegramWorker: true, postgres: 'real disposable', telegramCalendarGemini: 'simulated',
    createdPolls: 3, guestLinksVerified: 8, directRussianAndMixedVoice: true, slotsMatchLocalDateTime: true,
    guestLinksExcludedFromConversationMemory: true,
    reply429RetriedWithoutAnotherDownloadOrCalendarRead: true, ambiguousAndForwardedRequestsDidNotCreatePoll: true,
    countReplyPreservedOriginalDateAndLinks: true, countPrompt429Retried: true, voiceStartedCountPrompt: true,
    invalidExpiredAndDisconnectedCountRepliesDidNotCreatePoll: true, modelDetourAndSpokenSlashDidNotMutate: true,
    availabilityReads: 3, calendarWrites: 0, guestMessages: 0,
  },
};
const harnesses = new Map([
  [undefined, supplierHarness],
  ['--group-invitations', invitationHarness],
  ['--group-changes', groupChangeHarness],
  ['--event-av', eventAvHarness],
  ['--supplier-directory', supplierDirectoryHarness],
  ['--natural-group-poll', naturalGroupPollHarness],
]);

async function rehearse(bundlePath, harness) {
  const directory = await realpath(bundlePath);
  const { releaseId, platform, image, imageId, sourceFingerprint } = JSON.parse(await readFile(join(directory, 'release.json'), 'utf8'));
  assert.match(releaseId, releasePattern);
  assert.match(platform, /^linux\/(amd64|arm64)$/u);
  const [os, arch] = platform.split('/');
  assert.equal(image, `brain-pilot-release:${releaseId}-${arch}`);
  assert.match(imageId, imageIdPattern);
  assert.match(sourceFingerprint, resourceIdPattern);

  const runId = randomBytes(8).toString('hex');
  const name = `brain-event-bundle-${runId}`;
  const password = randomBytes(24).toString('hex');
  const { files: harnessFiles, user, database: databaseName, port, migration, required, workflowArgs = [] } = harness;
  const database = `postgresql://${user}:${password}@127.0.0.1:${port}/${databaseName}`;
  const label = `${ownershipLabel}=${runId}`;
  async function docker(operation, args, { timeout = 20_000, fixtureEnv = {} } = {}) {
    try {
      const { stdout } = await execute('docker', args, {
        timeout, maxBuffer: 4 * 1024 * 1024, windowsHide: true, env: { ...process.env, ...fixtureEnv },
      });
      return stdout.trim();
    } catch (error) {
      const diagnostic = String(error.stderr || error.stdout || '').trim().replaceAll(password, '[redacted]').slice(-1400);
      throw new Error(`${operation} failed${diagnostic ? `\n${diagnostic}` : ''}`);
    }
  }

  const inspect = async (type, id) => {
    const [record] = JSON.parse(await docker(`Inspect ${type}`, [type, 'inspect', id]));
    assert.ok(record, `Missing ${type} inspection.`);
    return record;
  };
  const imported = await inspect('image', image);
  assert.equal(imported.Id, imageId);
  assert.equal(imported.Os, os);
  assert.equal(imported.Architecture, arch);
  assert.ok(imported.RepoTags?.includes(image));
  assert.equal(imported.Config.Labels['org.brain.release.id'], releaseId);
  assert.equal(imported.Config.Labels['org.brain.release.source'], sourceFingerprint);
  const postgres = await inspect('image', 'postgres:17');
  assert.match(postgres.Id, imageIdPattern);

  const mounts = [];
  for (const file of harnessFiles) {
    const source = fileURLToPath(new URL(file, import.meta.url));
    assert.ok((await lstat(source)).isFile() && !source.includes(','), `Expected a regular rehearsal file at ${source}.`);
    mounts.push('--mount', `type=bind,source=${source},target=/app/scripts/${file},readonly`);
  }

  let networkId;
  const containers = [];
  async function createContainer(role, args, fixtureEnv) {
    const containerName = `${name}-${role}`;
    const id = await docker(`Create ${role} container`, ['create', '--pull=never', '--name', containerName, '--label', label, ...args],
      { fixtureEnv });
    assert.match(id, resourceIdPattern);
    containers.push({ id, name: containerName });
    return id;
  }

  try {
    networkId = await docker('Create internal rehearsal network', ['network', 'create', '--internal', '--label', label, name]);
    assert.match(networkId, resourceIdPattern);
    const network = await inspect('network', networkId);
    assert.equal(network.Internal, true);
    assert.equal(network.Labels[ownershipLabel], runId);

    const dbId = await createContainer('db', ['--network', networkId, '-e', `POSTGRES_USER=${user}`, '-e', `POSTGRES_DB=${databaseName}`,
      '-e', 'POSTGRES_PASSWORD', postgres.Id, 'postgres', '-p', port, '-c', 'listen_addresses=127.0.0.1'], { POSTGRES_PASSWORD: password });
    await docker('Start disposable PostgreSQL', ['start', dbId]);
    const db = await inspect('container', dbId);
    assert.equal(db.Image, postgres.Id);
    assert.equal(Object.keys(db.HostConfig.PortBindings ?? {}).length, 0);
    assert.equal(db.NetworkSettings.Networks[name]?.NetworkID, networkId);
    const readyBy = Date.now() + 35_000;
    for (;;) {
      try {
        await docker('Check fixture PostgreSQL', ['exec', dbId, 'pg_isready', '-h', '127.0.0.1', '-p', port, '-U', user, '-d', databaseName]);
        break;
      } catch (error) {
        if (Date.now() >= readyBy) throw error;
        await delay(500);
      }
    }

    async function runApp(role, args, fixtureEnv, timeout) {
      const appNetwork = `container:${dbId}`;
      const id = await createContainer(role, ['--platform', platform, '--network', appNetwork, '--entrypoint', 'node',
        ...Object.keys(fixtureEnv).flatMap((key) => ['-e', key]), ...args], fixtureEnv);
      const app = await inspect('container', id);
      assert.equal(app.Image, imageId);
      assert.equal(app.HostConfig.NetworkMode, appNetwork);
      assert.equal(Object.keys(app.HostConfig.PortBindings ?? {}).length, 0);
      const expectedMounts = role === 'workflow' ? harnessFiles.map((file) => `/app/scripts/${file}`).sort() : [];
      assert.deepEqual(app.Mounts.map(({ Destination }) => Destination).sort(), expectedMounts);
      assert.ok(app.Mounts.every(({ Type, RW }) => Type === 'bind' && RW === false));
      return docker(`Run ${role}`, ['start', '--attach', id], { timeout });
    }
    await runApp('migrate', [imageId, 'dist/src/migrate.js'], { DATABASE_URL: database }, 80_000);
    if (migration) {
      const expected = migration.columns.map((column) => `'${column}'`).join(', ');
      const columns = await docker(`Verify ${migration.proof}`, ['exec', dbId, 'psql', '-XAtw', '-v', 'ON_ERROR_STOP=1',
        '-p', port, '-U', user, '-d', databaseName, '-c', `
          SELECT table_name || '.' || column_name
          FROM information_schema.columns
          WHERE table_schema = 'public' AND data_type = '${migration.dataType ?? 'bytea'}'
            AND (table_name || '.' || column_name) IN (${expected})
          ORDER BY table_name, column_name`]);
      assert.deepEqual(columns.split(/\r?\n/u).filter(Boolean), migration.columns, `Missing columns for ${migration.proof}.`);
    }
    const workflowTimeout = harness === supplierHarness && arch === 'arm64' ? 420_000 : 240_000;
    const output = await runApp('workflow', [...mounts, imageId, `scripts/${harnessFiles[0]}`, ...workflowArgs],
      { BRAIN_TEST_DATABASE_URL: database }, workflowTimeout);
    const evidence = JSON.parse(output.split(/\r?\n/u).at(-1));
    for (const [key, value] of Object.entries(required)) assert.equal(evidence[key], value, `Unexpected workflow evidence ${key}.`);
    if (harness === supplierHarness) {
      for (const key of ['actualTelegramReminderProcess', 'exactCalendarReads', 'reminders30MinutesBeforeDeadlines',
        'noDuplicateAcrossSchedulerPasses', 'revisedPlanRequiresNewConsent', 'completedMilestoneSuppressed',
        'revokedGoogleReadWithheld', 'fixtureQueueAdvanced']) assert.equal(evidence.bookingReminderEvidence?.[key], true, `Missing reminder evidence ${key}.`);
      assert.equal(evidence.bookingReminderEvidence.roleScopedReceipts, 2);
      assert.deepEqual(evidence.issueAlertEvidence, {
        defaultOff: true, organizerOnlyOptIn: true, earlierConsentAndClosedReportSuppressed: true,
        acceptedAlerts: 1, definitiveRateLimitRetried: true, ownerPrivateRecipient: true, privateReportOmitted: true, calendarRequests: 0,
      });
    }
    return { ...evidence, releaseId, image, imageId, platform, sourceFingerprint, isolatedFixtureNetwork: true,
      ...(migration ? { [migration.proof]: true } : {}) };
  } finally {
    const failures = [];
    for (const { id, name: containerName } of containers.reverse()) {
      try {
        const container = await inspect('container', id);
        assert.equal(container.Name, `/${containerName}`);
        assert.equal(container.Config.Labels[ownershipLabel], runId);
        await docker('Remove own fixture container and volume', ['container', 'rm', '--force', '--volumes', id]);
      } catch (error) {
        failures.push(error.message);
      }
    }
    if (resourceIdPattern.test(networkId ?? '')) {
      try {
        const network = await inspect('network', networkId);
        assert.equal(network.Name, name);
        assert.equal(network.Labels[ownershipLabel], runId);
        assert.equal(Object.keys(network.Containers).length, 0);
        await docker('Remove own fixture network', ['network', 'rm', networkId]);
      } catch (error) {
        failures.push(error.message);
      }
    }
    if (failures.length) throw new Error(`Fixture cleanup failed for ${name}\n${failures.join('\n')}`);
  }
}

try {
  const bundle = process.env.BRAIN_PILOT_BUNDLE_DIR;
  const [flag, ...extra] = process.argv.slice(2);
  const harness = harnesses.get(flag);
  assert.ok(bundle && !extra.length && harness,
    'Set BRAIN_PILOT_BUNDLE_DIR and run node scripts/rehearse-pilot-event-bundle.mjs [--group-invitations | --group-changes | --event-av | --supplier-directory | --natural-group-poll].');
  console.log(JSON.stringify(await rehearse(bundle, harness)));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
