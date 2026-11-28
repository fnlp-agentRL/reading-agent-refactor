import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import { sessionPapers, sessionPaperPage } from '../src/reading-chat/papers.js';
import { ChatStore, terminal } from '../src/reading-chat/store.js';
import { ChatService } from '../src/reading-chat/service.js';
import { buildReadingChatApp } from '../src/reading-chat/app.js';

const roots: string[] = [];
afterEach(async () => { for (const path of roots.splice(0)) await rm(path, { recursive: true, force: true }); });
const candidate = { paperId: '11111111-1111-4111-8111-111111111111', title: 'A real paper', authors: ['Author'], year: 2026, arxivId: '2611.12345', pdfPath: '/private/paper.pdf', metadata: { apiKey: 'private', has_full_text: true } };
async function wait(store: ChatStore, runId: string) { for (let i = 0; i < 300; i++) { const run = await store.run(runId); if (terminal(run.status)) return run; await new Promise(resolve => setTimeout(resolve, 5)); } throw new Error('test timeout'); }

describe('durable research presentation', () => {
  it('projects and deduplicates papers without paths, credentials or evidence badges', () => {
    const state = { candidateRegistry: [['candidate://one', candidate], ['candidate://two', candidate]] };
    const papers = sessionPapers(state);
    expect(papers).toHaveLength(1);
    expect(papers[0]).toEqual({ key: 'candidate://one', title: candidate.title, paperId: candidate.paperId, authors: ['Author'], year: 2026, arxivId: candidate.arxivId });
    expect(JSON.stringify(papers)).not.toMatch(/private|apiKey|evidence|has_full_text/);
    expect(sessionPaperPage(state, 1, 20)).toEqual({ items: [], total: 1, nextCursor: null });
  });
  it('checks ownership for paginated candidates, run lookup and batch progress', async () => {
    const root = await mkdtemp(join(tmpdir(), 'reading-progress-test-')); roots.push(root); const store = new ChatStore(root);
    const service = new ChatService(store, async input => {
      input.emit('tool.call', { toolName: 'search_literature_offline', toolCallId: 'one' });
      await input.checkpoint([], { candidateRegistry: [['candidate://one', candidate]] });
      input.emit('assistant.delta', { delta: 'ready' }); return { answer: 'done' };
    });
    const session = await service.createSession('account:alice'); const run = await service.start('account:alice', session.id, 'private user text', 'lookup-request'); await wait(store, run.id); await service.close();
    const app = await buildReadingChatApp(service, { allowAnonymous: false, tokens: { alice: 'alice', bob: 'bob' } });
    try {
      const headers = { authorization: 'Bearer alice' };
      const page = await app.inject({ method: 'GET', url: `/api/sessions/${session.id}/papers?limit=1`, headers }); expect(page.statusCode).toBe(200); expect(page.json().items[0].paperId).toBe(candidate.paperId);
      expect((await app.inject({ method: 'GET', url: `/api/sessions/${session.id}/papers`, headers: { authorization: 'Bearer bob' } })).statusCode).toBe(404);
      const lookup = await app.inject({ method: 'GET', url: `/api/sessions/${session.id}/runs?request_id=lookup-request`, headers }); expect(lookup.json().items.map((item: { id: string }) => item.id)).toEqual([run.id]);
      const batch = await app.inject({ method: 'POST', url: '/api/runs/status', headers, payload: { runIds: [run.id, run.id] } }); expect(batch.statusCode).toBe(200); expect(batch.json().items).toHaveLength(1); expect(batch.json().items[0].progress.stage).toBe('responding'); expect(batch.body).not.toMatch(/private user text|ownerId|filePath/);
      expect((await app.inject({ method: 'POST', url: '/api/runs/status', headers: { authorization: 'Bearer bob' }, payload: { runIds: [run.id] } })).statusCode).toBe(404);
      expect((await store.events(run.id)).some(event => event.type === 'papers.updated')).toBe(true);
    } finally { await app.close(); }
  });
  it('continues only by explicit user action, reuses saved context, and preserves the old run', async () => {
    const root = await mkdtemp(join(tmpdir(), 'reading-continue-test-')); roots.push(root); const store = new ChatStore(root); let calls = 0;
    const service = new ChatService(store, async input => {
      calls++;
      if (!input.run.continuationOf) { await input.checkpoint([{ role: 'assistant', content: 'saved material' }], { candidateRegistry: [['candidate://one', candidate]] }); throw new Error('temporary outage'); }
      expect(input.session.context[0]!.content).toBe('saved material'); expect(sessionPapers(input.session.readingState)).toHaveLength(1); return { answer: 'continued' };
    });
    const session = await service.createSession('alice'); const original = await service.start('alice', session.id, 'original question'); expect((await wait(store, original.id)).status).toBe('failed');
    expect(calls).toBe(1);
    await expect(service.continueRun('bob', original.id, 'new-request')).rejects.toThrow('not_found');
    const next = await service.continueRun('alice', original.id, 'new-request'); expect(next.id).not.toBe(original.id); expect(next.continuationOf).toBe(original.id);
    expect((await service.continueRun('alice', original.id, 'new-request')).id).toBe(next.id);
    expect((await wait(store, next.id)).answer).toBe('continued'); expect(calls).toBe(2); expect((await store.run(original.id)).status).toBe('failed');
    await expect(service.continueRun('alice', next.id, 'another')).rejects.toThrow('run_not_continuable'); await service.close();
  });
});
