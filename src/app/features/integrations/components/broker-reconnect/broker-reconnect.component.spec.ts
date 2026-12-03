import { TestBed } from '@angular/core/testing';
import { Subject } from 'rxjs';
import { vi } from 'vitest';
import { AccessPolicyService } from '../../../../core/services/access-policy.service';
import { TradovateService } from '../../../../core/services/tradovate.service';
import { BrokerReconnectComponent } from './broker-reconnect.component';

describe('Broker reconnect', () => {
    it('submits once for the saved broker, clears the password and lets the user retry', async () => {
        const request = new Subject<void>();
        const reconnect = vi.fn(() => request);
        TestBed.configureTestingModule({ providers: [
            { provide: AccessPolicyService, useValue: { requestAction: () => true } },
            { provide: TradovateService, useValue: { reconnectConnection: reconnect } },
        ] });
        const fixture = TestBed.createComponent(BrokerReconnectComponent);
        fixture.componentRef.setInput('connectionId', 'saved-broker');
        fixture.componentRef.setInput('username', 'fixture-user');
        fixture.detectChanges();
        const root = fixture.nativeElement as HTMLElement;
        root.querySelector('button')!.click();
        fixture.detectChanges(); await fixture.whenStable();
        const password = root.querySelector('input')!;
        expect(document.activeElement).toBe(password);
        password.value = 'test-password';
        const submit = () => root.querySelector('form')!.dispatchEvent(new SubmitEvent('submit', { cancelable: true }));
        submit(); submit(); fixture.detectChanges(); await fixture.whenStable();
        expect(reconnect).toHaveBeenCalledExactlyOnceWith('saved-broker', 'test-password');
        expect(password.value).toBe('');
        expect(root.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBe(true);
        request.error(new Error('Could not reach Tradovate. Please try again.'));
        fixture.detectChanges();
        expect(root.querySelector('[role="alert"]')?.textContent).toContain('Please try again');
        expect(password.disabled).toBe(false);
        root.querySelector<HTMLButtonElement>('form button[type="button"]')!.click();
        fixture.detectChanges(); await fixture.whenStable();
        expect(root.querySelector('form')).toBeNull();
        expect(document.activeElement).toBe(root.querySelector('button'));
    });
});
