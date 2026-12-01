import { config as appConfig } from "@voltage/core/config";
import { database, logger, stats, getInstanceKey, getNow, subtractNow } from "@voltage/utils";
import { createJobNotification } from "@/worker/notifier.js";

import { WorkersProcessMap } from "@/types/index.js";
import { spawnInstanceWorkerForJob } from "@/services/workers.service.js";

const selfInstanceKey = getInstanceKey();

const parseJSON = (value: any): any => {
	if (typeof value !== "string") return value ?? null;

	try {
		return JSON.parse(value);
	} catch {
		return null;
	}
};

export const timeoutQueuedJobs = async (): Promise<void> => {
	if (!appConfig.jobs.queue_timeout) return;

	const now = getNow();

	try {
		const timedOutJobs = await database
			.table("jobs")
			.select("key")
			.where("status", "QUEUED")
			.where("updated_at", "<=", subtractNow(appConfig.jobs.queue_timeout || 5 * 60 * 1000, "milliseconds")); // in milliseconds, default 5 minutes

		const timedOutJobsKeys = timedOutJobs.map((r: any) => r.key).filter(Boolean);
		if (timedOutJobsKeys.length === 0) return;

		// Skip jobs whose queue entry is locked, a worker is being spawned for them right now
		const lockedQueuedJobs = await database.table("jobs_queue").select("key").whereIn("key", timedOutJobsKeys).whereNotNull("locked_by");
		const lockedQueuedJobsKeys = new Set(lockedQueuedJobs.map((r: any) => r.key));
		const jobsKeysToTimeout = timedOutJobsKeys.filter((key: string) => !lockedQueuedJobsKeys.has(key));
		if (jobsKeysToTimeout.length === 0) return;

		// JOBs: QUEUEs: DELETE (stale entries would otherwise spawn a duplicate worker for the same job)
		await database.table("jobs_queue").whereIn("key", jobsKeysToTimeout).whereNull("locked_by").delete();

		// JOBs: QUEUEs: TIMEOUT
		await database
			.table("jobs")
			.whereIn("key", jobsKeysToTimeout)
			.where("status", "QUEUED")
			.update({
				outcome: database.knex.raw("CASE WHEN ?? >= ?? THEN ? ELSE ?? END", [
					"try_count",
					"try_max",
					JSON.stringify({ message: "Job queue didn't processed and it failed!" }),
					"outcome"
				]),
				status: database.knex.raw("CASE WHEN ?? < ?? THEN 'PENDING' ELSE 'FAILED' END", ["try_count", "try_max"]),
				started_at: null,
				completed_at: null,
				updated_at: now,
				locked_by: null,
				retry_at: null
			});
	} catch (error: Error | any) {
		await logger.insert("INSTANCE", "ERROR", "Failed to timeout queued jobs!", { ...error });
	}
};

export const enqueuePendingJobs = async (): Promise<void> => {
	const now = getNow();

	try {
		// JOBs: PENDINGs: LOCK
		await database
			.table("jobs")
			// .where('try_count', '<', 'try_max')
			.where(function () {
				this.where("status", "PENDING").orWhere(function () {
					this.where("status", "RETRYING").where("retry_at", "<=", now);
				});
			})
			.where("locked_by", null)
			.orderBy("priority", "asc")
			.orderBy("created_at", "asc")
			.limit(appConfig.jobs.enqueue_limit || 10) // default 10
			.update({ updated_at: now, locked_by: selfInstanceKey });
	} catch (error: Error | any) {
		await logger.insert("INSTANCE", "ERROR", "Failed to select pending jobs!", { ...error });
	}

	try {
		// JOBs: PENDINGs: SELECT LOCKEDs
		const pendingJobs = await database.table("jobs").where("locked_by", selfInstanceKey);

		for (const pendingJob of pendingJobs) {
			pendingJob.try_count = pendingJob.try_count + 1;

			// JOB: UPDATE: QUEUED
			await database.table("jobs").where("key", pendingJob.key).update({
				status: "QUEUED",
				updated_at: now,
				locked_by: null,
				try_count: pendingJob.try_count
			});

			// JOB: QUEUE: INSERT
			await database
				.table("jobs_queue")
				.insert({
					key: pendingJob.key,
					priority: pendingJob.priority,
					created_at: pendingJob.created_at
				})
				.then(async (result) => {
					// Rows are raw DB records; JSON columns must be parsed for the notifier (otherwise `notification.type` is undefined)
					await createJobNotification(
						{
							...pendingJob,
							config: parseJSON(pendingJob.config),
							input: parseJSON(pendingJob.input),
							destination: parseJSON(pendingJob.destination),
							notification: parseJSON(pendingJob.notification),
							metadata: parseJSON(pendingJob.metadata),
							outcome: parseJSON(pendingJob.outcome),
							status: "QUEUED"
						},
						"QUEUED"
					);
					await logger.insert("INSTANCE", "INFO", "Pending job successfully queued!", { job_key: pendingJob.key });
				})
				.catch(async (error: Error | any) => {
					// JOB: UPDATE: PENDING || FAILED
					await database
						.table("jobs")
						.where("key", pendingJob.key)
						.update({
							outcome: JSON.stringify({ message: "Enqueuing pending job failed!" }),
							status: pendingJob.try_count < pendingJob.try_max ? "PENDING" : "FAILED",
							updated_at: now,
							locked_by: null
							// try_count: pendingJob.try_count
						});

					await logger.insert("INSTANCE", "ERROR", "Enqueuing pending job failed!", { job_key: pendingJob.key, ...error });
				});
		}

		// JOBs: PENDINGs: RELEASE
		await database.table("jobs").where("locked_by", selfInstanceKey).update({ updated_at: now, locked_by: null });
	} catch (error: Error | any) {
		await logger.insert("INSTANCE", "ERROR", "Failed to enqueuing pending jobs!", { ...error });
	}
};

