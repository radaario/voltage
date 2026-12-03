// import "dotenv/config";
import { config as appConfig } from "@voltage/core/config";
import { storage, database, logger, getInstanceKey, getInstanceSpecs, getNow } from "@voltage/utils";

import { WorkersProcessMap } from "@/types/index.js";
import { restartInstance } from "@/services/instances.service.js";
import { maintainInstancesAndWorkers } from "@/services/maintenance.service.js";
import { timeoutQueuedJobs, enqueuePendingJobs, processJobsQueue, timeoutProcessingJobs } from "@/services/jobs.service.js";
import { processJobsNotifications } from "@/services/notifications.service.js";
import { cleanupCompletedJobs, cleanupStats, cleanupLogs } from "@/services/cleanup.service.js";
import { terminateInstanceWorkers, releaseCrashedJobs } from "@/services/workers.service.js";

const selfInstanceKey = getInstanceKey();
const workersProcessMap: WorkersProcessMap = new Map();

async function processJobs(): Promise<void> {
	try {
		// JOBs: PENDINGs
		logger.console("INSTANCE", "INFO", "Enqueuing pending jobs...");

		await timeoutQueuedJobs();
		await enqueuePendingJobs();

		// JOBs: QUEUEDs: PROCESSING
		logger.console("INSTANCE", "INFO", "Processing jobs queue...");

		await processJobsQueue(workersProcessMap);

		// JOBs: TIMEOUTs
		logger.console("INSTANCE", "INFO", "Jobs are timing out...");

		await timeoutProcessingJobs();
	} catch (error: Error | any) {
		await logger.insert("INSTANCE", "ERROR", "Processing jobs failed!", { ...error });
	}

	if (!isShuttingDown) setTimeout(() => processJobs(), appConfig.jobs.process_interval || 10000); // default 10 seconds
}

async function processNotificationsQueue(): Promise<void> {
	try {
		// JOBs: NOTIFICATIONs: PROCESSING
		logger.console("INSTANCE", "INFO", "Processing jobs notifications queue...");

		await processJobsNotifications();
	} catch (error: Error | any) {
		await logger.insert("INSTANCE", "ERROR", "Processing jobs notifications failed!", { ...error });
	}

	if (!isShuttingDown) setTimeout(() => processNotificationsQueue(), appConfig.jobs.notifications.process_interval || 60000); // default 1 minute
}

async function cleanup() {
	try {
		await cleanupCompletedJobs();
		await cleanupStats();
		await cleanupLogs();
	} catch (error: Error | any) {
		await logger.insert("INSTANCE", "ERROR", "Cleanup failed!", { ...error });
	}

	if (!isShuttingDown) setTimeout(() => cleanup(), appConfig.database.cleanup_interval || 60 * 60 * 1000); // in milliseconds, default 1 hour
}

async function maintenanceLoop() {
	try {
		if (!isShuttingDown) await maintainInstancesAndWorkers([...workersProcessMap.keys()]);
	} catch (error: Error | any) {
		await logger.insert("INSTANCE", "ERROR", "Maintaining instances and workers failed!", { ...error });
	}

	if (!isShuttingDown) setTimeout(() => maintenanceLoop(), appConfig.runtime.maintain_interval || 60000);
}

process.on("SIGINT", (signal) => gracefulShutdown(signal));
process.on("SIGTERM", (signal) => gracefulShutdown(signal));
process.on("SIGQUIT", (signal) => gracefulShutdown(signal));

let isShuttingDown = false;

const gracefulShutdown = async (signal: string) => {
	if (isShuttingDown) return;
	isShuttingDown = true;

	await logger.insert("INSTANCE", "INFO", `Runtime received :signal, shutting down gracefully!`, { signal });

	const now = getNow();

	// WORKERs: KILL running worker processes and put their jobs back to the queue (or fail them when no tries are left)
	const runningWorkerKeys = [...workersProcessMap.keys()];
	let runningJobKeys: string[] = [];

	// Read the running jobs before killing, since a worker's exit handler clears its job_key
	if (runningWorkerKeys.length > 0) {
		try {
			// Worker rows hold the job each running child is processing (jobs.worker_key may be stale from earlier attempts)
			const runningWorkers = await database
				.table("instances_workers")
				.select("job_key")
				.where("instance_key", selfInstanceKey)
				.whereIn("key", runningWorkerKeys)
				.whereNotNull("job_key");

			runningJobKeys = runningWorkers.map((r: any) => r.job_key);
		} catch (error: Error | any) {
			await logger.insert("INSTANCE", "ERROR", "Failed to select running jobs during shutdown!", { ...error });
		}
	}

	for (const child of workersProcessMap.values()) {
		try {
			child.kill("SIGTERM");
		} catch (error: Error | any) {}
	}

	await releaseCrashedJobs(runningJobKeys, { message: "The job was interrupted because the instance was shutdown!", signal });

	// DB: WORKERs: UPDATE
	await terminateInstanceWorkers(selfInstanceKey, signal);

	// DB: INSTANCE: UPDATE
	try {
		await database
			.table("instances")
			.where("key", selfInstanceKey)
			.update({
				specs: JSON.stringify(getInstanceSpecs()),
				status: "OFFLINE",
				updated_at: now,
				outcome: JSON.stringify({ message: "The instance has gone offline due to shutdown!", signal })
			});
	} catch (error: Error | any) {
		await logger.insert("INSTANCE", "ERROR", "Failed to update instance during shutdown!", { ...error });
	}

	await logger.insert("INSTANCE", "INFO", "Runtime shutdown completed!");

	process.exit(0);
};

async function init() {
	logger.setMetadata("INSTANCE", { instance_key: selfInstanceKey });
	await storage.config(appConfig.storage);
	database.config(appConfig.database);
	await database.verifySchemaExists();

	await logger.insert("INSTANCE", "INFO", "Starting runtime service...");

	try {
		const selfInstance = await database.table("instances").where("key", selfInstanceKey).first();
		await restartInstance(selfInstanceKey, selfInstance);

		await maintenanceLoop();
		await processJobs();
		await processNotificationsQueue();
		await cleanup();
	} catch (error: Error | any) {
		await logger.insert("INSTANCE", "ERROR", "Failed to start runtime service!", { ...error });
		throw error;
	}
}

init().catch((error: Error | any) => {
	// Final catch to avoid unhandled rejections
	logger.console("INSTANCE", "ERROR", "Runtime initialization failed!", { ...error });
});
