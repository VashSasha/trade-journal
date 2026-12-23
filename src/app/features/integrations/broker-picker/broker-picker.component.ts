import { afterNextRender, ChangeDetectionStrategy, Component, computed, DestroyRef, ElementRef, inject, output, signal, viewChild } from '@angular/core';
import { OptionsActivityService } from '../../options-activity/options-activity.service';
import { OPTIONS_BROKERS, TRADOVATE_BROKER, type BrokerId, type OptionsBrokerId } from './broker-catalog';

@Component({
    selector: 'app-broker-picker',
    standalone: true,
    templateUrl: './broker-picker.component.html',
    styleUrl: './broker-picker.component.scss',
    changeDetection: ChangeDetectionStrategy.OnPush,
})
export class BrokerPickerComponent {
    private readonly activity = inject(OptionsActivityService);
    private readonly destroyRef = inject(DestroyRef);
    private readonly available = signal<OptionsBrokerId[]>([]);
    readonly groups = computed(() => {
        const options = OPTIONS_BROKERS.filter(broker => this.available().includes(broker.id));
        return [
            { name: 'Futures', brokers: [TRADOVATE_BROKER], readOnly: false },
            ...(options.length ? [{ name: 'Options', brokers: options, readOnly: true }] : []),
        ];
    });
    readonly checking = signal(false);
    readonly unavailable = signal(false);
    readonly brokerSelected = output<BrokerId>();
    readonly cancelled = output<void>();
    private readonly heading = viewChild<ElementRef<HTMLHeadingElement>>('heading');

    constructor() {
        afterNextRender(() => this.heading()?.nativeElement.focus());
    }

    ngOnInit(): void { void this.loadOptions(); }

    async loadOptions(): Promise<void> {
        if (this.checking()) return;
        this.checking.set(true);
        this.unavailable.set(false);
        try {
            const available = await this.activity.availableBrokers();
            if (!this.destroyRef.destroyed) this.available.set(available);
        } catch {
            if (!this.destroyRef.destroyed && this.activity.allowed()) this.unavailable.set(true);
        } finally {
            if (!this.destroyRef.destroyed) this.checking.set(false);
        }
    }
}
