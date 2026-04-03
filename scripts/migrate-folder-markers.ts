/**
 * One-time migration script: create canonical trailing-slash folder markers
 * for pre-existing r2-webdav folders (non-slash keys with resourcetype metadata).
 *
 * Run via: wrangler dev scripts/migrate-folder-markers.ts
 * Then:    curl -X POST http://localhost:8787/admin/migrate
 *
 * Or deploy temporarily and hit the endpoint with auth.
 */

interface Env {
	bucket: R2Bucket;
	USERNAME: string;
	PASSWORD: string;
}

async function migrateFolderMarkers(bucket: R2Bucket): Promise<string[]> {
	const log: string[] = [];
	let cursor: string | undefined;
	let scanned = 0;
	let migrated = 0;
	let skipped = 0;

	do {
		const listed = await bucket.list({
			cursor,
			// @ts-ignore — include is valid per R2 docs but not in all type defs
			include: ['customMetadata'],
		});

		for (const object of listed.objects) {
			scanned++;

			// Skip objects that are already trailing-slash keys
			if (object.key.endsWith('/')) continue;

			// Only process legacy folder markers
			if (object.customMetadata?.resourcetype !== '<collection />') continue;

			const canonicalKey = object.key + '/';

			// Idempotency: check if canonical key already exists
			const existing = await bucket.head(canonicalKey);
			if (existing) {
				skipped++;
				log.push(`Skipped (already exists): ${object.key} -> ${canonicalKey}`);
				continue;
			}

			// Create the canonical trailing-slash marker
			await bucket.put(canonicalKey, new Uint8Array(), {
				customMetadata: {
					resourcetype: '<collection />',
					schema_version: '1',
				},
			});

			migrated++;
			log.push(`Migrated: ${object.key} -> ${canonicalKey}`);
		}

		cursor = listed.truncated ? listed.cursor : undefined;
	} while (cursor);

	log.push(`\nDone. Scanned: ${scanned}, Migrated: ${migrated}, Skipped: ${skipped}`);
	return log;
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const url = new URL(request.url);

		if (url.pathname !== '/admin/migrate' || request.method !== 'POST') {
			return new Response('POST /admin/migrate to run migration', { status: 404 });
		}

		// Basic auth check
		const auth = request.headers.get('Authorization');
		if (auth) {
			const [scheme, encoded] = auth.split(' ');
			if (scheme === 'Basic') {
				const decoded = atob(encoded);
				const [user, pass] = decoded.split(':');
				if (user !== env.USERNAME || pass !== env.PASSWORD) {
					return new Response('Unauthorized', { status: 401 });
				}
			} else {
				return new Response('Unauthorized', { status: 401 });
			}
		} else {
			// Allow unauthenticated access in local dev (wrangler dev)
			if (url.hostname !== 'localhost' && url.hostname !== '127.0.0.1') {
				return new Response('Unauthorized', { status: 401 });
			}
		}

		const log = await migrateFolderMarkers(env.bucket);
		return new Response(log.join('\n'), {
			headers: { 'Content-Type': 'text/plain' },
		});
	},
};
