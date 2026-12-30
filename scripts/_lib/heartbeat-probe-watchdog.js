// The caller owns retirement policy. Never infer it from a disabled job,
// a missing inventory entry or the validator's own requested mode.
export function auditRetiredHeartbeatProbe(report) {
  const count = report?.heartbeatCronAttempts;
  if (count === 0) return [];
  if (!Number.isSafeInteger(count) || count < 0) {
    return [{ code: 'WD-CRON-PROBE-UNVERIFIED', level: 'warn',
      message: 'Validator did not report a valid heartbeat cron attempt count' }];
  }
  return [{ code: 'WD-CRON-RETIRED-PROBE', level: 'error',
    message: 'Validator attempted a retired heartbeat cron probe', details: { attempts: count } }];
}
