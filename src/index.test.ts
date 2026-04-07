import { describe, it, expect, beforeEach } from 'vitest';
import { SELF, env } from 'cloudflare:test';

const AUTH_HEADER = 'Basic ' + btoa('test:test');

function authedRequest(url: string, init?: RequestInit): Request {
	const headers = new Headers(init?.headers);
	headers.set('Authorization', AUTH_HEADER);
	return new Request(url, { ...init, headers });
}

// Helper to clear all objects from the R2 bucket between tests
async function clearBucket() {
	let cursor: string | undefined;
	do {
		const list = await env.bucket.list({ cursor });
		const keys = list.objects.map((o) => o.key);
		if (keys.length > 0) await env.bucket.delete(keys);
		cursor = list.truncated ? list.cursor : undefined;
	} while (cursor);
}

describe('r2-webdav characterization tests', () => {
	beforeEach(async () => {
		await clearBucket();
	});

	// ─── Authentication ───────────────────────────────────────────────

	describe('authentication', () => {
		it('returns 401 without credentials', async () => {
			const response = await SELF.fetch('http://localhost/', { method: 'GET' });
			expect(response.status).toBe(401);
			expect(response.headers.get('WWW-Authenticate')).toBe('Basic realm="webdav"');
		});

		it('returns 401 with wrong credentials', async () => {
			const response = await SELF.fetch(
				new Request('http://localhost/', {
					headers: { Authorization: 'Basic ' + btoa('wrong:wrong') },
				}),
			);
			expect(response.status).toBe(401);
		});

		it('OPTIONS does not require auth', async () => {
			const response = await SELF.fetch('http://localhost/', { method: 'OPTIONS' });
			expect(response.status).toBe(204);
		});
	});

	// ─── handle_mkcol ─────────────────────────────────────────────────

	describe('MKCOL', () => {
		it('creates a collection and returns 201', async () => {
			const response = await SELF.fetch(authedRequest('http://localhost/docs/', { method: 'MKCOL' }));
			expect(response.status).toBe(201);

			// Verify the trailing-slash key was created with collection metadata
			const obj = await env.bucket.head('docs/');
			expect(obj).not.toBeNull();
			expect(obj!.customMetadata?.resourcetype).toBe('<collection />');
		});

		it('returns 405 when collection already exists', async () => {
			// Create collection first
			await env.bucket.put('docs/', new Uint8Array(), {
				customMetadata: { resourcetype: '<collection />' },
			});

			const response = await SELF.fetch(authedRequest('http://localhost/docs/', { method: 'MKCOL' }));
			expect(response.status).toBe(405);
		});

		it('returns 409 when parent collection does not exist', async () => {
			const response = await SELF.fetch(authedRequest('http://localhost/docs/sub/', { method: 'MKCOL' }));
			expect(response.status).toBe(409);
		});

		it('succeeds when parent collection exists', async () => {
			// Create parent first
			await env.bucket.put('docs/', new Uint8Array(), {
				customMetadata: { resourcetype: '<collection />' },
			});

			const response = await SELF.fetch(authedRequest('http://localhost/docs/sub/', { method: 'MKCOL' }));
			expect(response.status).toBe(201);
		});

		it('returns 415 when request has a body', async () => {
			const response = await SELF.fetch(
				authedRequest('http://localhost/docs/', { method: 'MKCOL', body: 'some body' }),
			);
			expect(response.status).toBe(415);
		});
	});

	// ─── handle_delete ────────────────────────────────────────────────

	describe('DELETE', () => {
		it('deletes a file and returns 204', async () => {
			await env.bucket.put('file.txt', 'hello');

			const response = await SELF.fetch(authedRequest('http://localhost/file.txt', { method: 'DELETE' }));
			expect(response.status).toBe(204);
			expect(await env.bucket.head('file.txt')).toBeNull();
		});

		it('returns 404 for non-existent resource', async () => {
			const response = await SELF.fetch(authedRequest('http://localhost/nonexistent.txt', { method: 'DELETE' }));
			expect(response.status).toBe(404);
		});

		it('deletes a collection and all its children', async () => {
			// Create collection with trailing-slash key
			await env.bucket.put('docs/', new Uint8Array(), {
				customMetadata: { resourcetype: '<collection />' },
			});
			await env.bucket.put('docs/a.txt', 'content a');
			await env.bucket.put('docs/b.txt', 'content b');

			const response = await SELF.fetch(authedRequest('http://localhost/docs/', { method: 'DELETE' }));
			expect(response.status).toBe(204);

			// Verify everything is gone
			expect(await env.bucket.head('docs/')).toBeNull();
			expect(await env.bucket.head('docs/a.txt')).toBeNull();
			expect(await env.bucket.head('docs/b.txt')).toBeNull();
		});

		it('DELETE / removes all objects', async () => {
			await env.bucket.put('a.txt', 'a');
			await env.bucket.put('b.txt', 'b');
			await env.bucket.put('dir/', new Uint8Array(), {
				customMetadata: { resourcetype: '<collection />' },
			});

			const response = await SELF.fetch(
				authedRequest('http://localhost/', { method: 'DELETE', headers: { 'X-Confirm-Delete-All': 'true' } }),
			);
			expect(response.status).toBe(204);

			const list = await env.bucket.list();
			expect(list.objects.length).toBe(0);
		});

		it('deletes collection with legacy non-slash marker', async () => {
			// Legacy format: key without trailing slash but with collection metadata
			await env.bucket.put('docs', new Uint8Array(), {
				customMetadata: { resourcetype: '<collection />' },
			});
			await env.bucket.put('docs/a.txt', 'content');

			const response = await SELF.fetch(authedRequest('http://localhost/docs', { method: 'DELETE' }));
			expect(response.status).toBe(204);

			expect(await env.bucket.head('docs')).toBeNull();
			expect(await env.bucket.head('docs/a.txt')).toBeNull();
		});
	});

	// ─── B5: handle_delete characterization tests ───────────────────

	describe('handle_delete characterization', () => {
		it('DELETE single file (exists) returns 204 and file is gone', async () => {
			await env.bucket.put('target.txt', 'some content');

			const response = await SELF.fetch(authedRequest('http://localhost/target.txt', { method: 'DELETE' }));
			expect(response.status).toBe(204);

			// File no longer accessible via GET
			const getResponse = await SELF.fetch(authedRequest('http://localhost/target.txt', { method: 'GET' }));
			expect(getResponse.status).toBe(404);
		});

		it('DELETE single file (does not exist) returns 404', async () => {
			const response = await SELF.fetch(authedRequest('http://localhost/no-such-file.txt', { method: 'DELETE' }));
			expect(response.status).toBe(404);
		});

		it('DELETE collection with children returns 204 and removes all', async () => {
			// Create collection
			await SELF.fetch(authedRequest('http://localhost/folder/', { method: 'MKCOL' }));
			// Add children
			await env.bucket.put('folder/child1.txt', 'c1');
			await env.bucket.put('folder/child2.txt', 'c2');

			const response = await SELF.fetch(authedRequest('http://localhost/folder/', { method: 'DELETE' }));
			expect(response.status).toBe(204);

			// Children gone
			expect(await env.bucket.head('folder/child1.txt')).toBeNull();
			expect(await env.bucket.head('folder/child2.txt')).toBeNull();
			// Folder marker gone
			expect(await env.bucket.head('folder/')).toBeNull();
		});

		it('DELETE empty collection returns 204 and marker is gone', async () => {
			await SELF.fetch(authedRequest('http://localhost/empty-dir/', { method: 'MKCOL' }));
			// Verify marker exists
			expect(await env.bucket.head('empty-dir/')).not.toBeNull();

			const response = await SELF.fetch(authedRequest('http://localhost/empty-dir/', { method: 'DELETE' }));
			expect(response.status).toBe(204);
			expect(await env.bucket.head('empty-dir/')).toBeNull();
		});

		it('DELETE / (root) returns 204 and removes all objects', async () => {
			await env.bucket.put('x.txt', 'x');
			await env.bucket.put('y.txt', 'y');
			await env.bucket.put('sub/', new Uint8Array(), {
				customMetadata: { resourcetype: '<collection />' },
			});
			await env.bucket.put('sub/z.txt', 'z');

			const response = await SELF.fetch(
				authedRequest('http://localhost/', { method: 'DELETE', headers: { 'X-Confirm-Delete-All': 'true' } }),
			);
			expect(response.status).toBe(204);

			const list = await env.bucket.list();
			expect(list.objects.length).toBe(0);
		});

		it('DELETE file with special characters in key returns 204', async () => {
			await env.bucket.put('my file (1).txt', 'spaces and parens');

			const response = await SELF.fetch(authedRequest('http://localhost/my%20file%20(1).txt', { method: 'DELETE' }));
			expect(response.status).toBe(204);

			const getResponse = await SELF.fetch(authedRequest('http://localhost/my%20file%20(1).txt', { method: 'GET' }));
			expect(getResponse.status).toBe(404);
		});

		it('DELETE file with customMetadata returns 204', async () => {
			await env.bucket.put('annotated.txt', 'data with metadata', {
				httpMetadata: { contentType: 'text/plain' },
				customMetadata: { author: 'tester', version: '3' },
			});

			const response = await SELF.fetch(authedRequest('http://localhost/annotated.txt', { method: 'DELETE' }));
			expect(response.status).toBe(204);

			// Original key is gone
			expect(await env.bucket.head('annotated.txt')).toBeNull();
		});
	});

	// ─── Characterization: DELETE seam (get→put→delete) ──────────────

	describe('DELETE seam characterization', () => {
		it('bucket supports get→put(different key)→delete(original) sequence', async () => {
			// Verifies the R2 fake supports the soft-delete pattern:
			// get original → put to new key → delete original
			await env.bucket.put('original.txt', 'hello', {
				httpMetadata: { contentType: 'text/plain' },
				customMetadata: { author: 'test' },
			});

			const obj = await env.bucket.get('original.txt');
			expect(obj).not.toBeNull();

			// Copy to a different key with additional metadata
			await env.bucket.put('copy.txt', obj!.body, {
				httpMetadata: obj!.httpMetadata,
				customMetadata: {
					...obj!.customMetadata,
					extra_field: 'added',
				},
			});

			// Delete original
			await env.bucket.delete('original.txt');

			// Original gone, copy exists with merged metadata
			expect(await env.bucket.head('original.txt')).toBeNull();
			const copy = await env.bucket.head('copy.txt');
			expect(copy).not.toBeNull();
			expect(copy!.customMetadata?.author).toBe('test');
			expect(copy!.customMetadata?.extra_field).toBe('added');
		});

		it('DELETE file returns 204 and removes original key', async () => {
			await env.bucket.put('file.txt', 'content');

			const response = await SELF.fetch(authedRequest('http://localhost/file.txt', { method: 'DELETE' }));
			expect(response.status).toBe(204);
			expect(await env.bucket.head('file.txt')).toBeNull();
		});

		it('DELETE collection returns 204 and removes all children', async () => {
			await env.bucket.put('docs/', new Uint8Array(), {
				customMetadata: { resourcetype: '<collection />' },
			});
			await env.bucket.put('docs/a.txt', 'a');
			await env.bucket.put('docs/b.txt', 'b');

			const response = await SELF.fetch(authedRequest('http://localhost/docs/', { method: 'DELETE' }));
			expect(response.status).toBe(204);
			expect(await env.bucket.head('docs/')).toBeNull();
			expect(await env.bucket.head('docs/a.txt')).toBeNull();
			expect(await env.bucket.head('docs/b.txt')).toBeNull();
		});

		it('DELETE / (root) hard-deletes everything', async () => {
			await env.bucket.put('a.txt', 'a');
			await env.bucket.put('b.txt', 'b');

			const response = await SELF.fetch(
				authedRequest('http://localhost/', { method: 'DELETE', headers: { 'X-Confirm-Delete-All': 'true' } }),
			);
			expect(response.status).toBe(204);

			const list = await env.bucket.list();
			expect(list.objects.length).toBe(0);
		});
	});

	// ─── Soft-delete (trash) ──────────────────────────────────────────

	describe('soft-delete', () => {
		it('DELETE file moves it to .trash/ with correct metadata', async () => {
			await env.bucket.put('report.pdf', 'pdf-content', {
				httpMetadata: { contentType: 'application/pdf' },
				customMetadata: { author: 'alice' },
			});

			const response = await SELF.fetch(authedRequest('http://localhost/report.pdf', { method: 'DELETE' }));
			expect(response.status).toBe(204);

			// Original key is gone
			expect(await env.bucket.head('report.pdf')).toBeNull();

			// Find the trash key
			const list = await env.bucket.list({ prefix: '.trash/' });
			expect(list.objects.length).toBe(1);
			const trashKey = list.objects[0].key;
			expect(trashKey).toMatch(/^\.trash\/\d{4}-.*\/report\.pdf$/);

			// Verify metadata
			const trashObj = await env.bucket.head(trashKey);
			expect(trashObj).not.toBeNull();
			expect(trashObj!.customMetadata?.schema_version).toBe('1');
			expect(trashObj!.customMetadata?.trash_original_key).toBe('report.pdf');
			expect(trashObj!.customMetadata?.trash_deleted_at).toBeTruthy();
			expect(trashObj!.customMetadata?.trash_deleted_by).toBe('webdav');
			// Original metadata preserved
			expect(trashObj!.customMetadata?.author).toBe('alice');
		});

		it('DELETE file preserves content in trash', async () => {
			await env.bucket.put('data.txt', 'important data');

			await SELF.fetch(authedRequest('http://localhost/data.txt', { method: 'DELETE' }));

			const list = await env.bucket.list({ prefix: '.trash/' });
			const trashObj = await env.bucket.get(list.objects[0].key);
			expect(await trashObj!.text()).toBe('important data');
		});

		it('DELETE collection moves all children to .trash/', async () => {
			await env.bucket.put('docs/', new Uint8Array(), {
				customMetadata: { resourcetype: '<collection />' },
			});
			await env.bucket.put('docs/a.txt', 'content a');
			await env.bucket.put('docs/b.txt', 'content b');

			const response = await SELF.fetch(authedRequest('http://localhost/docs/', { method: 'DELETE' }));
			expect(response.status).toBe(204);

			// Original keys gone
			expect(await env.bucket.head('docs/')).toBeNull();
			expect(await env.bucket.head('docs/a.txt')).toBeNull();
			expect(await env.bucket.head('docs/b.txt')).toBeNull();

			// Trash should have the two files (not the directory marker)
			const list = await env.bucket.list({ prefix: '.trash/' });
			const trashKeys = list.objects.map((o) => o.key);
			expect(trashKeys.length).toBe(2);
			expect(trashKeys.some((k) => k.endsWith('/docs/a.txt'))).toBe(true);
			expect(trashKeys.some((k) => k.endsWith('/docs/b.txt'))).toBe(true);

			// All share the same timestamp prefix
			const prefixes = trashKeys.map((k) => k.split('/').slice(0, 2).join('/'));
			expect(prefixes[0]).toBe(prefixes[1]);
		});

		it('DELETE collection preserves child metadata in trash', async () => {
			await env.bucket.put('docs/', new Uint8Array(), {
				customMetadata: { resourcetype: '<collection />' },
			});
			await env.bucket.put('docs/file.txt', 'hello', {
				customMetadata: { tag: 'important' },
			});

			await SELF.fetch(authedRequest('http://localhost/docs/', { method: 'DELETE' }));

			const list = await env.bucket.list({ prefix: '.trash/' });
			const trashObj = await env.bucket.head(list.objects[0].key);
			expect(trashObj!.customMetadata?.trash_original_key).toBe('docs/file.txt');
			expect(trashObj!.customMetadata?.tag).toBe('important');
			expect(trashObj!.customMetadata?.schema_version).toBe('1');
		});

		it('DELETE collection removes both trailing-slash and legacy directory markers', async () => {
			// Create both marker formats
			await env.bucket.put('docs/', new Uint8Array(), {
				customMetadata: { resourcetype: '<collection />' },
			});
			await env.bucket.put('docs', new Uint8Array(), {
				customMetadata: { resourcetype: '<collection />' },
			});
			await env.bucket.put('docs/file.txt', 'content');

			const response = await SELF.fetch(authedRequest('http://localhost/docs/', { method: 'DELETE' }));
			expect(response.status).toBe(204);

			// Both markers gone
			expect(await env.bucket.head('docs/')).toBeNull();
			expect(await env.bucket.head('docs')).toBeNull();

			// Markers are NOT in trash (they're metadata-only)
			const list = await env.bucket.list({ prefix: '.trash/' });
			const trashKeys = list.objects.map((o) => o.key);
			expect(trashKeys.length).toBe(1);
			expect(trashKeys[0]).toMatch(/\/docs\/file\.txt$/);
		});

		it('DELETE empty collection removes markers without creating trash entries', async () => {
			await env.bucket.put('empty/', new Uint8Array(), {
				customMetadata: { resourcetype: '<collection />' },
			});

			const response = await SELF.fetch(authedRequest('http://localhost/empty/', { method: 'DELETE' }));
			expect(response.status).toBe(204);

			expect(await env.bucket.head('empty/')).toBeNull();

			// No trash entries created
			const list = await env.bucket.list({ prefix: '.trash/' });
			expect(list.objects.length).toBe(0);
		});

		it('DELETE nested collection trashes all nested children', async () => {
			await env.bucket.put('parent/', new Uint8Array(), {
				customMetadata: { resourcetype: '<collection />' },
			});
			await env.bucket.put('parent/child/', new Uint8Array(), {
				customMetadata: { resourcetype: '<collection />' },
			});
			await env.bucket.put('parent/top.txt', 'top');
			await env.bucket.put('parent/child/deep.txt', 'deep');

			const response = await SELF.fetch(authedRequest('http://localhost/parent/', { method: 'DELETE' }));
			expect(response.status).toBe(204);

			// All originals gone
			expect(await env.bucket.head('parent/')).toBeNull();
			expect(await env.bucket.head('parent/child/')).toBeNull();
			expect(await env.bucket.head('parent/top.txt')).toBeNull();
			expect(await env.bucket.head('parent/child/deep.txt')).toBeNull();

			// Both files trashed (not directory markers)
			const list = await env.bucket.list({ prefix: '.trash/' });
			const trashKeys = list.objects.map((o) => o.key);
			expect(trashKeys.length).toBe(2);
			expect(trashKeys.some((k) => k.endsWith('/parent/top.txt'))).toBe(true);
			expect(trashKeys.some((k) => k.endsWith('/parent/child/deep.txt'))).toBe(true);

			// All share the same timestamp-random prefix
			const prefixes = trashKeys.map((k) => k.split('/').slice(0, 2).join('/'));
			expect(prefixes[0]).toBe(prefixes[1]);
		});

		it('DELETE / (root) still hard-deletes (no trash)', async () => {
			await env.bucket.put('a.txt', 'a');
			await env.bucket.put('b.txt', 'b');

			const response = await SELF.fetch(
				authedRequest('http://localhost/', { method: 'DELETE', headers: { 'X-Confirm-Delete-All': 'true' } }),
			);
			expect(response.status).toBe(204);

			const list = await env.bucket.list();
			expect(list.objects.length).toBe(0);
		});

		it('DELETE / (root) wipes .trash/ entries created by prior soft-deletes', async () => {
			// 1. PUT some files
			await env.bucket.put('keep.txt', 'keep');
			await env.bucket.put('remove1.txt', 'r1');
			await env.bucket.put('remove2.txt', 'r2');

			// 2. DELETE individual files to trigger soft-delete → .trash/
			await SELF.fetch(authedRequest('http://localhost/remove1.txt', { method: 'DELETE' }));
			await SELF.fetch(authedRequest('http://localhost/remove2.txt', { method: 'DELETE' }));

			// 3. Verify .trash/ entries exist alongside the live file
			const trashList = await env.bucket.list({ prefix: '.trash/' });
			expect(trashList.objects.length).toBeGreaterThanOrEqual(2);
			const liveObj = await env.bucket.head('keep.txt');
			expect(liveObj).not.toBeNull();

			// 4. DELETE / (root) — hard-delete everything
			const response = await SELF.fetch(
				authedRequest('http://localhost/', { method: 'DELETE', headers: { 'X-Confirm-Delete-All': 'true' } }),
			);

			// 5. Verify response is 204
			expect(response.status).toBe(204);

			// 6. Verify ALL objects gone — both live files AND .trash/ entries
			const allObjects = await env.bucket.list();
			expect(allObjects.objects.length).toBe(0);
		});

		it('DELETE non-existent file returns 404', async () => {
			const response = await SELF.fetch(authedRequest('http://localhost/ghost.txt', { method: 'DELETE' }));
			expect(response.status).toBe(404);

			// No trash entries created
			const list = await env.bucket.list({ prefix: '.trash/' });
			expect(list.objects.length).toBe(0);
		});
	});

	// ─── reserved-prefix enforcement ─────────────────────────────────

	describe('reserved-prefix enforcement', () => {
		it('PUT to .trash/evil returns 403', async () => {
			const response = await SELF.fetch(authedRequest('http://localhost/.trash/evil', { method: 'PUT', body: 'data' }));
			expect(response.status).toBe(403);
			expect(await response.text()).toContain('Reserved prefix');
		});

		it('MKCOL .trash/evil/ returns 403', async () => {
			const response = await SELF.fetch(authedRequest('http://localhost/.trash/evil/', { method: 'MKCOL' }));
			expect(response.status).toBe(403);
			expect(await response.text()).toContain('Reserved prefix');
		});

		it('PUT to .versions/evil returns 403', async () => {
			const response = await SELF.fetch(
				authedRequest('http://localhost/.versions/evil', { method: 'PUT', body: 'data' }),
			);
			expect(response.status).toBe(403);
		});

		it('PUT to .operations/evil returns 403', async () => {
			const response = await SELF.fetch(
				authedRequest('http://localhost/.operations/evil', { method: 'PUT', body: 'data' }),
			);
			expect(response.status).toBe(403);
		});

		it('PUT to .trashcan is NOT blocked (no trailing slash match)', async () => {
			// Create parent collection first
			await env.bucket.put('/', new Uint8Array(), {
				customMetadata: { resourcetype: '<collection />' },
			});
			const response = await SELF.fetch(authedRequest('http://localhost/.trashcan', { method: 'PUT', body: 'data' }));
			expect(response.status).not.toBe(403);
		});

		it('PUT to normal/file.txt is not affected', async () => {
			// Create parent collection
			await env.bucket.put('normal/', new Uint8Array(), {
				customMetadata: { resourcetype: '<collection />' },
			});
			const response = await SELF.fetch(
				authedRequest('http://localhost/normal/file.txt', { method: 'PUT', body: 'data' }),
			);
			expect(response.status).not.toBe(403);
		});

		it('COPY with Destination in .r2-explorer/ returns 403', async () => {
			// Create source file
			await env.bucket.put('/', new Uint8Array(), { customMetadata: { resourcetype: '<collection />' } });
			await env.bucket.put('userfile.txt', 'content');
			const response = await SELF.fetch(
				authedRequest('http://localhost/userfile.txt', {
					method: 'COPY',
					headers: { Destination: 'http://localhost/.r2-explorer/sharable-links/poison.json' },
				}),
			);
			expect(response.status).toBe(403);
			expect(await response.text()).toContain('Reserved prefix');
		});

		it('MOVE with Destination in .r2-explorer/ returns 403', async () => {
			await env.bucket.put('/', new Uint8Array(), { customMetadata: { resourcetype: '<collection />' } });
			await env.bucket.put('userfile.txt', 'content');
			const response = await SELF.fetch(
				authedRequest('http://localhost/userfile.txt', {
					method: 'MOVE',
					headers: { Destination: 'http://localhost/.r2-explorer/sharable-links/poison.json' },
				}),
			);
			expect(response.status).toBe(403);
			expect(await response.text()).toContain('Reserved prefix');
		});

		it('COPY with Destination in .trash/ returns 403', async () => {
			await env.bucket.put('/', new Uint8Array(), { customMetadata: { resourcetype: '<collection />' } });
			await env.bucket.put('userfile.txt', 'content');
			const response = await SELF.fetch(
				authedRequest('http://localhost/userfile.txt', {
					method: 'COPY',
					headers: { Destination: 'http://localhost/.trash/evil.txt' },
				}),
			);
			expect(response.status).toBe(403);
		});

		it('COPY to legitimate destination still succeeds', async () => {
			await env.bucket.put('/', new Uint8Array(), { customMetadata: { resourcetype: '<collection />' } });
			await env.bucket.put('source.txt', 'hello');
			const response = await SELF.fetch(
				authedRequest('http://localhost/source.txt', {
					method: 'COPY',
					headers: { Destination: 'http://localhost/dest.txt' },
				}),
			);
			expect(response.status).not.toBe(403);
		});

		it('MOVE to legitimate destination still succeeds', async () => {
			await env.bucket.put('/', new Uint8Array(), { customMetadata: { resourcetype: '<collection />' } });
			await env.bucket.put('moveme.txt', 'hello');
			const response = await SELF.fetch(
				authedRequest('http://localhost/moveme.txt', {
					method: 'MOVE',
					headers: { Destination: 'http://localhost/moved.txt' },
				}),
			);
			expect(response.status).not.toBe(403);
		});

		it('GET on .r2-explorer/sharable-links/x.json returns 403', async () => {
			await env.bucket.put('.r2-explorer/sharable-links/x.json', JSON.stringify({ hash: 'secret' }));
			const response = await SELF.fetch(
				authedRequest('http://localhost/.r2-explorer/sharable-links/x.json', { method: 'GET' }),
			);
			expect(response.status).toBe(403);
			expect(await response.text()).toContain('Reserved prefix');
		});

		it('GET on .trash/ path returns 403', async () => {
			await env.bucket.put('.trash/2026-01-01T00:00:00.000Z-abcd/file.txt', 'trashed');
			const response = await SELF.fetch(
				authedRequest('http://localhost/.trash/2026-01-01T00:00:00.000Z-abcd/file.txt', { method: 'GET' }),
			);
			expect(response.status).toBe(403);
			expect(await response.text()).toContain('Reserved prefix');
		});

		it('PROPPATCH on .r2-explorer/x returns 403', async () => {
			const response = await SELF.fetch(authedRequest('http://localhost/.r2-explorer/x', { method: 'PROPPATCH', body: '<propertyupdate xmlns="DAV:"></propertyupdate>' }));
			expect(response.status).toBe(403);
			expect(await response.text()).toContain('Reserved prefix');
		});

		it('LOCK on .r2-explorer/x returns 403', async () => {
			const response = await SELF.fetch(authedRequest('http://localhost/.r2-explorer/x', { method: 'LOCK', body: '<?xml version="1.0"?><lockinfo xmlns="DAV:"><lockscope><exclusive/></lockscope><locktype><write/></locktype></lockinfo>' }));
			expect(response.status).toBe(403);
			expect(await response.text()).toContain('Reserved prefix');
		});

		it('UNLOCK on .r2-explorer/x returns 403', async () => {
			const response = await SELF.fetch(authedRequest('http://localhost/.r2-explorer/x', { method: 'UNLOCK', headers: { 'Lock-Token': '<urn:uuid:fake>' } }));
			expect(response.status).toBe(403);
			expect(await response.text()).toContain('Reserved prefix');
		});

		it('DELETE .trash/ path returns 403', async () => {
			await env.bucket.put('.trash/2026-01-01T00:00:00.000Z-abcd/foo.txt', 'trashed');
			const response = await SELF.fetch(authedRequest('http://localhost/.trash/2026-01-01T00:00:00.000Z-abcd/foo.txt', { method: 'DELETE' }));
			expect(response.status).toBe(403);
			expect(await response.text()).toContain('Reserved prefix');
		});

		it('DELETE .r2-explorer/ path returns 403', async () => {
			await env.bucket.put('.r2-explorer/sharable-links/x.json', JSON.stringify({ hash: 'secret' }));
			const response = await SELF.fetch(authedRequest('http://localhost/.r2-explorer/sharable-links/x.json', { method: 'DELETE' }));
			expect(response.status).toBe(403);
			expect(await response.text()).toContain('Reserved prefix');
		});

		it('DELETE .versions/ path returns 403', async () => {
			const response = await SELF.fetch(authedRequest('http://localhost/.versions/foo', { method: 'DELETE' }));
			expect(response.status).toBe(403);
			expect(await response.text()).toContain('Reserved prefix');
		});

		it('DELETE .operations/ path returns 403', async () => {
			const response = await SELF.fetch(authedRequest('http://localhost/.operations/job-1', { method: 'DELETE' }));
			expect(response.status).toBe(403);
			expect(await response.text()).toContain('Reserved prefix');
		});

		// ─── COPY/MOVE source reserved-prefix checks (fp-nwg) ──────────

		for (const prefix of ['.trash/', '.versions/', '.operations/', '.r2-explorer/']) {
			it(`COPY from ${prefix} source to non-reserved destination returns 403`, async () => {
				const sourceKey = `${prefix}secret.txt`;
				await env.bucket.put(sourceKey, 'secret-content');
				const response = await SELF.fetch(
					authedRequest(`http://localhost/${sourceKey}`, {
						method: 'COPY',
						headers: { Destination: 'http://localhost/exfiltrated.txt' },
					}),
				);
				expect(response.status).toBe(403);
				expect(await response.text()).toContain('Reserved prefix');
				// Post-condition: destination must not exist
				const dest = await env.bucket.head('exfiltrated.txt');
				expect(dest).toBeNull();
			});

			it(`MOVE from ${prefix} source to non-reserved destination returns 403`, async () => {
				const sourceKey = `${prefix}secret.txt`;
				await env.bucket.put(sourceKey, 'secret-content');
				const response = await SELF.fetch(
					authedRequest(`http://localhost/${sourceKey}`, {
						method: 'MOVE',
						headers: { Destination: 'http://localhost/exfiltrated.txt' },
					}),
				);
				expect(response.status).toBe(403);
				expect(await response.text()).toContain('Reserved prefix');
				// Post-condition: destination must not exist
				const dest = await env.bucket.head('exfiltrated.txt');
				expect(dest).toBeNull();
			});
		}

		it('DELETE normal file is not affected by reserved-prefix guard', async () => {
			await env.bucket.put('/', new Uint8Array(), { customMetadata: { resourcetype: '<collection />' } });
			await env.bucket.put('normal/', new Uint8Array(), { customMetadata: { resourcetype: '<collection />' } });
			await env.bucket.put('normal/file.txt', 'content');
			const response = await SELF.fetch(authedRequest('http://localhost/normal/file.txt', { method: 'DELETE' }));
			expect(response.status).toBe(204);
		});

		it('DELETE / with X-Confirm-Delete-All still works (root wipe unaffected)', async () => {
			await env.bucket.put('somefile.txt', 'data');
			const response = await SELF.fetch(authedRequest('http://localhost/', { method: 'DELETE', headers: { 'X-Confirm-Delete-All': 'true' } }));
			expect(response.status).toBe(204);
		});
	});

	// ─── .trash/ listing exclusion ────────────────────────────────────

	describe('.trash/ listing exclusion', () => {
		it('GET directory listing excludes .trash/ objects', async () => {
			await env.bucket.put('visible.txt', 'hi');
			await env.bucket.put('.trash/2026-01-01T00:00:00.000Z-abcd/deleted.txt', 'trashed');

			const response = await SELF.fetch(authedRequest('http://localhost/', { method: 'GET' }));
			const body = await response.text();
			expect(body).toContain('visible.txt');
			expect(body).not.toContain('.trash');
			expect(body).not.toContain('deleted.txt');
		});

		it('PROPFIND at root excludes .trash/ objects', async () => {
			await env.bucket.put('visible.txt', 'hi');
			await env.bucket.put('.trash/2026-01-01T00:00:00.000Z-abcd/deleted.txt', 'trashed');

			const response = await SELF.fetch(
				authedRequest('http://localhost/', {
					method: 'PROPFIND',
					headers: { Depth: '1' },
				}),
			);
			const body = await response.text();
			expect(body).toContain('visible.txt');
			expect(body).not.toContain('.trash');
		});

		it('PROPFIND infinity is rejected (VULN-39)', async () => {
			await env.bucket.put('visible.txt', 'hi');
			await env.bucket.put('.trash/2026-01-01T00:00:00.000Z-abcd/deleted.txt', 'trashed');

			const response = await SELF.fetch(
				authedRequest('http://localhost/', {
					method: 'PROPFIND',
					headers: { Depth: 'infinity' },
				}),
			);
			expect(response.status).toBe(403);
			const body = await response.text();
			expect(body).toContain('infinity is not supported');
		});

		it('files with similar names to .trash are NOT excluded', async () => {
			await env.bucket.put('.trashcan', 'not excluded');
			await env.bucket.put('.trash-notes', 'not excluded');

			const response = await SELF.fetch(authedRequest('http://localhost/', { method: 'GET' }));
			const body = await response.text();
			expect(body).toContain('.trashcan');
			expect(body).toContain('.trash-notes');
		});

		it('soft-deleted files do not appear in listings', async () => {
			await env.bucket.put('keep.txt', 'keep');
			await env.bucket.put('remove.txt', 'remove');

			// Delete one file (soft-delete)
			await SELF.fetch(authedRequest('http://localhost/remove.txt', { method: 'DELETE' }));

			// GET listing
			const getResponse = await SELF.fetch(authedRequest('http://localhost/', { method: 'GET' }));
			const getBody = await getResponse.text();
			expect(getBody).toContain('keep.txt');
			expect(getBody).not.toContain('remove.txt');
			expect(getBody).not.toContain('.trash');

			// PROPFIND listing
			const propfindResponse = await SELF.fetch(
				authedRequest('http://localhost/', {
					method: 'PROPFIND',
					headers: { Depth: '1' },
				}),
			);
			const propfindBody = await propfindResponse.text();
			expect(propfindBody).toContain('keep.txt');
			expect(propfindBody).not.toContain('remove.txt');
			expect(propfindBody).not.toContain('.trash');
		});
	});

	// ─── handle_get ───────────────────────────────────────────────────

	describe('GET', () => {
		it('returns file content with 200', async () => {
			await env.bucket.put('file.txt', 'hello world', {
				httpMetadata: { contentType: 'text/plain' },
			});

			const response = await SELF.fetch(authedRequest('http://localhost/file.txt', { method: 'GET' }));
			// Worker returns 200 for non-range requests, but may return 206
			// if R2 interprets request headers as a range request
			expect([200, 206]).toContain(response.status);
			expect(await response.text()).toBe('hello world');
			expect(response.headers.get('Content-Type')).toBe('text/plain');
		});

		it('returns 404 for non-existent file', async () => {
			const response = await SELF.fetch(authedRequest('http://localhost/nonexistent.txt', { method: 'GET' }));
			expect(response.status).toBe(404);
		});

		it('returns HTML listing for collection (URL ending with /)', async () => {
			await env.bucket.put('docs/', new Uint8Array(), {
				customMetadata: { resourcetype: '<collection />' },
			});
			await env.bucket.put('docs/file1.txt', 'content1');
			await env.bucket.put('docs/file2.txt', 'content2');

			const response = await SELF.fetch(authedRequest('http://localhost/docs/', { method: 'GET' }));
			expect(response.status).toBe(200);
			expect(response.headers.get('Content-Type')).toBe('text/html; charset=utf-8');

			const html = await response.text();
			expect(html).toContain('file1.txt');
			expect(html).toContain('file2.txt');
			expect(html).toContain('<a href="../">');
		});

		it('returns 404 when GET /path/ but path is not a collection', async () => {
			// Put a regular file at 'docs' (no collection metadata)
			await env.bucket.put('docs', 'just a file');

			const response = await SELF.fetch(authedRequest('http://localhost/docs/', { method: 'GET' }));
			expect(response.status).toBe(404);
		});

		it('GET / returns root listing (always treated as collection)', async () => {
			await env.bucket.put('root-file.txt', 'data');

			const response = await SELF.fetch(authedRequest('http://localhost/', { method: 'GET' }));
			expect(response.status).toBe(200);
			const html = await response.text();
			expect(html).toContain('root-file.txt');
		});

		it('directory detection only works with trailing slash in URL', async () => {
			// Create collection
			await env.bucket.put('docs/', new Uint8Array(), {
				customMetadata: { resourcetype: '<collection />' },
			});

			// Without trailing slash: treats as file GET, finds nothing at 'docs' key -> 404
			const response = await SELF.fetch(authedRequest('http://localhost/docs', { method: 'GET' }));
			expect(response.status).toBe(404);
		});
	});

	// ─── handle_propfind ──────────────────────────────────────────────

	describe('PROPFIND', () => {
		const PROPFIND_ALLPROP_BODY = '<?xml version="1.0" encoding="utf-8"?><propfind xmlns="DAV:"><allprop/></propfind>';

		it('PROPFIND / returns 207 with root response', async () => {
			const response = await SELF.fetch(
				authedRequest('http://localhost/', {
					method: 'PROPFIND',
					body: PROPFIND_ALLPROP_BODY,
					headers: { Depth: '0' },
				}),
			);
			expect(response.status).toBe(207);

			const xml = await response.text();
			expect(xml).toContain('<multistatus');
			expect(xml).toContain('<href>/</href>');
			// Root is always a collection
			expect(xml).toContain('<collection />');
		});

		it('PROPFIND on existing file returns 207 with properties', async () => {
			await env.bucket.put('file.txt', 'hello', {
				httpMetadata: { contentType: 'text/plain' },
			});

			const response = await SELF.fetch(
				authedRequest('http://localhost/file.txt', {
					method: 'PROPFIND',
					body: PROPFIND_ALLPROP_BODY,
					headers: { Depth: '0' },
				}),
			);
			expect(response.status).toBe(207);

			const xml = await response.text();
			expect(xml).toContain('<href>/file.txt</href>');
			expect(xml).toContain('<getcontentlength>5</getcontentlength>');
			expect(xml).toContain('<getcontenttype>text/plain</getcontenttype>');
			// File should NOT have collection resourcetype
			expect(xml).toContain('<resourcetype></resourcetype>');
		});

		it('PROPFIND on non-existent resource returns 404', async () => {
			const response = await SELF.fetch(
				authedRequest('http://localhost/nonexistent.txt', {
					method: 'PROPFIND',
					body: PROPFIND_ALLPROP_BODY,
					headers: { Depth: '0' },
				}),
			);
			expect(response.status).toBe(404);
		});

		it('PROPFIND with Depth:1 lists children', async () => {
			await env.bucket.put('docs/', new Uint8Array(), {
				customMetadata: { resourcetype: '<collection />' },
			});
			await env.bucket.put('docs/child1.txt', 'c1');
			await env.bucket.put('docs/child2.txt', 'c2');

			const response = await SELF.fetch(
				authedRequest('http://localhost/docs/', {
					method: 'PROPFIND',
					body: PROPFIND_ALLPROP_BODY,
					headers: { Depth: '1' },
				}),
			);
			expect(response.status).toBe(207);

			const xml = await response.text();
			// Should contain the collection itself plus children
			expect(xml).toContain('<href>/docs/</href>');
			expect(xml).toContain('child1.txt');
			expect(xml).toContain('child2.txt');
		});

		it('depth-1 PROPFIND on trailing-slash folder excludes folder marker from children', async () => {
			await env.bucket.put('docs/', new Uint8Array(), {
				customMetadata: { resourcetype: '<collection />' },
			});
			await env.bucket.put('docs/file.txt', 'content');

			const response = await SELF.fetch(
				authedRequest('http://localhost/docs/', {
					method: 'PROPFIND',
					body: PROPFIND_ALLPROP_BODY,
					headers: { Depth: '1' },
				}),
			);
			expect(response.status).toBe(207);

			const xml = await response.text();
			// The collection href should appear exactly once (the parent), not twice
			const hrefMatches = xml.match(/<href>\/docs\/<\/href>/g);
			expect(hrefMatches).toHaveLength(1);
			expect(xml).toContain('file.txt');
		});

		it('PROPFIND href for trailing-slash folder is /docs/ not /docs//', async () => {
			await env.bucket.put('docs/', new Uint8Array(), {
				customMetadata: { resourcetype: '<collection />' },
			});

			const response = await SELF.fetch(
				authedRequest('http://localhost/docs/', {
					method: 'PROPFIND',
					body: PROPFIND_ALLPROP_BODY,
					headers: { Depth: '0' },
				}),
			);
			expect(response.status).toBe(207);

			const xml = await response.text();
			expect(xml).toContain('<href>/docs/</href>');
			expect(xml).not.toContain('<href>/docs//</href>');
		});

		it('PROPFIND finds folder when only trailing-slash key exists (no URL slash)', async () => {
			// Folder stored as 'projects/' but accessed without trailing slash
			await env.bucket.put('projects/', new Uint8Array(), {
				customMetadata: { resourcetype: '<collection />' },
			});

			const response = await SELF.fetch(
				authedRequest('http://localhost/projects', {
					method: 'PROPFIND',
					body: PROPFIND_ALLPROP_BODY,
					headers: { Depth: '0' },
				}),
			);
			// make_resource_path strips trailing slash -> resolveResource tries 'projects' then 'projects/'
			expect(response.status).toBe(207);
			const xml = await response.text();
			expect(xml).toContain('<collection />');
		});

		it('PROPFIND on collection shows collection resourcetype', async () => {
			await env.bucket.put('mydir/', new Uint8Array(), {
				customMetadata: { resourcetype: '<collection />' },
			});

			const response = await SELF.fetch(
				authedRequest('http://localhost/mydir/', {
					method: 'PROPFIND',
					body: PROPFIND_ALLPROP_BODY,
					headers: { Depth: '0' },
				}),
			);
			expect(response.status).toBe(207);

			const xml = await response.text();
			expect(xml).toContain('<collection />');
		});

		it('PROPFIND on file shows empty resourcetype', async () => {
			await env.bucket.put('plain.txt', 'data');

			const response = await SELF.fetch(
				authedRequest('http://localhost/plain.txt', {
					method: 'PROPFIND',
					body: PROPFIND_ALLPROP_BODY,
					headers: { Depth: '0' },
				}),
			);
			expect(response.status).toBe(207);

			const xml = await response.text();
			expect(xml).toContain('<resourcetype></resourcetype>');
		});
	});

	// ─── hasCollectionResource (tested via MKCOL parent checks) ───────

	describe('hasCollectionResource (via MKCOL/PUT parent checks)', () => {
		it('root is always a collection (MKCOL at top-level succeeds)', async () => {
			const response = await SELF.fetch(authedRequest('http://localhost/top/', { method: 'MKCOL' }));
			expect(response.status).toBe(201);
		});

		it('detects trailing-slash key collection (R2-Explorer convention)', async () => {
			// Create parent using trailing-slash key with no collection metadata
			await env.bucket.put('parent/', new Uint8Array());

			const response = await SELF.fetch(authedRequest('http://localhost/parent/child/', { method: 'MKCOL' }));
			expect(response.status).toBe(201);
		});

		it('detects trailing-slash key when both slash and non-slash keys exist', async () => {
			// Both keys present — slash key is checked first
			await env.bucket.put('both/', new Uint8Array());
			await env.bucket.put('both', new Uint8Array(), {
				customMetadata: { resourcetype: '<collection />' },
			});

			const response = await SELF.fetch(authedRequest('http://localhost/both/child/', { method: 'MKCOL' }));
			expect(response.status).toBe(201);
		});

		it('detects legacy non-slash key with collection metadata', async () => {
			// Create parent using legacy format (no trailing slash)
			await env.bucket.put('legacy', new Uint8Array(), {
				customMetadata: { resourcetype: '<collection />' },
			});

			const response = await SELF.fetch(authedRequest('http://localhost/legacy/child/', { method: 'MKCOL' }));
			expect(response.status).toBe(201);
		});

		it('PUT also checks parent collection exists', async () => {
			// Try PUT into a non-existent parent directory
			const response = await SELF.fetch(
				authedRequest('http://localhost/nodir/file.txt', {
					method: 'PUT',
					body: 'content',
				}),
			);
			expect(response.status).toBe(409);
		});
	});

	// ─── fromR2Object (tested indirectly via PROPFIND XML) ────────────

	describe('fromR2Object (via PROPFIND response)', () => {
		const PROPFIND_ALLPROP_BODY = '<?xml version="1.0" encoding="utf-8"?><propfind xmlns="DAV:"><allprop/></propfind>';

		it('null object (root) returns collection with current timestamps', async () => {
			const response = await SELF.fetch(
				authedRequest('http://localhost/', {
					method: 'PROPFIND',
					body: PROPFIND_ALLPROP_BODY,
					headers: { Depth: '0' },
				}),
			);
			const xml = await response.text();

			// Root: null object -> resourcetype is collection
			expect(xml).toContain('<collection />');
			// Root: contentlength is 0
			expect(xml).toContain('<getcontentlength>0</getcontentlength>');
		});

		it('file object returns correct properties', async () => {
			await env.bucket.put('test.txt', 'twelve chars', {
				httpMetadata: { contentType: 'text/plain' },
			});

			const response = await SELF.fetch(
				authedRequest('http://localhost/test.txt', {
					method: 'PROPFIND',
					body: PROPFIND_ALLPROP_BODY,
					headers: { Depth: '0' },
				}),
			);
			const xml = await response.text();

			expect(xml).toContain('<getcontentlength>12</getcontentlength>');
			expect(xml).toContain('<getcontenttype>text/plain</getcontenttype>');
			expect(xml).toContain('<resourcetype></resourcetype>');
			expect(xml).toContain('<getetag>');
		});

		it('trailing-slash collection returns collection resourcetype', async () => {
			await env.bucket.put('folder/', new Uint8Array(), {
				customMetadata: { resourcetype: '<collection />' },
			});

			const response = await SELF.fetch(
				authedRequest('http://localhost/folder/', {
					method: 'PROPFIND',
					body: PROPFIND_ALLPROP_BODY,
					headers: { Depth: '0' },
				}),
			);
			const xml = await response.text();
			expect(xml).toContain('<collection />');
		});
	});

	// ─── decodeResourcePath behavior ──────────────────────────────────

	describe('decodeResourcePath (trailing slash stripping)', () => {
		it('MKCOL /docs/ stores key as docs/ (trailing slash added by handler)', async () => {
			const response = await SELF.fetch(authedRequest('http://localhost/docs/', { method: 'MKCOL' }));
			expect(response.status).toBe(201);

			// resource_path is "docs" (stripped), handler puts at "docs/"
			const obj = await env.bucket.head('docs/');
			expect(obj).not.toBeNull();
			// The non-slash key should NOT exist
			const noSlash = await env.bucket.head('docs');
			expect(noSlash).toBeNull();
		});
	});

	// ─── isCollectionObject (unit tests via bucket.head) ─────────────

	describe('isCollectionObject', () => {
		it('null returns false', async () => {
			const obj = await env.bucket.head('nonexistent-key');
			expect(obj).toBeNull();
			// A null head result means the object doesn't exist — not a collection
		});

		it('legacy metadata-only collection is detected', async () => {
			await env.bucket.put('docs', new Uint8Array(), {
				customMetadata: { resourcetype: '<collection />' },
			});
			const obj = await env.bucket.head('docs');
			expect(obj).not.toBeNull();
			expect(obj!.customMetadata?.resourcetype).toBe('<collection />');
		});

		it('trailing-slash key without metadata is detected as collection', async () => {
			await env.bucket.put('docs/', new Uint8Array());
			const obj = await env.bucket.head('docs/');
			expect(obj).not.toBeNull();
			expect(obj!.key.endsWith('/')).toBe(true);
		});

		it('trailing-slash key with metadata is detected as collection', async () => {
			await env.bucket.put('docs/', new Uint8Array(), {
				customMetadata: { resourcetype: '<collection />' },
			});
			const obj = await env.bucket.head('docs/');
			expect(obj).not.toBeNull();
			expect(obj!.customMetadata?.resourcetype).toBe('<collection />');
			expect(obj!.key.endsWith('/')).toBe(true);
		});

		it('regular file is not a collection', async () => {
			await env.bucket.put('file.txt', 'content');
			const obj = await env.bucket.head('file.txt');
			expect(obj).not.toBeNull();
			expect(obj!.customMetadata?.resourcetype).toBeUndefined();
			expect(obj!.key.endsWith('/')).toBe(false);
		});
	});

	// ─── validateResourcePath ────────────────────────────────────────

	describe('validateResourcePath', () => {
		it('rejects paths with control characters', async () => {
			// %00 decodes to null byte via decodeResourcePath
			const response = await SELF.fetch(authedRequest('http://localhost/foo%00bar', { method: 'HEAD' }));
			expect(response.status).toBe(400);
		});

		it('URL parser normalizes .. traversal before it reaches the handler', async () => {
			// %2e%2e is resolved by the URL constructor, so .. never reaches validateResourcePath.
			// This is defense-in-depth: the validator catches .. if URL parsing is ever bypassed.
			const response = await SELF.fetch(authedRequest('http://localhost/foo/%2e%2e/etc/passwd', { method: 'HEAD' }));
			// URL normalizes to /etc/passwd, which is just a 404 (not 400)
			expect(response.status).toBe(404);
		});

		it('URL parser normalizes . segments before they reach the handler', async () => {
			const response = await SELF.fetch(authedRequest('http://localhost/foo/%2e/bar', { method: 'HEAD' }));
			// URL normalizes to /foo/bar, which is just a 404 (not 400)
			expect(response.status).toBe(404);
		});

		it('rejects paths with double-encoded percent sequences', async () => {
			// %252F -> decodeURIComponent -> %2F -> validateResourcePath rejects
			const response = await SELF.fetch(authedRequest('http://localhost/foo%252Fbar', { method: 'HEAD' }));
			expect(response.status).toBe(400);
		});

		it('rejects paths with encoded query character', async () => {
			// %3F -> decodeURIComponent -> ? -> validateResourcePath rejects
			const response = await SELF.fetch(authedRequest('http://localhost/foo%3Fbar', { method: 'HEAD' }));
			expect(response.status).toBe(400);
		});

		it('rejects paths with encoded fragment character', async () => {
			// %23 -> decodeURIComponent -> # -> validateResourcePath rejects
			const response = await SELF.fetch(authedRequest('http://localhost/foo%23bar', { method: 'HEAD' }));
			expect(response.status).toBe(400);
		});

		it('allows clean paths through', async () => {
			// A clean path should not trigger 400 (404 is fine - file doesn't exist)
			const response = await SELF.fetch(authedRequest('http://localhost/valid-file.txt', { method: 'HEAD' }));
			expect(response.status).not.toBe(400);
		});

		it('allows root path through', async () => {
			const response = await SELF.fetch(
				authedRequest('http://localhost/', {
					method: 'PROPFIND',
					headers: { Depth: '0' },
				}),
			);
			expect(response.status).not.toBe(400);
		});
	});

	// ─── .versions/ and .operations/ listing exclusion ───────────────

	describe('.versions/ and .operations/ listing exclusion', () => {
		it('GET listing excludes .versions/ objects', async () => {
			await env.bucket.put('visible.txt', 'hi');
			await env.bucket.put('.versions/2026-01-01T00:00:00.000Z/visible.txt', 'old version');

			const response = await SELF.fetch(authedRequest('http://localhost/', { method: 'GET' }));
			const body = await response.text();
			expect(body).toContain('visible.txt');
			expect(body).not.toContain('.versions');
		});

		it('GET listing excludes .operations/ objects', async () => {
			await env.bucket.put('visible.txt', 'hi');
			await env.bucket.put('.operations/pending/op-001.json', '{"op":"move"}');

			const response = await SELF.fetch(authedRequest('http://localhost/', { method: 'GET' }));
			const body = await response.text();
			expect(body).toContain('visible.txt');
			expect(body).not.toContain('.operations');
		});

		it('PROPFIND depth 1 excludes .versions/ and .operations/ objects', async () => {
			await env.bucket.put('visible.txt', 'hi');
			await env.bucket.put('.versions/2026-01-01T00:00:00.000Z/visible.txt', 'old version');
			await env.bucket.put('.operations/pending/op-001.json', '{"op":"move"}');

			const response = await SELF.fetch(
				authedRequest('http://localhost/', {
					method: 'PROPFIND',
					headers: { Depth: '1' },
				}),
			);
			const body = await response.text();
			expect(body).toContain('visible.txt');
			expect(body).not.toContain('.versions');
			expect(body).not.toContain('.operations');
		});

		it('PROPFIND infinity is rejected for .versions/.operations (VULN-39)', async () => {
			await env.bucket.put('visible.txt', 'hi');
			await env.bucket.put('.versions/2026-01-01T00:00:00.000Z/visible.txt', 'old version');
			await env.bucket.put('.operations/pending/op-001.json', '{"op":"move"}');

			const response = await SELF.fetch(
				authedRequest('http://localhost/', {
					method: 'PROPFIND',
					headers: { Depth: 'infinity' },
				}),
			);
			expect(response.status).toBe(403);
			const body = await response.text();
			expect(body).toContain('infinity is not supported');
		});
	});

	// ─── Listing behavior characterization (B6) ────────────────────
	// These tests lock in current listing behavior BEFORE adding
	// any .trash/ or dot-prefix filtering.

	describe('listing behavior characterization', () => {
		it('root PROPFIND depth 1 returns files at root', async () => {
			// Create a mix of files and folders at root
			await env.bucket.put('readme.txt', 'hello');
			await env.bucket.put('notes.md', 'notes');
			await env.bucket.put('photos/', new Uint8Array(), {
				customMetadata: { resourcetype: '<collection />' },
			});
			await env.bucket.put('photos/pic.jpg', 'img');
			await env.bucket.put('docs/', new Uint8Array(), {
				customMetadata: { resourcetype: '<collection />' },
			});

			const response = await SELF.fetch(
				authedRequest('http://localhost/', {
					method: 'PROPFIND',
					headers: { Depth: '1' },
				}),
			);
			expect(response.status).toBe(207);

			const xml = await response.text();
			// Root itself
			expect(xml).toContain('<href>/</href>');
			// Top-level files appear
			expect(xml).toContain('readme.txt');
			expect(xml).toContain('notes.md');
			// Folder marker keys (trailing-slash) are consumed by R2's delimiter
			// listing as delimited prefixes and listAll does NOT yield them —
			// so folders do NOT appear in depth-1 PROPFIND at root
			expect(xml).not.toContain('photos');
			expect(xml).not.toContain('docs');
			// Nested file should also NOT appear (delimiter scoping)
			expect(xml).not.toContain('pic.jpg');
		});

		it('nested directory PROPFIND returns only subfolder contents', async () => {
			// Create structure: sub/ with children, and a root-level file
			await env.bucket.put('sub/', new Uint8Array(), {
				customMetadata: { resourcetype: '<collection />' },
			});
			await env.bucket.put('sub/alpha.txt', 'a');
			await env.bucket.put('sub/beta.txt', 'b');
			await env.bucket.put('root-only.txt', 'should not appear');

			const response = await SELF.fetch(
				authedRequest('http://localhost/sub/', {
					method: 'PROPFIND',
					headers: { Depth: '1' },
				}),
			);
			expect(response.status).toBe(207);

			const xml = await response.text();
			expect(xml).toContain('<href>/sub/</href>');
			expect(xml).toContain('alpha.txt');
			expect(xml).toContain('beta.txt');
			// Root-level file must not leak into subfolder listing
			expect(xml).not.toContain('root-only.txt');
		});

		it('dot-prefixed keys appear in listings (current behavior)', async () => {
			// Current behavior: no dot-prefix filtering exists
			await env.bucket.put('.hidden', 'secret');
			await env.bucket.put('.DS_Store', 'mac junk');
			await env.bucket.put('normal.txt', 'visible');

			// PROPFIND listing
			const propfindResponse = await SELF.fetch(
				authedRequest('http://localhost/', {
					method: 'PROPFIND',
					headers: { Depth: '1' },
				}),
			);
			expect(propfindResponse.status).toBe(207);
			const xml = await propfindResponse.text();
			expect(xml).toContain('.hidden');
			expect(xml).toContain('.DS_Store');
			expect(xml).toContain('normal.txt');

			// GET directory listing
			const getResponse = await SELF.fetch(authedRequest('http://localhost/', { method: 'GET' }));
			expect(getResponse.status).toBe(200);
			const html = await getResponse.text();
			expect(html).toContain('.hidden');
			expect(html).toContain('.DS_Store');
			expect(html).toContain('normal.txt');
		});

		it('root GET listing returns files as HTML but not folders', async () => {
			await env.bucket.put('file-a.txt', 'a');
			await env.bucket.put('file-b.txt', 'b');
			await env.bucket.put('folder/', new Uint8Array(), {
				customMetadata: { resourcetype: '<collection />' },
			});
			await env.bucket.put('folder/nested.txt', 'nested');

			const response = await SELF.fetch(authedRequest('http://localhost/', { method: 'GET' }));
			expect(response.status).toBe(200);
			expect(response.headers.get('Content-Type')).toBe('text/html; charset=utf-8');

			const html = await response.text();
			expect(html).toContain('file-a.txt');
			expect(html).toContain('file-b.txt');
			// Folder marker keys are consumed by R2 delimiter listing as
			// delimited prefixes — listAll doesn't yield them, so folders
			// do NOT appear in root GET listings
			expect(html).not.toContain('folder');
		});

		it('empty directory PROPFIND returns folder itself but no children', async () => {
			await env.bucket.put('empty/', new Uint8Array(), {
				customMetadata: { resourcetype: '<collection />' },
			});

			const response = await SELF.fetch(
				authedRequest('http://localhost/empty/', {
					method: 'PROPFIND',
					headers: { Depth: '1' },
				}),
			);
			expect(response.status).toBe(207);

			const xml = await response.text();
			// The folder itself should appear
			expect(xml).toContain('<href>/empty/</href>');
			// Only one <response> block (the folder itself, no children)
			const responseMatches = xml.match(/<response>/g);
			expect(responseMatches).toHaveLength(1);
		});
	});

	// ─── R2 bucket soft-delete primitive probe ───────────────────────
	// Confirms the miniflare R2 implementation supports the
	// get → put (different key) → delete (original) sequence.

	describe('R2 bucket soft-delete primitive probe', () => {
		it('get → put (different key with body) → delete (original) all succeed', async () => {
			// 1. PUT an object
			await env.bucket.put('original.txt', 'precious data', {
				customMetadata: { author: 'test' },
			});

			// 2. GET the object
			const obj = await env.bucket.get('original.txt');
			expect(obj).not.toBeNull();
			expect(await obj!.text()).toBe('precious data');

			// 3. PUT to a different key with the body from GET
			// (re-fetch since body was consumed)
			const obj2 = await env.bucket.get('original.txt');
			await env.bucket.put('.trash/probe/original.txt', obj2!.body, {
				customMetadata: {
					...obj2!.customMetadata,
					trash_original_key: 'original.txt',
				},
			});

			// 4. DELETE the original
			await env.bucket.delete('original.txt');

			// 5. Verify: original is gone
			const gone = await env.bucket.head('original.txt');
			expect(gone).toBeNull();

			// 6. Verify: trash copy exists with correct body and metadata
			const trashObj = await env.bucket.get('.trash/probe/original.txt');
			expect(trashObj).not.toBeNull();
			expect(await trashObj!.text()).toBe('precious data');
			expect(trashObj!.customMetadata?.author).toBe('test');
			expect(trashObj!.customMetadata?.trash_original_key).toBe('original.txt');
		});
	});

	// ─── fp-2ru: Origin/CSRF gate ─────────────────────────────────────
	// originCheck rejects state-changing methods from non-allowlisted browser
	// origins. Non-browser clients (no Origin header) and safe methods are
	// passed through. ALLOWED_ORIGINS is set to https://files.filepilot.cloud
	// in vitest.config.ts.

	describe('CSRF origin check (fp-2ru)', () => {
		const ALLOWED = 'https://files.filepilot.cloud';
		const EVIL = 'https://evil.com';

		it('DELETE without Origin passes (non-browser client)', async () => {
			await env.bucket.put('foo.txt', 'hello');
			const response = await SELF.fetch(
				authedRequest('http://localhost/foo.txt', { method: 'DELETE' }),
			);
			expect(response.status).toBe(204);
		});

		it('DELETE with allowlisted Origin passes', async () => {
			await env.bucket.put('foo.txt', 'hello');
			const response = await SELF.fetch(
				authedRequest('http://localhost/foo.txt', {
					method: 'DELETE',
					headers: { Origin: ALLOWED },
				}),
			);
			expect(response.status).toBe(204);
		});

		it('DELETE with foreign Origin returns 403 with CSRF body', async () => {
			await env.bucket.put('foo.txt', 'hello');
			const response = await SELF.fetch(
				authedRequest('http://localhost/foo.txt', {
					method: 'DELETE',
					headers: { Origin: EVIL },
				}),
			);
			expect(response.status).toBe(403);
			expect(await response.text()).toMatch(/CSRF validation/);
			// Original object must still exist — request was rejected before dispatch
			expect(await env.bucket.head('foo.txt')).not.toBeNull();
		});

		it('PUT with foreign Origin returns 403', async () => {
			const response = await SELF.fetch(
				authedRequest('http://localhost/foo.txt', {
					method: 'PUT',
					headers: { Origin: EVIL },
					body: 'attacker payload',
				}),
			);
			expect(response.status).toBe(403);
			expect(await env.bucket.head('foo.txt')).toBeNull();
		});

		it('MOVE with foreign Origin returns 403', async () => {
			await env.bucket.put('a.txt', 'hello');
			const response = await SELF.fetch(
				authedRequest('http://localhost/a.txt', {
					method: 'MOVE',
					headers: {
						Origin: EVIL,
						Destination: 'http://localhost/b.txt',
					},
				}),
			);
			expect(response.status).toBe(403);
			// Source unchanged, destination not created
			expect(await env.bucket.head('a.txt')).not.toBeNull();
			expect(await env.bucket.head('b.txt')).toBeNull();
		});

		it('PROPFIND with foreign Origin still succeeds (safe method)', async () => {
			await env.bucket.put('file.txt', 'x');
			const response = await SELF.fetch(
				authedRequest('http://localhost/', {
					method: 'PROPFIND',
					headers: { Origin: EVIL, Depth: '1' },
				}),
			);
			expect(response.status).toBe(207);
		});

		it('OPTIONS with foreign Origin still succeeds (preflight not blocked)', async () => {
			const response = await SELF.fetch(
				new Request('http://localhost/', {
					method: 'OPTIONS',
					headers: { Origin: EVIL },
				}),
			);
			expect(response.status).toBe(204);
		});
	});
});
