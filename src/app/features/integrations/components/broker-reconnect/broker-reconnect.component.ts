import { ChangeDetectionStrategy, Component, DestroyRef, ElementRef, afterNextRender, inject, input, signal, viewChild, Injector } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { defer, finalize } from 'rxjs';
import { AccessPolicyService } from '../../../../core/services/access-policy.service';
import { TradovateService } from '../../../../core/services/tradovate.service';

@Component({
    selector: 'app-broker-reconnect',
    changeDetection: ChangeDetectionStrategy.OnPush,
    templateUrl: './broker-reconnect.component.html',
    styleUrl: './broker-reconnect.component.scss',
})
export class BrokerReconnectComponent {
    readonly connectionId = input.required<string>();
    readonly username = input<string>();
    readonly open = signal(false);
    readonly pending = signal(false);
    readonly error = signal<string | null>(null);

    private readonly broker = inject(TradovateService);
    private readonly access = inject(AccessPolicyService);
    private readonly injector = inject(Injector);
    private readonly destroyRef = inject(DestroyRef);
    private readonly passwordInput = viewChild<ElementRef<HTMLInputElement>>('passwordInput');
    private readonly openButton = viewChild<ElementRef<HTMLButtonElement>>('openButton');

    start(): void {
        if (!this.username() || !this.access.requestAction('connect')) return;
        this.open.set(true);
        afterNextRender(() => this.passwordInput()?.nativeElement.focus(), { injector: this.injector });
    }

    cancel(): void {
        if (this.pending()) return;
        this.error.set(null);
        this.open.set(false);
        afterNextRender(() => this.openButton()?.nativeElement.focus(), { injector: this.injector });
    }

    submit(event: SubmitEvent, field: HTMLInputElement): void {
        event.preventDefault();
        const password = field.value;
        if (!this.open() || this.pending() || !password || !this.access.requestAction('connect')) return;
        field.value = '';
        this.pending.set(true);
        this.error.set(null);
        defer(() => this.broker.reconnectConnection(this.connectionId(), password)).pipe(
            takeUntilDestroyed(this.destroyRef),
            finalize(() => this.pending.set(false)),
        ).subscribe({
            next: () => this.open.set(false),
            error: (err: Error) => {
                this.error.set(err.message);
                afterNextRender(() => this.passwordInput()?.nativeElement.focus(), { injector: this.injector });
            },
        });
    }
}
