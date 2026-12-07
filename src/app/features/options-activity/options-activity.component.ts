import { ChangeDetectionStrategy, Component, computed, effect, inject, input, signal } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute } from '@angular/router';
import { map } from 'rxjs';
import { OptionsActivityService, type OptionsActivityPage } from './options-activity.service';

interface ActivityView extends OptionsActivityPage { accountId: string; day: string | null; }

@Component({
    selector: 'app-options-activity',
    standalone: true,
    changeDetection: ChangeDetectionStrategy.OnPush,
    templateUrl: './options-activity.component.html',
    styleUrl: './options-activity.component.scss',
})
export class OptionsActivityComponent {
    private readonly service = inject(OptionsActivityService);
    private readonly route = inject(ActivatedRoute);
    private readonly routeAccount = toSignal(this.route.queryParamMap.pipe(map(params => params.get('optionsAccount'))), {
        initialValue: this.route.snapshot.queryParamMap.get('optionsAccount'),
    });
    private readonly selection = signal<{ accountId: string; routeAccount: string | null } | null>(null);
    private readonly page = signal<ActivityView | null>(null);
    private pageRequest = 0;
    private accountsRequest = 0;

    readonly date = input<string | null>(null);
    readonly accounts = this.service.accounts;
    readonly loadingAccounts = signal(false);
    readonly loadingPage = signal(false);
    readonly accountsError = signal(false);
    readonly pageError = signal(false);
    readonly account = computed(() => {
        const requested = this.routeAccount();
        const selection = this.selection();
        const id = selection?.routeAccount === requested ? selection.accountId : requested;
        const list = this.accounts() ?? [];
        return list.find(account => account.id === id) ?? list[0] ?? null;
    });
    private readonly accountId = computed(() => this.account()?.id ?? null);
    readonly activity = computed(() => {
        const page = this.page();
        return page && page.accountId === this.accountId() && page.day === this.date() ? page : null;
    });

    constructor() {
        effect(onCleanup => {
            if (this.service.allowed()) void this.loadAccounts();
            else { this.loadingAccounts.set(false); this.accountsError.set(false); }
            onCleanup(() => this.accountsRequest++);
        });
        effect(onCleanup => {
            const accountId = this.accountId();
            const day = this.date();
            this.page.set(null);
            this.pageError.set(false);
            this.loadingPage.set(false);
            if (accountId) void this.loadPage(accountId, day, 0);
            onCleanup(() => this.pageRequest++);
        });
    }

    select(accountId: string): void { this.selection.set({ accountId, routeAccount: this.routeAccount() }); }

    async loadAccounts(): Promise<void> {
        const request = ++this.accountsRequest;
        this.loadingAccounts.set(true);
        this.accountsError.set(false);
        try { await this.service.loadAccounts(); }
        catch { if (request === this.accountsRequest) this.accountsError.set(true); }
        finally { if (request === this.accountsRequest) this.loadingAccounts.set(false); }
    }

    nextPage(): void {
        const accountId = this.accountId();
        if (accountId && !this.loadingPage()) void this.loadPage(accountId, this.date(), this.activity()?.nextOffset ?? 0);
    }

    private async loadPage(accountId: string, day: string | null, offset: number): Promise<void> {
        const request = ++this.pageRequest;
        this.loadingPage.set(true);
        this.pageError.set(false);
        try {
            const page = await this.service.readPage(accountId, day, offset);
            if (request !== this.pageRequest) return;
            const rows = offset > 0 ? [...(this.activity()?.rows ?? []), ...page.rows] : page.rows;
            this.page.set({ ...page, accountId, day, rows });
        } catch { if (request === this.pageRequest) this.pageError.set(true); }
        finally { if (request === this.pageRequest) this.loadingPage.set(false); }
    }
}
