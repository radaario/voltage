import { config as appConfig } from "@voltage/core/config";
import { HTTPS_TYPES } from "@voltage/core/constants";
import type { JobNotification } from "@voltage/core/types";

import { database, stats, logger } from "@voltage/utils";
import { uukey, getNow, addNow, sanitizeData } from "@voltage/utils";

import axios from "axios";
import { SNSClient, PublishCommand } from "@aws-sdk/client-sns";

database.config(appConfig.database);

// DB columns hold JSON strings; values read back from the queue are already serialized
const serializeJSON = (value: any): string | null => {
	if (value === null || value === undefined) return null;
	return typeof value === "string" ? value : JSON.stringify(value);
};

const parseJSON = (value: any): any => {
	if (typeof value !== "string") return value ?? null;

	try {
		return JSON.parse(value);
	} catch {
		return null;
	}
};

const serializeNotification = (notification: any): any => ({
	...notification,
	config: serializeJSON(notification.config),
	payload: serializeJSON(notification.payload),
	outcome: serializeJSON(notification.outcome)
});

export async function createJobNotification(job: any, jobStatus: string): Promise<any> {
	if (!job.notification || !job.notification.type) {
		return { status: "SKIPPED" };
	}

	let jobNotificationNotifyOn = appConfig.jobs.notifications.notify_on ? appConfig.jobs.notifications.notify_on.split(",") : [];
	if (job.notification && job.notification.notify_on && Array.isArray(job.notification.notify_on)) {
		jobNotificationNotifyOn = job.notification.notify_on;
	}

	if (jobNotificationNotifyOn && !jobNotificationNotifyOn.includes(jobStatus)) {
		return { status: "SKIPPED" };
	}

	logger.setMetadata("NOTIFIER", { instance_key: job.instance_key, worker_key: job.worker_key, job_key: job.key });

	const sanitizedJob = sanitizeData({ ...job, status: jobStatus });
	const now = getNow();

	let notifyOutcome = await notify(job.notification, sanitizedJob);

	let notification: any = {
		key: uukey(),
		instance_key: job.instance_key,
		worker_key: job.worker_key,
		job_key: job.key,
		priority: job.priority ?? 1000,
		config: job.notification || null,
		payload: sanitizedJob || null,
		outcome: notifyOutcome || null,
		status: notifyOutcome.status || "FAILED",
		updated_at: now,
		created_at: now,
		try_max: appConfig.jobs.notifications.try || 3, // default 3
		try_count: 1,
		retry_in: appConfig.jobs.notifications.retry_in || 1 * 60 * 1000, // in milliseconds, default 1 minute
		retry_at: null
	};

	if (job?.notification?.try && parseInt(job.notification.try) > 0) notification.try_max = parseInt(job.notification.try);
	if (notification.try_max < 1) notification.try_max = 1;
	if (notification.try_max > appConfig.jobs.notifications.try_max) notification.try_max = appConfig.jobs.notifications.try_max;

	if (job.notification?.retry_in && parseInt(job.notification.retry_in) > 0) notification.retry_in = parseInt(job.notification.retry_in);
	if (notification.retry_in < 1 * 1000) notification.retry_in = 1 * 1000;
	if (notification.retry_in > appConfig.jobs.notifications.retry_in_max)
		notification.retry_in = appConfig.jobs.notifications.retry_in_max;

	const notificationStats = {
		notifications_created_count: 1,
		notifications_sent_count: 0,
		notifications_retried_count: 0,
		notifications_failed_count: 0
	};

	if (notification.status === "SUCCESSFUL") {
		notificationStats.notifications_sent_count = 1;
		/* ! */
	} else if (notification.status === "FAILED") {
		if (notification.try_count < notification.try_max) {
			notification.status = "RETRYING";
			notification.retry_at = addNow(notification.retry_in, "milliseconds");

			// JOB: NOTIFICATION: QUEUE: INSERT
			try {
				await database.table("jobs_notifications_queue").insert(serializeNotification(notification)); // .onConflict('key').merge();
			} catch (error: Error | any) {
				logger.console("NOTIFIER", "ERROR", "Failed to insert notification queue!", { ...error });
			}

			notificationStats.notifications_retried_count = 1;
		} else {
			notificationStats.notifications_failed_count = 1;
			/* ! */
		}
	}

	/*
	if (["SUCCESSFUL", "FAILED"].includes(notification.status)) {
		try {
			// JOB: NOTIFICATION: QUEUE: DELETE
			// await database.table('jobs_notifications_queue').where('key', notification.key).delete();
			// await database.table('jobs_notifications').where('job_key', notification.job_key).whereIn('status', ['PENDING', 'RETRYING']).update({status: 'SKIPPED'});
		} catch (error: Error | any) {}
	}
	*/

	try {
		// JOB: NOTIFICATION: INSERT
		await database.table("jobs_notifications").insert(serializeNotification(notification));
	} catch (error: Error | any) {
		logger.console("NOTIFIER", "ERROR", "Failed to create job notification record!", { notification_key: notification.key, ...error });
		notifyOutcome = { status: "FAILED", error: { message: error.message || "Unknown error occurred!" } }; // , outcome: notifyOutcome
		notificationStats.notifications_failed_count = 1;
	}

	try {
		await stats.update(notificationStats);
	} catch (error: Error | any) {
		logger.console("NOTIFIER", "ERROR", "Failed to update notification stats!", { ...error });
	}

	return notifyOutcome;
}

