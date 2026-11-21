import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AccessPolicyService } from '../../../core/services/access-policy.service';
import { FilterService } from '../../../core/services/filter.service';
import { OpenAiService } from '../../../core/services/openai.service';
import { SupabaseService } from '../../../core/services/supabase.service';
import { TradeService } from '../../../core/services/trade.service';
import { UserDataService } from '../../../core/services/user-data/user-data.service';
import { UserOperation, UserSessionService } from '../../../core/services/user-session.service';
import { CoachChatRequest } from './coach-chat.model';
import { CoachChatService } from './coach-chat.service';
import { CoachHistoryService } from '../history/coach-history.service';

const answer = { meaning: 'Review sizing.', evidence: 'No saved history for this selection.', nextStep: 'Write your session plan.' };
interface Call { table: string; operation: string; filters: Record<string, unknown>; body?: any; columns?: string; orders?: any[]; limits?: any[]; }
function setup() {
    const userId = signal<string | null>('owner'), demo = signal(false), allowed = signal(true);
    let controller = new AbortController();
    let rows: any[] = [];
    let fail = false;
    let missing = false;
    const calls: Call[] = [];
    const deferred = new Map<string, Promise<any>[]>();
    const from = vi.fn((table: string) => {
        const call: Call = { table, operation: 'select', filters: {} };
        const query = {
            select: (columns: string) => { call.columns = columns; return query; },
            order: (column: string, options: any) => { (call.orders ??= []).push({ column, ...options }); return query; },
            limit: (count: number, options: any) => { (call.limits ??= []).push({ count, ...options }); return query; }, maybeSingle: () => query,
            or: (cursor: string) => { call.filters['cursor'] = cursor; return query; },
            eq: (key: string, value: unknown) => { call.filters[key] = value; return query; },
            upsert: (body: any, options: any) => { expect(options.ignoreDuplicates).toBe(true); call.body = body; call.operation = 'upsert'; return query; },
            delete: () => { call.operation = 'delete'; return query; }, abortSignal: () => query,
            then: (resolve: (result: any) => unknown, reject: (error: unknown) => unknown) => {
                calls.push(call);
                const held = call.operation === 'select' ? deferred.get(table)?.shift() : undefined;
                const data = table === 'live_coach_ai_usage' ? { count: 4 }
                    : call.columns?.includes('coach_chat_turns(') ? missing ? null : { id: call.filters['id'], title: 'Saved session', coach_chat_turns: rows } : rows;
                return (held ?? Promise.resolve({ data, error: fail ? new Error('offline') : null })).then(resolve, reject);
            },
        };
        return query;
    });
    const askCoach = vi.fn(async (_request: CoachChatRequest, _signal: AbortSignal) => answer);
    const ensureSaved = vi.fn(async (_id: string) => true);
    TestBed.configureTestingModule({ providers: [CoachChatService,
        { provide: SupabaseService, useValue: { client: { from } } },
        { provide: UserSessionService, useValue: { userId, isCurrent: (scope: UserOperation) => scope.userId === userId() && !scope.signal.aborted } },
        { provide: AccessPolicyService, useValue: { demo, canAct: () => allowed() && !demo(), capture: () => ({ userId: userId()!, signal: controller.signal }) } },
        { provide: OpenAiService, useValue: { askCoach } },
        { provide: CoachHistoryService, useValue: { ensureSaved, removed: signal(new Set()) } },
        { provide: TradeService, useValue: { trades: signal([]) } },
        { provide: FilterService, useValue: { filters: signal({ accountIds: ['a'], accountSelectionActive: true }) } },
        { provide: UserDataService, useValue: { dataLoaded: signal(false) } },
    ] });
    const service = TestBed.inject(CoachChatService); TestBed.tick();
    return { service, askCoach, ensureSaved, calls, from, demo, allowed, setRows: (value: any[]) => { rows = value; }, fail: (value = true) => { fail = value; },
        missing: (value = true) => { missing = value; },
        holdRead: (table: string) => {
            let resolve!: (result: any) => void;
            const promise = new Promise(done => { resolve = done; });
            deferred.set(table, [...(deferred.get(table) ?? []), promise]);
            return resolve;
        },
        switchUser: (id: string | null) => { controller.abort(); controller = new AbortController(); userId.set(id); TestBed.tick(); } };
}
beforeEach(() => localStorage.clear());
afterEach(() => { TestBed.resetTestingModule(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
describe('Ask Coach state', () => {
    it('shares an in-flight open of the same chat rather than sending duplicate history reads', async () => {
        const { service, calls, holdRead } = setup();
        const done = holdRead('coach_conversations'); const opening = service.open('thread');
        await service.open('thread');
        expect(calls).toHaveLength(1);
        done({ data: { id: 'thread', title: 'Saved', coach_chat_turns: [] }, error: null }); await opening;
        expect(service.loading()).toBe(false);
    });
    it.each(['', '2026-02-30', 'not-a-day'])('rejects an invalid trading day before creating a chat or spending quota: %s', async day => {
        const { service, calls, askCoach } = setup();
        service.day.set(day); service.draft.set('Review my day.'); await service.send();
        expect(service.error()).toContain('valid trading day');
        expect(calls).toEqual([]); expect(askCoach).not.toHaveBeenCalled(); expect(service.pending()).toBeNull();
    });
    it('restores the day of a voice-only chat and locks switching/deletion while talking', async () => {
        const { service, holdRead, calls } = setup();
        const done = holdRead('coach_conversations'); const loading = service.open('voice-chat');
        done({ data: { id: 'voice-chat', title: 'Voice', coach_chat_turns: [], coach_voice_messages: [{
            session_id: 'session', item_id: 'item', role: 'user', content: 'Review my rules.', interrupted: false,
            created_at: '2026-10-08T12:00:00Z', context: { tradeDate: '2026-10-07' },
        }] }, error: null });
        await loading; expect(service.day()).toBe('2026-10-07'); expect(service.voiceMessages()).toHaveLength(1);
        service.voiceActive.set(true); const count = calls.length;
        service.newConversation(); await service.open('other'); await service.remove();
        expect(service.conversationId()).toBe('voice-chat'); expect(calls).toHaveLength(count); expect(service.canReply()).toBe(false);
    });
    it('keeps typed chats readable before the optional voice migration is deployed', async () => {
        const { service, holdRead, calls } = setup();
        const done = holdRead('coach_conversations'); const loading = service.open('old-chat');
        done({ data: null, error: { code: 'PGRST200', message: 'Could not find relationship to coach_voice_messages' } });
        await loading; expect(service.loadFailed()).toBe(false);
        expect(calls).toHaveLength(2); expect(calls[1].columns).not.toContain('coach_voice_messages');
    });
    it('keeps the original observation across retries and sends only after it is saved', async () => {
        const { service, askCoach, ensureSaved, switchUser } = setup();
        const comment = { id: 1, historyId: 'saved-observation', time: 1000, title: 'Position increased', text: 'Now 3 contracts.', personalized: false };
        service.reply(comment); expect(askCoach).not.toHaveBeenCalled();
        ensureSaved.mockResolvedValueOnce(false);
        service.draft.set('What changed?'); await service.send();
        expect(askCoach).not.toHaveBeenCalled(); expect(service.error()).toContain('original update has not saved');
        comment.text = 'A newer event'; service.day.set('2026-09-01');
        await service.send(true);
        expect(ensureSaved).toHaveBeenCalledWith('saved-observation');
        expect(askCoach.mock.calls[0][0].context.replyTo).toMatchObject({ text: 'Now 3 contracts.', observedAt: '1970-01-01T00:00:01.000Z' });
        expect(service.turns()[0].context.replyTo?.text).toBe('Now 3 contracts.');
        expect(service.replyTo()).toBeNull();
        service.reply(comment); switchUser('other'); expect(service.replyTo()).toBeNull();
    });
    it('does not call AI until Send; allows the first question without trade data and saves no client-forged answers', async () => {
        const { service, askCoach, calls } = setup();
        expect(calls).toHaveLength(0);
        expect(askCoach).not.toHaveBeenCalled();
        service.draft.set('Help me plan.'); await service.send();
        expect(askCoach).toHaveBeenCalledTimes(1);
        expect(askCoach.mock.calls[0][0].context).toMatchObject({ dataReady: false, summary: null, accountIds: ['a'] });
        expect(service.turns()[0].answer).toEqual(answer);
        expect(calls.find(c => c.operation === 'upsert')?.body.user_id).toBe('owner');
        expect(calls.some(c => c.table === 'coach_chat_turns' && c.operation !== 'select')).toBe(false);
        expect(calls.filter(c => c.operation === 'select')).toEqual([]);
        expect(service.allowance()).toBeNull();
        await service.refreshAllowance(); expect(service.allowance()?.remaining).toBe(26);
    });
    it('retries with the identical question ID and captured context, even if the selected day changes', async () => {
        const { service, askCoach } = setup();
        askCoach.mockRejectedValueOnce(new Error('offline'));
        service.draft.set('Review this day.'); await service.send();
        const request = askCoach.mock.calls[0][0];
        service.day.set('2026-09-01'); await service.send(true);
        expect(askCoach.mock.calls[1][0]).toEqual(request);
        expect(service.turns()).toHaveLength(1);
        expect(service.pending()).toBeNull();
    });
    it('suppresses repeated sends, cancels without stale completion, and recovers a saved answer on refresh', async () => {
        const { service, askCoach, setRows } = setup();
        let resolve!: (value: typeof answer) => void;
        askCoach.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
        service.draft.set('Plan my day.'); const running = service.send();
        await vi.waitFor(() => expect(askCoach).toHaveBeenCalledTimes(1));
        await service.send(); expect(askCoach).toHaveBeenCalledTimes(1);
        const request = service.pending()!;
        service.cancel(); resolve(answer); await running;
        expect(service.turns()).toHaveLength(0);
        setRows([{ id: request.turnId, conversation_id: request.conversationId, prompt: request.message, context: request.context, answer }]);
        await service.open(request.conversationId);
        expect(service.turns()).toHaveLength(1); expect(service.pending()).toBeNull();
        expect(askCoach).toHaveBeenCalledTimes(1);
    });
    it('clears private state and ignores in-flight responses after switching users', async () => {
        const { service, askCoach, switchUser } = setup();
        let resolve!: (value: typeof answer) => void;
        askCoach.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
        service.draft.set('Private question'); const running = service.send();
        await vi.waitFor(() => expect(askCoach).toHaveBeenCalledTimes(1));
        switchUser('other'); resolve(answer); await running;
        expect(service.turns()).toEqual([]); expect(service.draft()).toBe(''); expect(service.pending()).toBeNull();
        expect(service.conversationId()).toBeNull();
    });
    it('allows read/delete after downgrade but blocks new AI and all demo operations', async () => {
        const { service, askCoach, allowed, demo, calls } = setup();
        allowed.set(false); TestBed.tick();
        await service.open('thread'); service.draft.set('Question'); await service.send();
        expect(askCoach).not.toHaveBeenCalled(); await service.remove();
        expect(calls.find(c => c.operation === 'delete')?.filters).toEqual({ user_id: 'owner', id: 'thread' });
        expect(calls.every(c => c.operation !== 'delete' || c.table === 'coach_conversations')).toBe(true);
        calls.length = 0; demo.set(true); TestBed.tick();
        await service.loadConversations(); await service.refreshAllowance(); await service.open('thread'); await service.send();
        expect(calls).toEqual([]);
    });
    it('does not display an invented full allowance when the usage read fails', async () => {
        const { service, fail } = setup(); fail(); await service.refreshAllowance(); expect(service.allowance()).toBeNull();
    });

    it('ends the loading state even when an underlying auth or AI promise never settles', async () => {
        const { service, askCoach } = setup();
        vi.useFakeTimers(); askCoach.mockImplementationOnce(() => new Promise(() => {}));
        service.draft.set('Question'); const running = service.send();
        await vi.advanceTimersByTimeAsync(45_001); await running;
        expect(service.busy()).toBe(false); expect(service.error()).toContain('timed out');
        expect(service.pending()).not.toBeNull(); expect(service.turns()).toEqual([]);
    });
});

describe('earlier voice transcript history', () => {
    const message = (index: number) => ({ session_id: 'a0000000-0000-4000-8000-000000000001', item_id: `item-${String(index).padStart(4, '0')}`,
        role: 'user', content: `Message ${index}`, interrupted: false, created_at: '2026-11-21T12:00:00Z',
        context: { tradeDate: '2026-11-21', capturedAt: '2026-11-21T12:00:00Z', accountIds: null, dataReady: false, summary: null } });
    async function openLatest(test: ReturnType<typeof setup>) {
        const done = test.holdRead('coach_conversations'); const opening = test.service.open('thread');
        done({ data: { id: 'thread', title: 'Voice', coach_chat_turns: [],
            coach_voice_messages: Array.from({ length: 201 }, (_, index) => message(300 - index)) }, error: null });
        await opening;
    }
    it('opens the newest page and loads earlier messages by owner-scoped stable cursor', async () => {
        const test = setup(); await openLatest(test);
        const { service, calls, setRows, askCoach } = test;
        expect(service.voiceMessages()[0].item_id).toBe('item-0101'); expect(service.voiceMessages().at(-1)?.item_id).toBe('item-0300');
        expect(service.hasEarlierVoice()).toBe(true);
        expect(calls[0].orders).toContainEqual({ column: 'created_at', referencedTable: 'coach_voice_messages', ascending: false });
        expect(calls[0].limits).toContainEqual({ count: 201, referencedTable: 'coach_voice_messages' });
        setRows([message(100), message(99)]); await service.loadEarlierVoice();
        expect(service.voiceMessages()).toHaveLength(202); expect(service.voiceMessages()[0].item_id).toBe('item-0099');
        expect(service.hasEarlierVoice()).toBe(false);
        expect(calls[1]).toMatchObject({ table: 'coach_voice_messages', filters: { user_id: 'owner', conversation_id: 'thread' } });
        expect(calls[1].filters['cursor']).toContain('session_id.lt.');
        expect(askCoach).not.toHaveBeenCalled();
    });
    it('retains loaded history on failure, suppresses duplicate loads, and retries without generating AI', async () => {
        const test = setup(); await openLatest(test);
        const { service, holdRead, calls, setRows } = test;
        const done = holdRead('coach_voice_messages'); const older = service.loadEarlierVoice();
        await service.loadEarlierVoice(); expect(calls).toHaveLength(2);
        service.draft.set('Do not send during pagination'); await service.send();
        expect(service.canReply()).toBe(false);
        done({ data: null, error: new Error('offline') }); await older;
        expect(service.historyError()).toContain('earlier'); expect(service.voiceMessages()).toHaveLength(200);
        expect(service.loadingEarlier()).toBe(false); expect(service.hasEarlierVoice()).toBe(true);
        setRows([message(100)]); await service.loadEarlierVoice();
        expect(service.historyError()).toBeNull(); expect(service.voiceMessages()).toHaveLength(201);
    });
    it('discards late earlier-history responses after a new conversation or an owner change', async () => {
        const test = setup(); await openLatest(test);
        const done = test.holdRead('coach_voice_messages'); const older = test.service.loadEarlierVoice();
        await Promise.resolve(); test.service.newConversation();
        done({ data: [message(100)], error: null }); await older;
        expect(test.service.voiceMessages()).toEqual([]); expect(test.service.loadingEarlier()).toBe(false);
        await openLatest(test);
        const finish = test.holdRead('coach_voice_messages'); const privateRead = test.service.loadEarlierVoice();
        await Promise.resolve(); test.switchUser('other');
        finish({ data: [message(100)], error: null }); await privateRead;
        expect(test.service.voiceMessages()).toEqual([]); expect(test.service.hasEarlierVoice()).toBe(false);
    });
});

describe('Coach continuity', () => {
    const id = 'a0000000-0000-4000-8000-000000000001';
    const second = 'b0000000-0000-4000-8000-000000000002';
    const key = 'nvzn_coach_selected_chat:owner';
    const turn = { id: 'turn', conversation_id: id, prompt: 'Review my day', answer, created_at: '2026-09-28T15:00:00Z',
        context: { tradeDate: '2026-09-28', capturedAt: '2026-09-28T15:00:00Z', accountIds: null, dataReady: false, summary: null } };

    it('restores only on first widget open using one owner-filtered read; no menu, usage, AI or writes', async () => {
        const first = setup(); first.setRows([turn]); await first.service.open(id);
        expect(JSON.parse(localStorage.getItem(key)!)).toBe(id);
        first.service.draft.set('Unsent private draft');
        TestBed.resetTestingModule();
        const next = setup(); next.setRows([turn]);
        expect(next.calls).toEqual([]); expect(next.service.conversationId()).toBeNull();
        await next.service.resume(); await next.service.resume();
        expect(next.calls).toHaveLength(1);
        expect(next.calls[0]).toMatchObject({ table: 'coach_conversations', operation: 'select', filters: { user_id: 'owner', id } });
        expect(next.calls[0].columns).toContain('coach_chat_turns(');
        expect(next.service.conversationId()).toBe(id); expect(next.service.conversationTitle()).toBe('Saved session');
        expect(next.service.turns()).toEqual([turn]); expect(next.service.day()).toBe('2026-09-28');
        expect(next.service.draft()).toBe(''); expect(next.askCoach).not.toHaveBeenCalled();
        expect(localStorage.getItem(key)).not.toContain('draft');
    });

    it('remembers a server-created chat even if its first answer fails, but never stores unsent drafts', async () => {
        const { service, askCoach } = setup();
        service.draft.set('Private message'); askCoach.mockRejectedValueOnce(new Error('offline')); await service.send();
        expect(JSON.parse(localStorage.getItem(key)!)).toBe(service.conversationId());
        expect(service.conversationTitle()).toBe('Private message');
        expect(localStorage.getItem(key)).not.toContain('Private message');
    });

    it('does not repeat an in-flight restoration or apply it after New chat or another selection', async () => {
        localStorage.setItem(key, JSON.stringify(id));
        const { service, calls, holdRead } = setup();
        const done = holdRead('coach_conversations'); const loading = service.resume();
        await service.resume(); expect(calls).toHaveLength(1);
        service.newConversation();
        done({ data: { id, title: 'Old chat', coach_chat_turns: [turn] }, error: null }); await loading;
        expect(service.conversationId()).toBeNull(); expect(service.turns()).toEqual([]); expect(localStorage.getItem(key)).toBeNull();
        const slowDone = holdRead('coach_conversations'); const slow = service.open(id);
        await Promise.resolve(); await service.open(second);
        slowDone({ data: { id, title: 'Old chat', coach_chat_turns: [turn] }, error: null }); await slow;
        expect(service.conversationId()).toBe(second); expect(JSON.parse(localStorage.getItem(key)!)).toBe(second);
    });

    it('preserves the bookmark on network failure, blocks send, and allows explicit retry', async () => {
        localStorage.setItem(key, JSON.stringify(id));
        const { service, fail, calls, askCoach, setRows } = setup(); fail(); await service.resume();
        expect(service.loadFailed()).toBe(true); expect(service.loading()).toBe(false);
        service.draft.set('My next question'); await service.send(); await service.resume();
        expect(askCoach).not.toHaveBeenCalled(); expect(calls).toHaveLength(1);
        expect(JSON.parse(localStorage.getItem(key)!)).toBe(id);
        fail(false); setRows([turn]); await service.open(id);
        expect(service.loadFailed()).toBe(false); expect(service.draft()).toBe('My next question');
        expect(service.day()).toBe('2026-09-28'); expect(service.notice()).toBeNull();
        service.day.set('2026-09-30'); await service.open(id); expect(service.day()).toBe('2026-09-30');
    });

    it('forgets deleted/unavailable chats without recreating them or clearing another tab’s selection', async () => {
        localStorage.setItem(key, JSON.stringify(id));
        const { service, calls, missing } = setup(); missing(); await service.resume();
        expect(service.conversationId()).toBeNull(); expect(service.notice()).toContain('no longer available');
        expect(localStorage.getItem(key)).toBeNull(); expect(calls.every(call => call.operation === 'select')).toBe(true);
        localStorage.setItem(key, JSON.stringify(second)); await service.open(id);
        expect(JSON.parse(localStorage.getItem(key)!)).toBe(second);
        missing(false); await service.open(second); await service.remove();
        expect(service.conversationId()).toBeNull(); expect(localStorage.getItem(key)).toBeNull();
        await service.resume(); expect(service.conversationId()).toBeNull();
    });

    it('isolates saved selection and late results by user/demo, including read-only downgraded users', async () => {
        localStorage.setItem(key, JSON.stringify(id));
        localStorage.setItem('nvzn_coach_selected_chat:other', JSON.stringify(second));
        const { service, calls, switchUser, demo, allowed, holdRead } = setup();
        const done = holdRead('coach_conversations'); const old = service.resume();
        await Promise.resolve(); switchUser('other');
        done({ data: { id, title: 'Private', coach_chat_turns: [turn] }, error: null }); await old;
        expect(service.turns()).toEqual([]); expect(service.conversationTitle()).toBeNull();
        allowed.set(false); TestBed.tick(); await service.resume();
        expect(service.conversationId()).toBe(second); expect(calls.at(-1)?.filters).toEqual({ user_id: 'other', id: second });
        demo.set(true); TestBed.tick(); const before = calls.length; await service.resume();
        expect(calls).toHaveLength(before); expect(service.conversationId()).toBeNull();
        demo.set(false); TestBed.tick(); await service.resume(); expect(service.conversationId()).toBe(second);
        switchUser(null); await service.resume(); expect(service.turns()).toEqual([]);
        expect(JSON.parse(localStorage.getItem(key)!)).toBe(id);
    });

    it('ignores malformed bookmarks and keeps chat usable when storage is blocked', async () => {
        localStorage.setItem(key, JSON.stringify({ id, content: 'Do not restore' }));
        const { service, calls } = setup(); await service.resume(); expect(calls).toEqual([]);
        const storage = localStorage;
        vi.stubGlobal('localStorage', { getItem: (key: string) => storage.getItem(key), setItem: () => { throw new Error('blocked'); } });
        await service.open(id);
        expect(service.storageWarning()).toBe(true); expect(service.error()).toBeNull();
        expect(service.conversationId()).toBe(id);
    });

    it('replies in the existing conversation with the saved date, without overwriting a draft or sending automatically', async () => {
        const { service, askCoach, allowed } = setup(); await service.open(id);
        const comment = { id: 1, historyId: 'observation', time: Date.parse('2026-09-18T15:00:00Z'), title: 'Size increased', text: 'Now 3 contracts.', personalized: false };
        service.draft.set('My follow-up'); expect(service.reply(comment, '2026-09-18')).toBe(true);
        expect(service.day()).toBe('2026-09-18'); expect(service.conversationId()).toBe(id); expect(service.draft()).toBe('My follow-up');
        expect(askCoach).not.toHaveBeenCalled(); await service.send();
        expect(askCoach.mock.calls[0][0]).toMatchObject({ conversationId: id, context: { tradeDate: '2026-09-18', replyTo: { id: 'observation', text: comment.text } } });
        service.loading.set(true); expect(service.reply(comment)).toBe(false);
        service.loading.set(false); service.deleting.set(true); expect(service.reply(comment)).toBe(false);
        service.deleting.set(false); allowed.set(false); expect(service.reply(comment)).toBe(false);
    });

    it('finishes a saved-history read if AI access is revoked while restoring', async () => {
        localStorage.setItem(key, JSON.stringify(id));
        const { service, allowed, holdRead } = setup();
        const done = holdRead('coach_conversations'); const read = service.resume(); await Promise.resolve();
        allowed.set(false); TestBed.tick();
        done({ data: { id, title: 'Saved session', coach_chat_turns: [turn] }, error: null }); await read;
        expect(service.turns()).toEqual([turn]); expect(service.loading()).toBe(false); expect(service.canReply()).toBe(false);
    });

    it('does not erase another tab’s selection when deleting the current conversation', async () => {
        const { service } = setup(); await service.open(id);
        localStorage.setItem(key, JSON.stringify(second)); await service.remove();
        expect(service.conversationId()).toBeNull(); expect(JSON.parse(localStorage.getItem(key)!)).toBe(second);
    });
});

describe('Coach menu reads', () => {
    const thread = (id: string) => ({ id, title: id, created_at: '2026-09-28T12:00:00Z' });

    it('caches menu reads for 30 seconds, with explicit refresh and no AI requests', async () => {
        vi.useFakeTimers(); vi.setSystemTime(new Date('2026-09-28T12:00:00Z'));
        const { service, calls, askCoach, setRows } = setup(); setRows([thread('first')]);
        expect(calls).toEqual([]);
        await service.loadConversations(); await service.refreshAllowance();
        await service.loadConversations(); await service.refreshAllowance();
        expect(calls).toHaveLength(2);
        await service.loadConversations(false, true); await service.refreshAllowance(true);
        expect(calls).toHaveLength(4);
        vi.setSystemTime(new Date('2026-09-28T12:00:31Z'));
        await service.loadConversations(); await service.refreshAllowance();
        expect(calls).toHaveLength(6);
        expect(askCoach).not.toHaveBeenCalled();
    });

    it('coalesces repeated reads while requests are pending', async () => {
        const { service, calls, holdRead } = setup();
        const listDone = holdRead('coach_conversations'), usageDone = holdRead('live_coach_ai_usage');
        const list = service.loadConversations(), usage = service.refreshAllowance();
        await service.loadConversations();
        expect(service.refreshAllowance()).toBe(usage);
        listDone({ data: [], error: null }); usageDone({ data: { count: 5 }, error: null });
        await Promise.all([list, usage]);
        expect(calls).toHaveLength(2); expect(service.allowance()?.remaining).toBe(25);
    });

    it('keeps loaded older pages when reopened and does not cache failed reads', async () => {
        const { service, setRows, calls, fail } = setup();
        setRows(Array.from({ length: 31 }, (_, i) => thread(`chat-${i}`)));
        await service.loadConversations(); expect(service.hasMore()).toBe(true);
        setRows([thread('older')]); await service.loadConversations(true);
        expect(calls[1].filters['cursor']).toContain('chat-29');
        expect(service.conversations()).toHaveLength(31); expect(service.hasMore()).toBe(false);
        await service.loadConversations(); expect(calls).toHaveLength(2);
        fail(); await service.loadConversations(false, true); await service.refreshAllowance();
        expect(service.listError()).toBeTruthy(); expect(service.allowance()).toBeNull();
        fail(false); await service.loadConversations(); await service.refreshAllowance();
        expect(calls).toHaveLength(6); expect(service.listError()).toBeNull(); expect(service.allowance()?.remaining).toBe(26);
    });

    it('invalidates menus after creating a chat even when AI fails, and reads them only on demand', async () => {
        const { service, calls, askCoach } = setup();
        await service.loadConversations(); await service.refreshAllowance();
        askCoach.mockRejectedValueOnce(new Error('offline'));
        service.draft.set('Plan'); await service.send();
        expect(service.allowance()).toBeNull();
        expect(calls.filter(c => c.operation === 'select')).toHaveLength(2);
        await service.loadConversations(); await service.refreshAllowance();
        expect(calls.filter(c => c.operation === 'select')).toHaveLength(4);
    });

    it('does not let a pre-delete list restore the removed chat', async () => {
        const { service, calls, setRows, holdRead } = setup();
        setRows([thread('deleted')]); await service.loadConversations();
        const done = holdRead('coach_conversations'); const pending = service.loadConversations(false, true);
        await Promise.resolve(); service.conversationId.set('deleted'); await service.remove();
        done({ data: [thread('deleted')], error: null }); await pending;
        expect(service.conversations()).toEqual([]);
        setRows([]); await service.loadConversations();
        expect(calls.filter(c => c.table === 'coach_conversations' && c.operation === 'select')).toHaveLength(3);
    });

    it('invalidates speech usage without fetching and ignores older in-flight usage results', async () => {
        const { service, calls, holdRead } = setup();
        const done = holdRead('live_coach_ai_usage'); const oldRead = service.refreshAllowance();
        await Promise.resolve(); service.invalidateAllowance();
        expect(service.allowance()).toBeNull(); expect(calls).toHaveLength(1);
        await service.refreshAllowance();
        done({ data: { count: 0 }, error: null }); await oldRead;
        expect(service.allowance()?.remaining).toBe(26); expect(calls).toHaveLength(2);
    });

    it('discards caches and late reads on owner/demo changes without automatically reloading', async () => {
        const { service, calls, switchUser, demo, holdRead, setRows } = setup();
        setRows([thread('private')]); await service.loadConversations(); await service.refreshAllowance();
        const listDone = holdRead('coach_conversations'), usageDone = holdRead('live_coach_ai_usage');
        const list = service.loadConversations(false, true), usage = service.refreshAllowance(true);
        await Promise.resolve(); switchUser('other');
        listDone({ data: [thread('private')], error: null }); usageDone({ data: { count: 25 }, error: null });
        await Promise.all([list, usage]);
        expect(service.conversations()).toEqual([]); expect(service.allowance()).toBeNull();
        setRows([]); await service.loadConversations(); await service.refreshAllowance();
        expect(calls.slice(-2).every(c => c.filters['user_id'] === 'other')).toBe(true);
        const beforeDemo = calls.length;
        demo.set(true); TestBed.tick();
        expect(service.allowance()).toBeNull(); expect(service.conversations()).toEqual([]);
        await service.loadConversations(); await service.refreshAllowance(); expect(calls).toHaveLength(beforeDemo);
        demo.set(false); TestBed.tick(); await service.loadConversations(); await service.refreshAllowance();
        expect(calls).toHaveLength(beforeDemo + 2);
    });

    it('refreshes at UTC midnight even with a fresh cache, and ignores results crossing midnight', async () => {
        vi.useFakeTimers(); vi.setSystemTime(new Date('2026-09-28T23:59:59Z'));
        const { service, calls, holdRead } = setup();
        await service.refreshAllowance();
        const done = holdRead('live_coach_ai_usage'); const pending = service.refreshAllowance(true);
        await Promise.resolve(); vi.setSystemTime(new Date('2026-09-29T00:00:01Z'));
        done({ data: { count: 29 }, error: null }); await pending;
        expect(service.allowance()).toBeNull();
        await service.refreshAllowance();
        expect(service.allowance()?.day).toBe('2026-09-29'); expect(calls.at(-1)?.filters['day']).toBe('2026-09-29');
    });
});
