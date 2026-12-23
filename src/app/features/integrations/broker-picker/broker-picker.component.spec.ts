import { TestBed } from '@angular/core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BrokerPickerComponent } from './broker-picker.component';
import { OptionsActivityService } from '../../options-activity/options-activity.service';
import type { OptionsBrokerId } from './broker-catalog';

describe('broker picker', () => {
    afterEach(() => TestBed.resetTestingModule());

    function create(available: OptionsBrokerId[] = []) {
        TestBed.configureTestingModule({ providers: [{ provide: OptionsActivityService, useValue: {
            availableBrokers: async () => available, allowed: () => true,
        } }] });
        return TestBed.createComponent(BrokerPickerComponent);
    }

    it('offers only supported brokers and reuses the existing Tradovate logo', () => {
        const fixture = create();
        const selected = vi.fn(); fixture.componentInstance.brokerSelected.subscribe(selected);
        fixture.detectChanges();
        const root = fixture.nativeElement as HTMLElement;
        const buttons = root.querySelectorAll<HTMLButtonElement>('.broker-picker__broker');
        expect(buttons).toHaveLength(1);
        expect(buttons[0].getAttribute('aria-label')).toBe('Connect Tradovate');
        expect(buttons[0].querySelector('img')?.getAttribute('src')).toBe('/brokers/tradovate-icon.png');
        expect(root.textContent).not.toContain('Options');
        expect(selected).not.toHaveBeenCalled();
        buttons[0].click(); expect(selected).toHaveBeenCalledExactlyOnceWith('tradovate');
    });

    it('groups only the options brokers the preview confirms', async () => {
        const fixture = create(['webull']);
        await fixture.whenStable();
        const root = fixture.nativeElement as HTMLElement;
        const selected = vi.fn(); fixture.componentInstance.brokerSelected.subscribe(selected);
        expect([...root.querySelectorAll('h3')].map(h => h.textContent)).toEqual(['Futures', 'Options']);
        expect(root.querySelector('.broker-picker__group--options .broker-picker__group-head span')?.textContent).toBe('Read-only');
        expect(root.textContent).not.toContain('Preview');
        expect(root.querySelector('[aria-label="Connect Robinhood"]')).toBeNull();
        root.querySelector<HTMLButtonElement>('[aria-label="Connect Webull US"]')!.click();
        expect(selected).toHaveBeenCalledExactlyOnceWith('webull');
    });

    it('focuses its heading and allows cancellation without selecting a broker', async () => {
        const fixture = create();
        const cancel = vi.fn(); fixture.componentInstance.cancelled.subscribe(cancel);
        await fixture.whenStable();
        const root = fixture.nativeElement as HTMLElement;
        expect(document.activeElement).toBe(root.querySelector('h2'));
        root.querySelector<HTMLButtonElement>('.broker-picker__close')!.click();
        expect(cancel).toHaveBeenCalledOnce();
    });
});
