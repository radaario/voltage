import { config as appConfig } from "@voltage/core/config";
import { database, logger, storage, subtractNow } from "@voltage/utils";

// Jobs in these statuses are never processed again, so they expire after the jobs retention
const FINALIZED_JOB_STATUSES = ["COMPLETED", "FAILED", "TIMEOUT", "CANCELLED", "DELETED"];

export const cleanupCompletedJobs = async (): Promise<void> => {
	if (appConfig.jobs.retention > 0) {
		// JOBs: CLEANUP
		logger.console("INSTANCE", "INFO", "Cleaning up completed jobs...");

		const retentionCutoff = subtractNow(appConfig.jobs.retention || 7 * 24 * 60 * 60 * 1000, "milliseconds"); // in milliseconds, default 7 days

		const jobsToHardDelete = await database
			.table("jobs")
			.select("key")
			.whereIn("status", FINALIZED_JOB_STATUSES)
			.where(function () {
				// Soft-deleted (and some failed) jobs may have no completed_at
				this.where("completed_at", "<=", retentionCutoff).orWhere(function () {
					this.whereNull("completed_at").where("updated_at", "<=", retentionCutoff);
				});
			});

		const jobsKeysToHardDelete = jobsToHardDelete.map((r: any) => r.key);

		if (jobsKeysToHardDelete.length > 0) {
			// Delete job folders/objects via unified storage facade
			for (const job_key of jobsKeysToHardDelete) {
				try {
					await storage.delete(`/jobs/${job_key}`);
				} catch (error: Error | any) {}
			}

			await database.table("jobs").whereIn("key", jobsKeysToHardDelete).delete();
			await database.table("jobs_queue").whereIn("key", jobsKeysToHardDelete).delete();
			await database.table("jobs_outputs").whereIn("job_key", jobsKeysToHardDelete).delete();
			await database.table("jobs_notifications").whereIn("job_key", jobsKeysToHardDelete).delete();
			await database.table("jobs_notifications_queue").whereIn("job_key", jobsKeysToHardDelete).delete();
			await database.table("logs").whereIn("job_key", jobsKeysToHardDelete).delete();

			logger.console("INSTANCE", "INFO", "Jobs cleaning completed!", { count: jobsKeysToHardDelete.length });
		}
	}
};

export const cleanupStats = async (): Promise<void> => {
	// STATs: CLEANUP
	if ((appConfig.stats.retention || 365 * 24 * 60 * 60 * 1000) > 0) {
		// in milliseconds, default 365 days
		logger.console("INSTANCE", "INFO", "Cleaning stats...");

		await database
			.table("stats")
			.where("date", "<=", subtractNow(appConfig.stats.retention || 365 * 24 * 60 * 60 * 1000, "milliseconds"))
			.delete(); // in milliseconds, default 365 days

		logger.console("INSTANCE", "INFO", "Stats cleaning completed!");
	}
};

export const cleanupLogs = async (): Promise<void> => {
	// LOGS: CLEANUP
	if ((appConfig.logs.retention || 60 * 60 * 1000) > 0) {
		// in milliseconds, default 1 hour
		logger.console("INSTANCE", "INFO", "Cleaning logs...");

		const retentionCutoff = subtractNow(appConfig.logs.retention || 60 * 60 * 1000, "milliseconds");

		// General logs (job logs are deleted together with their job)
		await database.table("logs").where("created_at", "<=", retentionCutoff).where("job_key", null).delete();

		// Orphan job logs whose job no longer exists would otherwise never be deleted
		await database
			.table("logs")
			.where("created_at", "<=", retentionCutoff)
			.whereNotNull("job_key")
			.whereNotIn("job_key", database.table("jobs").select("key"))
			.delete();

		logger.console("INSTANCE", "INFO", "Logs cleaning completed!");
	}
};
