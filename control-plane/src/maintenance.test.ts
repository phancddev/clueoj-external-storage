import { describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import type * as DbModule from './db.js';
import type { JobT } from './schemas.js';
import { MaintenanceScheduler } from './maintenance.js';

const job = { id: 'gc-job' } as JobT;

function dependencies(eligible: boolean) {
  return {
    purgeTerminalJobs: vi.fn().mockResolvedValue(0),
    applyRetention: vi.fn().mockResolvedValue({ gc_marks: 1 }),
    listGcEligible: vi.fn().mockResolvedValue(eligible
      ? [{ id: 'mark-1', sha256: 'a'.repeat(64), object_key: `objects/sha256/aa/${'a'.repeat(64)}` }]
      : []),
    createJob: vi.fn().mockResolvedValue(job),
    setJobPayload: vi.fn().mockResolvedValue(job),
    stableFingerprint: vi.fn().mockReturnValue('fingerprint'),
    scheduleDirtySnapshotBatch: vi.fn().mockResolvedValue([]),
  } satisfies Pick<
    typeof DbModule,
    'purgeTerminalJobs' | 'applyRetention' | 'listGcEligible' | 'createJob' | 'setJobPayload' | 'stableFingerprint' | 'scheduleDirtySnapshotBatch'
  >;
}

describe('maintenance scheduler', () => {
  it('starts backups before the first hourly retention sweep', async () => {
    vi.useFakeTimers();
    const deps = dependencies(false);
    const scheduler = new MaintenanceScheduler({} as Pool, deps);
    try {
      scheduler.start();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(deps.scheduleDirtySnapshotBatch).toHaveBeenCalledOnce();
      expect(deps.purgeTerminalJobs).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(59 * 60_000);
      expect(deps.purgeTerminalJobs).toHaveBeenCalledOnce();
    } finally {
      await scheduler.stop();
      vi.useRealTimers();
    }
  });

  it('applies retention without creating an empty GC job', async () => {
    const deps = dependencies(false);
    const scheduler = new MaintenanceScheduler({} as Pool, deps);

    await scheduler.runOnce();

    expect(deps.purgeTerminalJobs).toHaveBeenCalledOnce();
    expect(deps.applyRetention).toHaveBeenCalledOnce();
    expect(deps.listGcEligible).toHaveBeenCalledWith(expect.anything(), 1);
    expect(deps.createJob).not.toHaveBeenCalled();
  });

  it('coalesces eligible work through the global GC job queue', async () => {
    const deps = dependencies(true);
    const scheduler = new MaintenanceScheduler({} as Pool, deps);

    await scheduler.runOnce();

    expect(deps.createJob).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      jobType: 'gc_collect',
      problemId: null,
      targetGeneration: null,
      leaseOwner: 'system',
    }));
    expect(deps.setJobPayload).toHaveBeenCalledWith(expect.anything(), 'gc-job', { limit: 500 });
  });

  it('reschedules dirty problem backups each reschedule tick', async () => {
    const deps = dependencies(false);
    deps.scheduleDirtySnapshotBatch = vi.fn().mockResolvedValue([
      { problem_id: 'p1', scan_job_id: 's1', snapshot_job_id: 'n1' },
    ]);
    const scheduler = new MaintenanceScheduler({} as Pool, deps);

    await scheduler.runRescheduleOnce();

    expect(deps.scheduleDirtySnapshotBatch).toHaveBeenCalledWith(expect.anything(), 'maintenance-reschedule', 200);
  });

  it('keeps the reschedule loop alive when the batch scheduler errors', async () => {
    const deps = dependencies(false);
    deps.scheduleDirtySnapshotBatch = vi.fn().mockRejectedValue(new Error('db down'));
    const scheduler = new MaintenanceScheduler({} as Pool, deps);

    await expect(scheduler.runRescheduleOnce()).resolves.toBeUndefined();
  });
});