export const processJobsQueue = async (workersProcessMap: WorkersProcessMap): Promise<void> => {
	const now = getNow();

	const idleWorkers = (
		await database.table("instances_workers").where("instance_key", selfInstanceKey).where("status", "IDLE").orderBy("index", "asc")
	).filter((worker: any) => !workersProcessMap.has(worker.key)); // a timed-out worker may be IDLE in DB while its process is still alive

	if (idleWorkers.length > 0) {
		try {
			// JOBs: QUEUEDs: LOCK
			await database
				.table("jobs_queue")
				.where("locked_by", null)
				.update({ locked_by: selfInstanceKey })
				.orderBy("priority", "asc")
				.orderBy("created_at", "asc")
				.limit(idleWorkers.length);

			// JOBs: QUEUEDs: LOCKEDs (some databases ignore LIMIT on UPDATE, so never take more jobs than idle workers)
			const queuedJobs = (
				await database.table("jobs_queue").where("locked_by", selfInstanceKey).orderBy("priority", "asc").orderBy("created_at", "asc")
			).slice(0, idleWorkers.length);

			for (let index = 0; index < queuedJobs.length; index++) {
				const idleWorker = idleWorkers[index];
				const queuedJob = queuedJobs[index];

				try {
					await logger.insert("INSTANCE", "INFO", "Spawning worker for job...", {
						worker_key: idleWorker.key,
						job_key: queuedJob.key
					});

					// WORKER: UPDATE: BUSY
					await database
						.table("instances_workers")
						.where("key", idleWorker.key)
						.update({ status: "BUSY", job_key: queuedJob.key, updated_at: now });

					// JOB: UPDATE: prevent queue timeout from re-enqueuing it before the worker starts
					await database
						.table("jobs")
						.where("key", queuedJob.key)
						.update({ instance_key: selfInstanceKey, worker_key: idleWorker.key, updated_at: now });

					await spawnInstanceWorkerForJob(workersProcessMap, selfInstanceKey, idleWorker.key, queuedJob.key);

					// JOB: QUEUE: DELETE
					await database.table("jobs_queue").where("key", queuedJob.key).delete();

					await logger.insert("INSTANCE", "INFO", "Spawned worker for job...", {
						worker_key: idleWorker.key,
						job_key: queuedJob.key
					});
				} catch (error: Error | any) {
					// WORKER: UPDATE: BUSY
					await database.table("instances_workers").where("key", idleWorker.key).update({ status: "IDLE", updated_at: now });

					await logger.insert("INSTANCE", "ERROR", "Failed to spawn worker for job!", {
						worker_key: idleWorker.key,
						job_key: queuedJob.key,
						...error
					});
				}
			}

			// JOBs: QUEUEDs: RELEASE
			await database.table("jobs_queue").where("locked_by", selfInstanceKey).update({ locked_by: null });
		} catch (error: Error | any) {
			await logger.insert("INSTANCE", "ERROR", "Failed to poll jobs!", { ...error });
		}
	}
};

export const timeoutProcessingJobs = async (): Promise<void> => {
	if (appConfig.jobs.process_timeout > 0) {
		const now = getNow();

		try {
			// Waiting states are excluded: PENDING/RETRYING jobs may legitimately wait longer than the process timeout (e.g. retry_in), QUEUED is handled by the queue timeout
			const notProcessingStatuses = ["COMPLETED", "CANCELLED", "DELETED", "FAILED", "TIMEOUT", "PENDING", "RETRYING", "QUEUED"];

			const timeoutedJobs = await database
				.table("jobs")
				.whereNotIn("status", notProcessingStatuses)
				.where("updated_at", "<=", subtractNow(appConfig.jobs.process_timeout || 30 * 60 * 1000, "milliseconds")) // in milliseconds, default 30 minutes
				.where("try_count", ">", 0);

			const timeoutedJobsKeys = timeoutedJobs.map((r: any) => r.key).filter(Boolean);
			if (timeoutedJobsKeys.length === 0) return;

			await database
				.table("jobs")
				.whereIn("key", timeoutedJobsKeys)
				.whereNotIn("status", notProcessingStatuses)
				.update({
					outcome: JSON.stringify({ message: "Job processing timed out!" }),
					status: "TIMEOUT",
					progress: 0.0,
					completed_at: now,
					updated_at: now
				});

			const timeoutedJobsOutputs = await database
				.table("jobs_outputs")
				.whereIn("job_key", timeoutedJobsKeys)
				.whereNotIn("status", ["COMPLETED", "CANCELLED", "DELETED", "FAILED", "TIMEOUT"]);

			const timeoutedJobsOutputsKeys = timeoutedJobsOutputs.map((r: any) => r.key).filter(Boolean);

			await database
				.table("jobs_outputs")
				.whereIn("key", timeoutedJobsOutputsKeys)
				.update({
					outcome: JSON.stringify({ message: "Job processing timed out!" }),
					status: "TIMEOUT",
					completed_at: now,
					updated_at: now
				});

			await stats.update({
				inputs_failed_count: timeoutedJobsKeys.length,
				// inputs_failed_duration: 0.0,
				outputs_failed_count: timeoutedJobsOutputs.length
				// outputs_failed_duration: 0.0,
			});
		} catch (error: Error | any) {
			await logger.insert("INSTANCE", "ERROR", "Jobs could not be timed out!", { ...error });
		}
	}
};
