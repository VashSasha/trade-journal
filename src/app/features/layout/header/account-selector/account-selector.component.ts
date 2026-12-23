import { afterNextRender, Component, computed, inject, Injector, signal, OnInit, HostListener, ElementRef, viewChild, viewChildren } from '@angular/core';
import { CurrencyPipe } from '@angular/common';
import { RouterLink } from '@angular/router';
import { AccountService } from '../../../../core/services/account.service';
import { OptionsActivityService } from '../../../options-activity/options-activity.service';

const ACCOUNT_ASSET_TABS = [
    { id: 'futures', label: 'Futures' },
    { id: 'options', label: 'Options' },
    { id: 'equities', label: 'Equities' },
] as const;
type AccountAssetTab = typeof ACCOUNT_ASSET_TABS[number]['id'];

@Component({
    selector: 'app-account-selector',
    standalone: true,
    imports: [CurrencyPipe, RouterLink],
    templateUrl: './account-selector.component.html',
    styleUrl: './account-selector.component.scss'
})
export class AccountSelectorComponent implements OnInit {
    accountService = inject(AccountService);
    private readonly options = inject(OptionsActivityService);
    private elRef = inject(ElementRef);
    private readonly injector = inject(Injector);
    private readonly trigger = viewChild<ElementRef<HTMLButtonElement>>('trigger');
    private readonly closeButton = viewChild<ElementRef<HTMLButtonElement>>('closeButton');
    private readonly assetTabButtons = viewChildren<ElementRef<HTMLButtonElement>>('assetTab');

    dropdownOpen = signal(false);
    readonly assetTabs = ACCOUNT_ASSET_TABS;
    readonly activeAsset = signal<AccountAssetTab>('futures');
    readonly search = signal('');
    readonly historyExpanded = signal(false);
    readonly optionsAccounts = this.options.accounts;
    readonly optionsLoading = signal(false);
    readonly optionsLoadFailed = signal(false);
    readonly matchingActive = computed(() => this.matchAccounts(this.accountService.accounts()));
    readonly matchingHistory = computed(() => this.matchAccounts(this.accountService.historicalAccounts()));
    readonly matchingOptions = computed(() => {
        const query = this.search().trim().toLowerCase();
        return (this.optionsAccounts() ?? []).filter(account => account.label.toLowerCase().includes(query));
    });
    readonly showHistory = computed(() => !!this.search().trim() || this.historyExpanded());
    readonly selectedHistoryCount = computed(() => {
        const selected = new Set(this.accountService.selectedIds());
        return this.accountService.historicalAccounts().filter(a => selected.has(a.id)).length;
    });

    private matchAccounts<T extends { id: number; name: string; accountType?: string }>(accounts: T[]): T[] {
        const query = this.search().trim().toLowerCase();
        return query ? accounts.filter(a => `${a.name} ${a.id} ${a.accountType ?? ''} Tradovate futures`.toLowerCase().includes(query)) : accounts;
    }
    readonly selectionLabel = computed(() => {
        const ids = this.accountService.selectedIds();
        if (!ids.length) return 'Select accounts';
        if (ids.length > 1) return `${ids.length} accounts selected`;
        return [...this.accountService.accounts(), ...this.accountService.historicalAccounts()]
            .find(account => account.id === ids[0])?.name || 'Account balance';
    });

    ngOnInit(): void {
        this.accountService.init();
    }

    toggleDropdown(): void {
        if (this.dropdownOpen()) { this.closeDropdown(); return; }
        this.dropdownOpen.set(true);
        if (this.activeAsset() === 'options') void this.loadOptionsAccounts();
        afterNextRender(() => {
            if (this.dropdownOpen()) this.closeButton()?.nativeElement.focus();
        }, { injector: this.injector });
    }

    selectAsset(asset: AccountAssetTab): void {
        if (asset === this.activeAsset()) return;
        this.activeAsset.set(asset);
        this.search.set('');
        if (asset === 'options') void this.loadOptionsAccounts();
    }

    onAssetTabKeydown(event: KeyboardEvent, index: number): void {
        const last = this.assetTabs.length - 1;
        let next: number;
        switch (event.key) {
            case 'ArrowLeft': next = index === 0 ? last : index - 1; break;
            case 'ArrowRight': next = index === last ? 0 : index + 1; break;
            case 'Home': next = 0; break;
            case 'End': next = last; break;
            default: return;
        }
        event.preventDefault();
        this.selectAsset(this.assetTabs[next].id);
        this.assetTabButtons()[next]?.nativeElement.focus();
    }

    async loadOptionsAccounts(): Promise<void> {
        if (!this.options.discoverInPicker() || this.optionsLoading()) return;
        this.optionsLoading.set(true);
        this.optionsLoadFailed.set(false);
        try {
            await this.options.loadAccounts();
        } catch {
            this.optionsLoadFailed.set(true);
        } finally {
            this.optionsLoading.set(false);
        }
    }

    closeDropdown(restoreFocus = true): void {
        this.dropdownOpen.set(false);
        this.search.set('');
        if (restoreFocus) this.trigger()?.nativeElement.focus();
    }

    @HostListener('keydown.escape', ['$event'])
    onEscape(event: Event): void {
        if (!this.dropdownOpen()) return;
        event.stopPropagation();
        this.closeDropdown();
    }

    @HostListener('focusout', ['$event'])
    onFocusOut(event: FocusEvent): void {
        if (this.dropdownOpen() && event.relatedTarget && !this.elRef.nativeElement.contains(event.relatedTarget)) {
            this.closeDropdown(false);
        }
    }

    @HostListener('document:click', ['$event'])
    onDocumentClick(event: MouseEvent): void {
        if (this.dropdownOpen() && !this.elRef.nativeElement.contains(event.target)) {
            this.closeDropdown(false);
        }
    }

    relativeTime(iso: string | null): string {
        if (!iso) return '';
        const m = Math.floor((Date.now() - new Date(iso).getTime()) / 60_000);
        if (m < 2) return 'just now';
        if (m < 60) return `${m}m ago`;
        const h = Math.floor(m / 60);
        if (h < 24) return `${h}h ago`;
        return `${Math.floor(h / 24)}d ago`;
    }
}