export async function retryJobNotification(notification: any): Promise<any> {
	logger.setMetadata("NOTIFIER", {
		instance_key: notification.instance_key,
		worker_key: notification.worker_key,
		job_key: notification.job_key
	});

	logger.console("NOTIFIER", "INFO", "Retrying job notification...", { notification_key: notification.key });

	const notificationStats = {
		notifications_retried_count: 0,
		notifications_sent_count: 0,
		notifications_failed_count: 0
	};

	let notifyOutcome = await notify(parseJSON(notification.config), parseJSON(notification.payload));

	try {
		notification.status = notifyOutcome.status || "FAILED";
		notification.try_count = (notification.try_count || 1) + 1;
		notification.updated_at = getNow();
		notification.outcome = notifyOutcome;
		notification.retry_at = null;

		if (notification.status === "SUCCESSFUL") {
			notificationStats.notifications_sent_count = 1;
			/* ! */
		} else if (notification.status === "FAILED") {
			if (notification.try_count < notification.try_max) {
				notification.status = "RETRYING";
				notification.retry_at = addNow(notification.retry_in, "milliseconds");

				// JOB: NOTIFICATION: QUEUE: UPDATE OR INSERT
				try {
					await database.table("jobs_notifications_queue").insert(serializeNotification(notification)).onConflict("key").merge();
				} catch (error: Error | any) {}

				notificationStats.notifications_retried_count = 1;
			} else {
				notificationStats.notifications_failed_count = 1;
				/* ! */
			}
		}

		if (["SUCCESSFUL", "FAILED"].includes(notification.status)) {
			try {
				// JOB: NOTIFICATION: QUEUE: DELETE
				await database.table("jobs_notifications_queue").where("key", notification.key).delete();
				// await database.table('jobs_notifications').where('job_key', notification.job_key).whereIn('status', ['PENDING', 'RETRYING']).update({ status: 'SKIPPED' });
			} catch (error: Error | any) {}
		}

		// JOB: NOTIFICATION: UPDATE
		await database.table("jobs_notifications").where("key", notification.key).update(serializeNotification(notification));

		if (notifyOutcome.status === "SUCCESSFUL") {
			notifyOutcome = { status: "SUCCESSFUL" };
		} else {
			notifyOutcome.error = { message: notifyOutcome.error?.message || "Unknown error occurred!" };
		}
	} catch (error: Error | any) {
		logger.console("NOTIFIER", "ERROR", "Failed to retry job notification!", { notification_key: notification.key, ...error });
		notifyOutcome.error = { message: error.message || "Unknown error occurred!" };
		notificationStats.notifications_failed_count = 1;
	}

	try {
		await stats.update(notificationStats);
	} catch (error: Error | any) {
		logger.console("NOTIFIER", "ERROR", "Failed to update notification stats!", { ...error });
	}

	return notifyOutcome;
}

export async function notify(config: JobNotification, payload: any): Promise<any> {
	let outcome: any = {
		status: "FAILED"
	};

	try {
		if (HTTPS_TYPES.includes(config.type as any)) {
			// HTTP/HTTPS notification
			outcome = await notifyHttp(config, payload);
		} else if (config.type === "AWS_SNS") {
			// AWS SNS notification
			outcome = await notifySns(config, payload);
		} else {
			throw new Error("Unknown notification type!");
		}
	} catch (error: Error | any) {
		logger.console("NOTIFIER", "WARNING", "Notification couldn't be sent!", { ...error });
		outcome.error = { message: error.message || "Unknown error occurred!" };
	}

	return outcome;
}

async function notifyHttp(config: any, payload: any): Promise<any> {
	const method = config.method || "POST";
	const headers = {
		"Content-Type": "application/json",
		"User-Agent": `${appConfig.name}/${appConfig.version}`,
		...(config.headers || {})
	};

	let timeout = config.timeout || appConfig.jobs.notifications.timeout;
	if (timeout < 1) timeout = 1;
	if (timeout > appConfig.jobs.notifications.timeout_max) timeout = appConfig.jobs.notifications.timeout_max;

	const requestConfig: any = {
		method,
		headers,
		timeout
	};

	if (method === "GET") {
		// For GET requests, append payload as query parameters
		const params = new URLSearchParams();
		Object.entries(payload as any).forEach(([key, value]) => {
			if (value !== undefined && value !== null) {
				params.append(key, String(value));
			}
		});
		requestConfig.url = `${config.url}?${params.toString()}`;
	} else {
		// For POST/PUT requests, send as JSON body
		requestConfig.url = config.url;
		requestConfig.data = payload;
	}

	const response = await axios.request(requestConfig);

	const isSuccessful = response.status >= 200 && response.status < 300;

	let outcome: any = {
		status: isSuccessful ? "SUCCESSFUL" : "FAILED",
		http_status_code: response.status
	};

	if (!isSuccessful) outcome.error = { message: response.statusText || "Unknown error occurred!" };
	if (response.headers) outcome.header = response.headers;
	if (response.data) outcome.body = response.data;

	return outcome;
}

async function notifySns(config: any, payload: any): Promise<any> {
	const snsClient = new SNSClient({
		region: config.region,
		credentials: {
			accessKeyId: config.access_key,
			secretAccessKey: config.access_secret
		}
	});

	// Always include full payload with metadata
	const command = new PublishCommand({
		TopicArn: config.topic,
		Message: JSON.stringify(payload),
		Subject: `Job ${(payload as any)?.status || "update"}`
	});

	const response = await snsClient.send(command);

	let outcome: any = {
		status: response.$metadata.httpStatusCode === 200 ? "SUCCESSFUL" : "FAILED",
		http_status_code: response.$metadata.httpStatusCode
	};

	if (response.$metadata.httpStatusCode !== 200) outcome.error = { message: "Unknown error occurred!" }; // response.$metadata?.httpStatusText
	if (response.MessageId) outcome.message_id = response.MessageId;

	return outcome;
}
